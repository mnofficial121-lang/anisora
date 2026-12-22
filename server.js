import crypto from "node:crypto";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FILTER_OPTIONS, GENRES, INVALID_ENV, IS_PRODUCTION, IS_VERCEL, MISSING_ENV } from "./src/config.js";
import { renderIndexHtml } from "./src/html.js";
import { computeVrf } from "./src/crypto.js";
import { parseMediaPathToken, registerVaultMediaRoutes } from "./src/hls-proxy.js";
import {
  extractSlugFromHref,
  parseAnimeGrid,
  parseEpisodes,
  parseHomePage,
  parseQuickSearch,
  parseRelated,
  parseScheduleDateEntries,
  parseSeasons,
  parseServers,
  parseWatchDetail,
  parseWeeklyScheduleDays,
} from "./src/parsers.js";
import { recordSecurityEvent } from "./src/monitor.js";
import {
  flushBandwidthToRedis,
  getSharedCatalogCache,
  isIpSoftBlockedInInstance,
  recordAbuseFailure,
  registerConcurrentStream,
  releaseConcurrentStream,
  setSharedCatalogCache,
} from "./src/redis.js";
import {
  DL_TOKEN_TTL_MS,
  enforceAppHostMiddleware,
  EP_TOKEN_TTL_MS,
  handleSessionInit,
  handleSessionRenew,
  MANIFEST_TOKEN_TTL_MS,
  requireApiAuth,
  securityHeadersMiddleware,
  SEGMENT_TOKEN_TTL_MS,
  SRV_TOKEN_TTL_MS,
  vault,
  VTT_TOKEN_TTL_MS,
} from "./src/security.js";
import { PlaybackLimitError, resolveSealedStream } from "./src/stream.js";
import {
  findHindiOptionForEpisode,
  peekCachedHindiOption,
  resolveHindiStream,
} from "./src/hindi.js";
import { upstream } from "./src/upstream.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || "127.0.0.1";
const INDEX_HTML_DOC = renderIndexHtml();

app.disable("x-powered-by");
if (process.env.TRUST_PROXY === "1" || IS_VERCEL) {
  app.set("trust proxy", 1);
}
app.use(securityHeadersMiddleware);
app.use(enforceAppHostMiddleware);

app.use(
  express.json({
    limit: "16kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);

if (MISSING_ENV.length > 0 || INVALID_ENV.length > 0) {
  console.error(
    `[config] Server startup incomplete. Missing=[${MISSING_ENV.join(", ")}] Invalid=[${INVALID_ENV.join(", ")}]`
  );
  app.use((_req, res) => {
    res.status(503).json({
      error: "Service configuration incomplete",
    });
  });
}

// Bounded server-side cache storing raw parsed data with SWR & stampede coalescing (FIND-09)
const cache = new Map();
const inflightCache = new Map();
const MAX_CACHE = 200;
function getCache(key) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.data;
  cache.delete(key);
  return null;
}
function setCache(key, data, ttlMs = 180_000, staleMs = 600_000) {
  if (!cache.has(key) && cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  const now = Date.now();
  cache.set(key, { data, exp: now + ttlMs, hardExp: now + Math.max(ttlMs, staleMs) });
}
async function getOrRefreshCache(key, ttlMs, staleMs, loader, { redisShared = false } = {}) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.exp > now) return hit.data;
  if (hit && hit.hardExp > now) {
    if (!inflightCache.has(key)) {
      const p = loader()
        .then((val) => {
          if (val !== null && val !== undefined) {
            setCache(key, val, ttlMs, staleMs);
            if (redisShared) {
              setSharedCatalogCache(key, val, Math.round(ttlMs / 1000), Math.round(staleMs / 1000));
            }
          }
          return val;
        })
        .catch(() => null)
        .finally(() => inflightCache.delete(key));
      inflightCache.set(key, p);
    }
    return hit.data;
  }
  if (inflightCache.has(key)) return inflightCache.get(key);
  const p = (async () => {
    if (redisShared) {
      const shared = await getSharedCatalogCache(key);
      if (shared?.data) {
        if (!shared.stale) {
          setCache(key, shared.data, ttlMs, staleMs);
          return shared.data;
        }
        setCache(key, shared.data, 15_000, staleMs);
        loader()
          .then((fresh) => {
            if (fresh !== null && fresh !== undefined) {
              setCache(key, fresh, ttlMs, staleMs);
              setSharedCatalogCache(key, fresh, Math.round(ttlMs / 1000), Math.round(staleMs / 1000));
            }
          })
          .catch(() => {});
        return shared.data;
      }
    }
    const val = await loader();
    if (val !== null && val !== undefined) {
      setCache(key, val, ttlMs, staleMs);
      if (redisShared) {
        setSharedCatalogCache(key, val, Math.round(ttlMs / 1000), Math.round(staleMs / 1000));
      }
    }
    return val;
  })().finally(() => inflightCache.delete(key));
  inflightCache.set(key, p);
  return p;
}

// Allowlists for strict query validation (FIND-07)
const ALLOWED_GENRES = new Set(GENRES.map((g) => g.value));
const ALLOWED_TYPES = new Set(FILTER_OPTIONS.types);
const ALLOWED_STATUSES = new Set(FILTER_OPTIONS.statuses.map((s) => s.value));
const ALLOWED_SEASONS = new Set(FILTER_OPTIONS.seasons);
const ALLOWED_LANGS = new Set(FILTER_OPTIONS.languages.map((l) => l.value));
const ALLOWED_RATINGS = new Set(FILTER_OPTIONS.ratings);
const ALLOWED_SORTS = new Set(FILTER_OPTIONS.sorts.map((s) => s.value));

function parseQueryValues(raw, allowSet) {
  if (raw === undefined) return [];
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
    ? raw.split(",").filter(Boolean)
    : null;
  if (!arr) return null; // Reject object type confusion (?genre[a]=1)
  const out = [];
  for (const item of arr.slice(0, 10)) {
    if (typeof item !== "string") return null;
    if (allowSet && !allowSet.has(item)) return null;
    out.push(item);
  }
  return out;
}

const posterUrlCache = new Map(); // slug -> { url, exp }
const MAX_POSTER_CACHE = 600;
function rememberPoster(slug, rawUrl) {
  if (!slug || !rawUrl) return;
  if (!posterUrlCache.has(slug) && posterUrlCache.size >= MAX_POSTER_CACHE) {
    const oldest = posterUrlCache.keys().next().value;
    if (oldest) posterUrlCache.delete(oldest);
  }
  posterUrlCache.set(slug, { url: rawUrl, exp: Date.now() + 12 * 60 * 60 * 1000 });
}

function sealCard(sid, item) {
  rememberPoster(item.slug, item.poster);
  return {
    slug: item.slug,
    latestEp: item.latestEp || null,
    title: item.title,
    jpTitle: item.jpTitle || "",
    poster: vault.sealImage(sid, item.poster),
    type: item.type || "TV",
    score: item.score ?? null,
    sub: item.sub ?? null,
    dub: item.dub ?? null,
    total: item.total ?? null,
    date: item.date || "",
    rating: item.rating || null,
    year: item.year || "",
    rank: item.rank ?? null,
    genres: item.genres || [],
  };
}

function sanitizeSlug(raw) {
  const s = String(raw || "").trim();
  return /^[a-zA-Z0-9_-]{1,120}$/.test(s) ? s : "";
}

function methodNotAllowed(allow) {
  return (_req, res) => {
    res.setHeader("Allow", allow);
    return res.status(405).json({ error: "Method not allowed" });
  };
}

function isSpaRoute(reqPath) {
  if (reqPath === "/" || reqPath === "/home" || reqPath === "/browse" || reqPath === "/schedule" || reqPath === "/watchlist") {
    return true;
  }
  return /^\/watch\/[a-zA-Z0-9_-]{1,120}(\/ep-[a-zA-Z0-9._-]{1,32})?\/?$/.test(reqPath);
}

app.use(
  express.static(path.join(__dirname, "public"), {
    dotfiles: "deny",
    index: false,
  })
);

const requireCatalogAuth = requireApiAuth("catalog:read", {
  tier: "catalog",
  max: 90,
  windowSec: 60,
});
const requireBrowseCrawlAuth = requireApiAuth("catalog:read", {
  tier: "catalog",
  max: 60,
  windowSec: 60,
  trackBrowseCrawl: true,
});
const requireSearchAuth = requireApiAuth("catalog:read", {
  tier: "search",
  max: 45,
  windowSec: 60,
  trackBrowseCrawl: true,
});
const requireTitleAuth = requireApiAuth("catalog:read", {
  tier: "title",
  max: 45,
  windowSec: 60,
  trackTitleCrawl: true,
});
const requirePlaybackOptionsAuth = requireApiAuth("playback:resolve", {
  tier: "playback_opts",
  max: 40,
  windowSec: 60,
});
const requirePlaybackSourceAuth = requireApiAuth("playback:resolve", {
  tier: "playback_src",
  max: 25,
  windowSec: 60,
});
const requirePlaybackRenewAuth = requireApiAuth("playback:resolve", {
  tier: "playback_renew",
  max: 60,
  windowSec: 60,
});

app.post("/api/session", handleSessionInit);
app.all("/api/session", methodNotAllowed("POST"));
app.post("/api/session/renew", handleSessionRenew);
app.all("/api/session/renew", methodNotAllowed("POST"));

app.use("/api/meta", requireCatalogAuth);
app.use(["/api/catalog/home", "/api/catalog/surprise"], requireCatalogAuth);
app.use(["/api/catalog/row", "/api/catalog/schedule"], requireBrowseCrawlAuth);
app.use(["/api/catalog/search", "/api/catalog/browse"], requireSearchAuth);
app.use("/api/title/:slug", requireTitleAuth);
app.use("/api/playback/options", requirePlaybackOptionsAuth);
app.use("/api/playback/hindi", requirePlaybackOptionsAuth);
app.use("/api/playback/source", requirePlaybackSourceAuth);
app.use("/api/playback/renew", requirePlaybackRenewAuth);
app.use("/api/playback/release", requirePlaybackRenewAuth);

app.get("/api/meta", (_req, res) => {
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.json({
    genres: GENRES,
    filters: FILTER_OPTIONS,
  });
});

app.get("/api/catalog/home", async (req, res) => {
  try {
    const raw = await getOrRefreshCache(
      "home",
      180_000,
      600_000,
      async () => {
        // Warm once with /home so the cookie jar is populated on the fastest healthy mirror
        // before parallel AJAX fetches run (eliminates duplicate ensureWarm /home fetches).
        const homePage = await upstream.fetchPage("/home");
        const { spotlight, topAnime, topTables } = parseHomePage(homePage.html);
        let completed = topTables.completed || [];

        const [trendingRes, updatedRes, completedPage] = await Promise.all([
          upstream.fetchAjax("/ajax/home/widget/trending?page=1"),
          upstream.fetchAjax("/ajax/home/widget/updated-all?page=1"),
          completed.length < 6
            ? upstream.fetchPage("/status/finished-airing?page=1").catch(() => ({ html: "" }))
            : Promise.resolve(null),
        ]);

        if (completedPage?.html) {
          const extra = parseAnimeGrid(completedPage.html).items;
          if (extra.length) completed = extra;
        }
        return {
          spotlight,
          topAnime,
          trending: parseAnimeGrid(trendingRes?.result || "").items,
          updatedAll: parseAnimeGrid(updatedRes?.result || "").items,
          newRelease: topTables.newRelease,
          newAdded: topTables.newAdded,
          completed,
        };
      },
      { redisShared: true }
    );

    const sid = req.session.id;
    res.json({
      spotlight: raw.spotlight.map((s) => ({
        rankLabel: s.rankLabel,
        slug: s.slug,
        title: s.title,
        jpTitle: s.jpTitle,
        banner: vault.sealImage(sid, s.banner),
        type: s.type,
        aired: s.aired,
        score: s.score,
        episodes: s.episodes,
        synopsis: s.synopsis,
      })),
      topAnime: {
        day: (raw.topAnime?.day || []).map((x) => sealCard(sid, x)),
        week: (raw.topAnime?.week || []).map((x) => sealCard(sid, x)),
        month: (raw.topAnime?.month || []).map((x) => sealCard(sid, x)),
      },
      trending: raw.trending.map((x) => sealCard(sid, x)),
      updatedAll: raw.updatedAll.map((x) => sealCard(sid, x)),
      newRelease: raw.newRelease.map((x) => sealCard(sid, x)),
      newAdded: raw.newAdded.map((x) => sealCard(sid, x)),
      completed: raw.completed.map((x) => sealCard(sid, x)),
    });
  } catch {
    res.status(502).json({ error: "Unable to load catalog" });
  }
});

app.get("/api/catalog/row/:tab", async (req, res) => {
  try {
    const tabMap = {
      all: "updated-all",
      sub: "updated-sub",
      dub: "updated-dub",
    };
    const widget = tabMap[String(req.params.tab || "")];
    if (!widget) {
      return res.status(400).json({ error: "Invalid request" });
    }
    const page = Math.min(20, Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1));
    const json = await upstream.fetchAjax(`/ajax/home/widget/${widget}?page=${page}`);
    const parsed = parseAnimeGrid(json?.result || "");
    const sid = req.session.id;
    res.json({
      items: parsed.items.map((x) => sealCard(sid, x)),
    });
  } catch {
    res.status(502).json({ error: "Unable to load section" });
  }
});

app.get("/api/catalog/search", async (req, res) => {
  try {
    if (req.query.q !== undefined && typeof req.query.q !== "string") {
      return res.status(400).json({ error: "Invalid query" });
    }
    const keyword = String(req.query.q || "").trim().slice(0, 100);
    if (!keyword) return res.json({ items: [], count: 0 });
    const json = await upstream.fetchAjax(
      `/ajax/anime/search?keyword=${encodeURIComponent(keyword)}`
    );
    const items = parseQuickSearch(json?.result?.html || "");
    const sid = req.session.id;
    res.json({
      items: items.map((x) => sealCard(sid, x)),
      count: Number(json?.result?.count || items.length),
    });
  } catch {
    res.status(502).json({ error: "Search unavailable" });
  }
});

app.get("/api/catalog/browse", async (req, res) => {
  try {
    const mode = typeof req.query.mode === "string" ? req.query.mode : "filter";
    const page = Math.min(500, Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1));
    let pathUrl = "/filter";

    if (mode === "az") {
      if (req.query.letter !== undefined && typeof req.query.letter !== "string") {
        return res.status(400).json({ error: "Invalid filter" });
      }
      const ch = String(req.query.letter || "all").replace(/[^a-zA-Z0-9-]/g, "");
      pathUrl =
        ch && ch.toLowerCase() !== "all"
          ? `/az-list/${encodeURIComponent(ch)}?page=${page}`
          : `/az-list?page=${page}`;
    } else if (mode === "genre") {
      if (req.query.slug !== undefined && typeof req.query.slug !== "string") {
        return res.status(400).json({ error: "Invalid filter" });
      }
      const slug = String(req.query.slug || "action").replace(/[^a-z0-9-]/gi, "");
      pathUrl = `/genre/${encodeURIComponent(slug)}?page=${page}`;
    } else if (mode === "type") {
      if (req.query.slug !== undefined && typeof req.query.slug !== "string") {
        return res.status(400).json({ error: "Invalid filter" });
      }
      const slug = String(req.query.slug || "tv").replace(/[^a-z0-9_-]/gi, "");
      pathUrl = `/type/${encodeURIComponent(slug)}?page=${page}`;
    } else if (mode === "status") {
      if (req.query.slug !== undefined && typeof req.query.slug !== "string") {
        return res.status(400).json({ error: "Invalid filter" });
      }
      const slug = String(req.query.slug || "currently-airing").replace(/[^a-z0-9-]/gi, "");
      pathUrl = `/status/${encodeURIComponent(slug)}?page=${page}`;
    } else if (mode === "feed") {
      const allowedFeeds = new Set(["latest-updated", "most-viewed", "new-release"]);
      const rawFeed = typeof req.query.slug === "string" ? req.query.slug : "latest-updated";
      if (!allowedFeeds.has(rawFeed)) {
        return res.status(400).json({ error: "Invalid feed" });
      }
      pathUrl = `/${rawFeed}?page=${page}`;
    } else if (mode === "filter") {
      const qs = new URLSearchParams();
      if (req.query.keyword !== undefined) {
        if (typeof req.query.keyword !== "string") {
          return res.status(400).json({ error: "Invalid keyword" });
        }
        if (req.query.keyword.trim()) {
          qs.set("keyword", req.query.keyword.trim().slice(0, 100));
        }
      }
      if (req.query.sort !== undefined) {
        if (typeof req.query.sort !== "string" || !ALLOWED_SORTS.has(req.query.sort)) {
          return res.status(400).json({ error: "Invalid sort" });
        }
        qs.set("sort", req.query.sort);
      }
      const yearSet = new Set(
        Array.from({ length: 2026 - 1970 + 1 }, (_, i) => String(2026 - i))
      );
      for (const [param, target, allowSet] of [
        ["genre", "genre[]", ALLOWED_GENRES],
        ["type", "term_type[]", ALLOWED_TYPES],
        ["status", "status[]", ALLOWED_STATUSES],
        ["season", "season[]", ALLOWED_SEASONS],
        ["year", "year[]", yearSet],
        ["language", "language[]", ALLOWED_LANGS],
        ["rating", "rating[]", ALLOWED_RATINGS],
      ]) {
        const vals = parseQueryValues(req.query[param], allowSet);
        if (vals === null) {
          return res.status(400).json({ error: "Invalid filter value" });
        }
        for (const v of vals) qs.append(target, v);
      }
      qs.set("page", String(page));
      pathUrl = `/filter?${qs.toString()}`;
    } else {
      return res.status(400).json({ error: "Invalid browse mode" });
    }

    const { html } = await upstream.fetchPage(pathUrl);
    const parsed = parseAnimeGrid(html);
    const sid = req.session.id;
    res.json({
      items: parsed.items.map((x) => sealCard(sid, x)),
      pagination: parsed.pagination,
    });
  } catch {
    res.status(502).json({ error: "Catalog unavailable" });
  }
});

app.post("/api/catalog/posters", requireCatalogAuth, async (req, res) => {
  try {
    const rawSlugs = Array.isArray(req.body?.slugs) ? req.body.slugs : [];
    const slugs = [...new Set(rawSlugs.map((s) => sanitizeSlug(s)).filter(Boolean))].slice(0, 16);
    if (!slugs.length) return res.json({ posters: {} });

    const sid = req.session.id;
    const posters = {};
    const missing = [];
    const now = Date.now();

    for (const slug of slugs) {
      const hit = posterUrlCache.get(slug);
      if (hit && hit.exp > now && hit.url) {
        posters[slug] = vault.sealImage(sid, hit.url);
      } else {
        missing.push(slug);
      }
    }

    if (missing.length) {
      await Promise.all(
        missing.slice(0, 6).map(async (slug) => {
          try {
            const cachedTitle = getCache(`title:${slug}`);
            if (cachedTitle?.detail?.poster) {
              rememberPoster(slug, cachedTitle.detail.poster);
              posters[slug] = vault.sealImage(sid, cachedTitle.detail.poster);
              return;
            }
            const { html } = await upstream.fetchPage(`/watch/${slug}`);
            const detail = parseWatchDetail(html);
            if (detail?.poster) {
              rememberPoster(slug, detail.poster);
              posters[slug] = vault.sealImage(sid, detail.poster);
            }
          } catch {}
        })
      );
    }

    return res.json({ posters });
  } catch {
    return res.json({ posters: {} });
  }
});

app.get("/api/catalog/surprise", async (_req, res) => {
  try {
    const { finalUrl } = await upstream.fetchPage("/random");
    const slug = extractSlugFromHref(finalUrl);
    if (!slug) throw new Error("NOT_FOUND");
    res.json({ slug });
  } catch {
    res.status(502).json({ error: "Unable to pick title" });
  }
});

app.get("/api/catalog/schedule", async (req, res) => {
  try {
    const tz = Math.min(840, Math.max(-840, Number.parseInt(String(req.query.tz || "0"), 10) || 0));
    const day = typeof req.query.day === "string" ? req.query.day.replace(/[^0-9]/g, "") : "";
    const sid = req.session.id;

    const sealEntry = (e) => ({
      slug: e.slug,
      ep: e.ep,
      type: e.type,
      title: e.title,
      jpTitle: e.jpTitle,
      episodeLabel: e.episodeLabel,
      synopsis: e.synopsis,
      poster: vault.sealImage(sid, e.poster),
      genres: e.genres,
      airingTs: e.airingTs,
      timeLabel: e.timeLabel,
      aired: e.aired,
    });

    if (day) {
      const json = await upstream.fetchAjax(
        `/ajax/schedule/page/date?tz=${tz}&time=${encodeURIComponent(day)}`,
        "/schedule"
      );
      const entries = parseScheduleDateEntries(json?.result || "");
      return res.json({ entries: entries.map(sealEntry) });
    }

    const json = await upstream.fetchAjax(`/ajax/schedule/page?tz=${tz}`, "/schedule");
    const parsed = parseWeeklyScheduleDays(json?.result || "");
    return res.json({
      days: parsed.days,
      entries: (parsed.entries || []).map(sealEntry),
    });
  } catch {
    res.status(502).json({ error: "Schedule unavailable" });
  }
});

app.get("/api/title/:slug", async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    if (!slug) return res.status(400).json({ error: "Invalid title" });

    const raw = await getOrRefreshCache(
      `title:${slug}`,
      240_000,
      900_000,
      async () => {
        const { html } = await upstream.fetchPage(`/watch/${slug}`);
        const detail = parseWatchDetail(html);
        if (!detail.animeId) return null;

        const vrf = computeVrf(detail.animeId);
        const refererPath = `/watch/${slug}`;

        const [epRes, seasonsRes, orderRes] = await Promise.all([
          upstream.fetchAjax(
            `/ajax/episode/list/${encodeURIComponent(detail.animeId)}?vrf=${encodeURIComponent(vrf)}&style=`,
            refererPath
          ),
          upstream
            .fetchAjax(`/api/seasons/${encodeURIComponent(detail.animeId)}`, refererPath)
            .catch(() => null),
          upstream
            .fetchAjax(`/api/watch-order/${encodeURIComponent(detail.animeId)}`, refererPath)
            .catch(() => null),
        ]);

        return {
          detail,
          episodes: parseEpisodes(epRes?.result || ""),
          seasons: parseSeasons(seasonsRes?.result),
          related: parseRelated(orderRes?.result),
        };
      },
      { redisShared: true }
    );
    if (!raw || !raw.detail?.animeId) {
      return res.status(404).json({ error: "Title not found" });
    }

    const sid = req.session.id;
    const d = raw.detail;
    rememberPoster(slug, d.poster);

    const episodes = raw.episodes.map((ep) => {
      const epKey = `${slug}:${crypto
        .createHash("sha256")
        .update(String(ep.serverToken || ep.num))
        .digest("hex")
        .slice(0, 12)}`;
      return {
        num: ep.num,
        title: ep.title,
        hasSub: ep.sub,
        hasDub: ep.dub,
        token: vault.seal(
          sid,
          "ep",
          {
            serverToken: ep.serverToken,
            slug,
            epKey,
            epNum: ep.num,
            animeTitle: d.title,
            jpTitle: d.jpTitle,
            altNames: d.altNames,
            mediaType: d.type,
            titleLabel: `${d.title}-Ep-${ep.num}`,
          },
          EP_TOKEN_TTL_MS,
          { ep: epKey }
        ),
      };
    });

    res.json({
      slug,
      detail: {
        title: d.title,
        jpTitle: d.jpTitle,
        altNames: d.altNames,
        poster: vault.sealImage(sid, d.poster),
        rating: d.rating,
        quality: d.quality,
        hasSub: d.hasSub,
        hasDub: d.hasDub,
        synopsis: d.synopsis,
        score: d.score,
        type: d.type,
        premiered: d.premiered,
        aired: d.aired,
        status: d.status,
        duration: d.duration,
        episodesTotal: d.episodesTotal,
        genres: d.genres,
        studios: d.studios,
        producers: d.producers,
        recommendations: (d.recommendations || []).map((r) => sealCard(sid, r)),
      },
      episodes,
      seasons: (raw.seasons || []).map((s) => ({
        slug: s.slug,
        name: s.name,
        banner: vault.sealImage(sid, s.banner),
        active: s.active,
      })),
      related: (raw.related || []).map((r) => ({
        slug: r.slug,
        searchKeyword: r.searchKeyword,
        title: r.title,
        relation: r.relation,
        poster: vault.sealImage(sid, r.poster),
        meta: r.meta,
      })),
    });
  } catch {
    res.status(502).json({ error: "Unable to load title" });
  }
});

function sealHindiOption(sid, epData, hindiOpt) {
  if (!hindiOpt?.ravokHash) return [];
  return [
    {
      label: "Hindi Multi-Audio",
      token: vault.seal(
        sid,
        "srv",
        {
          provider: "ravok",
          ravokHash: hindiOpt.ravokHash,
          watchSlug: epData.slug,
          epKey: epData.epKey || "",
          titleLabel: epData.titleLabel,
          preferAudioLang: "hin",
        },
        SRV_TOKEN_TTL_MS,
        { ep: epData.epKey || "" }
      ),
    },
  ];
}

async function resolveHindiOptionWithTimeout(epData, timeoutMs = 7500) {
  const hindiAc = new AbortController();
  let hindiTimer = null;
  let hindiDiag = "unknown";
  const hindiOpt = await Promise.race([
    findHindiOptionForEpisode({
      title: epData.animeTitle || "",
      jpTitle: epData.jpTitle || "",
      altNames: epData.altNames || "",
      mediaType: epData.mediaType || "",
      epNum: epData.epNum || "1",
      slug: epData.slug || "",
      signal: hindiAc.signal,
      onDiag: (code) => {
        if (code) hindiDiag = code;
      },
    }).catch(() => {
      hindiDiag = "upstream_error";
      return null;
    }),
    new Promise((resolve) => {
      hindiTimer = setTimeout(() => {
        hindiDiag = "timeout";
        hindiAc.abort();
        resolve(null);
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (hindiTimer) clearTimeout(hindiTimer);
  });
  return { hindiOpt, hindiDiag };
}

app.post("/api/playback/options", async (req, res) => {
  try {
    const epToken = typeof req.body?.epToken === "string" ? req.body.epToken : "";
    const epData = vault.open(epToken, req.session.id, "ep");
    if (!epData || !epData.serverToken) {
      await recordAbuseFailure(req.clientIp, "invalid_ep_token", req.session.id);
      return res.status(403).json({ error: "Session expired" });
    }

    const fastMode = req.body?.fast === true;
    const srvCacheKey = `srvlist:${epData.serverToken}`;
    const loadServerList = () =>
      getOrRefreshCache(srvCacheKey, 300_000, 900_000, () =>
        upstream.fetchAjax(
          `/ajax/server/list?servers=${encodeURIComponent(epData.serverToken)}`,
          `/watch/${epData.slug}`
        )
      );

    let json;
    let hindiOpt = null;
    let hindiDiag = "loading";
    let hindiPending = false;

    if (fastMode) {
      const cachedHindi = peekCachedHindiOption({
        slug: epData.slug || "",
        epNum: epData.epNum || "1",
        title: epData.animeTitle || "",
      });
      json = await loadServerList();
      if (cachedHindi?.hit) {
        hindiOpt = cachedHindi.match;
        hindiDiag = cachedHindi.diag;
      } else {
        hindiPending = true;
      }
    } else {
      const [srvJson, hinRes] = await Promise.all([
        loadServerList(),
        resolveHindiOptionWithTimeout(epData, 7500),
      ]);
      json = srvJson;
      hindiOpt = hinRes.hindiOpt;
      hindiDiag = hinRes.hindiDiag;
    }

    const groups = parseServers(json?.result || "");
    const sid = req.session.id;

    const sealGroup = (list) =>
      list.map((sv, idx) => ({
        label: `Source ${idx + 1}`,
        token: vault.seal(
          sid,
          "srv",
          {
            linkId: sv.linkId,
            watchSlug: epData.slug,
            epKey: epData.epKey || "",
            titleLabel: epData.titleLabel,
          },
          SRV_TOKEN_TTL_MS,
          { ep: epData.epKey || "" }
        ),
      }));

    const hindi = sealHindiOption(sid, epData, hindiOpt);
    const finalDiag = hindiPending ? "loading" : hindi.length ? "ok" : hindiDiag || "no_search_match";
    if (!hindiPending && finalDiag !== "ok") {
      console.warn(`[hindi] ${epData.slug} ep=${epData.epNum || ""} status=${finalDiag}`);
    }
    res.setHeader("X-Anisora-Hindi", finalDiag);
    res.json({
      sub: sealGroup(groups.sub || []),
      dub: sealGroup(groups.dub || []),
      hindi,
      hindiDiag: finalDiag,
      hindiPending,
    });
  } catch {
    res.status(502).json({ error: "Unable to load sources" });
  }
});

app.post("/api/playback/hindi", async (req, res) => {
  try {
    const epToken = typeof req.body?.epToken === "string" ? req.body.epToken : "";
    const epData = vault.open(epToken, req.session.id, "ep");
    if (!epData || !epData.serverToken) {
      await recordAbuseFailure(req.clientIp, "invalid_ep_token", req.session.id);
      return res.status(403).json({ error: "Session expired" });
    }
    const { hindiOpt, hindiDiag } = await resolveHindiOptionWithTimeout(epData, 7500);
    const hindi = sealHindiOption(req.session.id, epData, hindiOpt);
    const finalDiag = hindi.length ? "ok" : hindiDiag || "no_search_match";
    if (finalDiag !== "ok") {
      console.warn(`[hindi] ${epData.slug} ep=${epData.epNum || ""} status=${finalDiag}`);
    }
    res.setHeader("X-Anisora-Hindi", finalDiag);
    res.json({ hindi, hindiDiag: finalDiag });
  } catch {
    res.status(502).json({ error: "Hindi lookup unavailable" });
  }
});

app.post("/api/playback/source", async (req, res) => {
  try {
    const sourceToken = typeof req.body?.sourceToken === "string" ? req.body.sourceToken : "";
    const meta = vault.openWithMeta(sourceToken, req.session.id, ["srv"]);
    const srvData = meta?.data;
    if (!srvData || (!srvData.linkId && !(srvData.provider === "ravok" && srvData.ravokHash))) {
      await recordAbuseFailure(req.clientIp, "invalid_source_token", req.session.id);
      return res.status(403).json({ error: "Source expired" });
    }

    const prevGrantToken =
      typeof req.body?.prevGrantToken === "string" ? req.body.prevGrantToken : "";
    const prevGrantMeta = prevGrantToken
      ? vault.openWithMeta(prevGrantToken, req.session.id, ["grant"], { allowExpired: true })
      : null;

    const sealed =
      srvData.provider === "ravok"
        ? await resolveHindiStream({
            ravokHash: srvData.ravokHash,
            watchSlug: srvData.watchSlug,
            epKey: srvData.epKey || meta.ep || "",
            sid: req.session.id,
            clientIp: req.clientIp,
            replaceGid: prevGrantMeta?.data?.gid || "",
            titleLabel: srvData.titleLabel,
          })
        : await resolveSealedStream({
            linkId: srvData.linkId,
            watchSlug: srvData.watchSlug,
            epKey: srvData.epKey || meta.ep || "",
            sid: req.session.id,
            clientIp: req.clientIp,
            replaceGid: prevGrantMeta?.data?.gid || "",
            titleLabel: srvData.titleLabel,
          });

    res.json(sealed);
  } catch (err) {
    if (err instanceof PlaybackLimitError) {
      res.setHeader("Retry-After", String(err.retryAfter || 15));
      return res.status(429).json({ error: err.message });
    }
    res.status(502).json({ error: "Stream unavailable" });
  }
});

const STREAM_RENEW_MEMO_TTL_MS = 40_000;
const streamRenewMemo = new Map(); // gid -> lastRedisVerifyMs

app.post("/api/playback/renew", async (req, res) => {
  try {
    const grantToken = typeof req.body?.grantToken === "string" ? req.body.grantToken : "";
    const grantMeta = vault.openWithMeta(grantToken, req.session.id, ["grant"]);
    const grant = grantMeta?.data;
    if (!grant || !grant.gid || !grant.masterUrl) {
      await recordAbuseFailure(req.clientIp, "invalid_grant_renew", req.session.id);
      return res.status(403).json({ error: "Playback grant expired" });
    }

    const hasTargetPath = req.body?.targetPath !== undefined;
    const forceFlush = req.body?.flush === true;
    const now = Date.now();
    const lastVerifiedAt = streamRenewMemo.get(grant.gid) || 0;
    const skipRedisChecks =
      hasTargetPath &&
      !forceFlush &&
      !isIpSoftBlockedInInstance(req.clientIp) &&
      lastVerifiedAt > 0 &&
      now - lastVerifiedAt < STREAM_RENEW_MEMO_TTL_MS;

    if (!skipRedisChecks) {
      const bwState = await flushBandwidthToRedis(req.clientIp);
      if (bwState.exceeded) {
        recordSecurityEvent("bandwidth_quota_exceeded", {
          ip: req.clientIp,
          sid: req.session.id,
          usedBytes: bwState.usedBytes,
        });
        res.setHeader("Retry-After", "3600");
        return res.status(429).json({ error: "Daily bandwidth quota reached" });
      }

      const streamLimit = await registerConcurrentStream({
        ip: req.clientIp,
        sid: req.session.id,
        gid: grant.gid,
        ttlSec: 90,
      });
      if (!streamLimit.allowed) {
        streamRenewMemo.delete(grant.gid);
        res.setHeader("Retry-After", String(streamLimit.retryAfter || 15));
        return res.status(429).json({ error: "Concurrent playback limit reached" });
      }

      if (streamRenewMemo.size >= 1000) {
        const oldest = streamRenewMemo.keys().next().value;
        if (oldest) streamRenewMemo.delete(oldest);
      }
      streamRenewMemo.set(grant.gid, now);
    }

    const bindOpts = { ep: grantMeta.ep || grant.ep || "", gid: grant.gid };
    let freshPath = null;

    if (req.body?.targetPath !== undefined) {
      const parsed = parseMediaPathToken(req.body.targetPath);
      if (!parsed) {
        await recordAbuseFailure(req.clientIp, "malformed_renew_target", req.session.id);
        return res.status(403).json({ error: "Invalid media target" });
      }
      const targetMeta = vault.openWithMeta(parsed.id, req.session.id, [parsed.kind], {
        allowExpired: true,
      });
      if (
        !targetMeta?.data ||
        targetMeta.gid !== grant.gid ||
        targetMeta.ep !== bindOpts.ep
      ) {
        recordSecurityEvent("cross_grant_renew_blocked", {
          ip: req.clientIp,
          sid: req.session.id,
          kind: parsed.kind,
        });
        await recordAbuseFailure(req.clientIp, "cross_grant_renew", req.session.id);
        return res.status(403).json({ error: "Token mismatch" });
      }

      if (parsed.kind === "m3u8") {
        const nid = vault.seal(req.session.id, "m3u8", targetMeta.data, MANIFEST_TOKEN_TTL_MS, bindOpts);
        freshPath = `/m/${nid}.m3u8`;
      } else if (parsed.kind === "seg") {
        const nid = vault.seal(req.session.id, "seg", targetMeta.data, SEGMENT_TOKEN_TTL_MS, bindOpts);
        freshPath = `/sg/${nid}`;
      } else if (parsed.kind === "vtt") {
        const nid = vault.seal(req.session.id, "vtt", targetMeta.data, VTT_TOKEN_TTL_MS, bindOpts);
        freshPath = `/v/${nid}.vtt`;
      } else if (parsed.kind === "dl") {
        const nid = vault.seal(req.session.id, "dl", targetMeta.data, DL_TOKEN_TTL_MS, bindOpts);
        freshPath = `/d/${nid}`;
      }
    }

    const masterId = vault.seal(
      req.session.id,
      "m3u8",
      {
        url: grant.masterUrl,
        ref: grant.ref,
        ...(grant.preferAudioLang ? { preferAudioLang: grant.preferAudioLang } : {}),
        ...(grant.provider ? { provider: grant.provider } : {}),
        ...(grant.ravokHash ? { ravokHash: grant.ravokHash } : {}),
      },
      MANIFEST_TOKEN_TTL_MS,
      bindOpts
    );

    return res.json({
      freshPath,
      streamUrl: `/m/${masterId}.m3u8`,
      tokenTtlMs: SEGMENT_TOKEN_TTL_MS,
      manifestTtlMs: MANIFEST_TOKEN_TTL_MS,
    });
  } catch {
    return res.status(502).json({ error: "Renewal failed" });
  }
});

app.post("/api/playback/release", async (req, res) => {
  const grantToken = typeof req.body?.grantToken === "string" ? req.body.grantToken : "";
  const grantMeta = grantToken
    ? vault.openWithMeta(grantToken, req.session.id, ["grant"], { allowExpired: true })
    : null;
  const gid = grantMeta?.data?.gid;
  if (!gid) {
    return res.status(204).end();
  }
  streamRenewMemo.delete(gid);
  await releaseConcurrentStream({ ip: req.clientIp, gid }).catch(() => {});
  return res.json({ released: true });
});

registerVaultMediaRoutes(app);

app.all("/api/meta", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/home", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/row/:tab", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/search", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/browse", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/posters", methodNotAllowed("POST"));
app.all("/api/catalog/surprise", methodNotAllowed("GET, HEAD"));
app.all("/api/catalog/schedule", methodNotAllowed("GET, HEAD"));
app.all("/api/title/:slug", methodNotAllowed("GET, HEAD"));
app.all("/api/playback/options", methodNotAllowed("POST"));
app.all("/api/playback/hindi", methodNotAllowed("POST"));
app.all("/api/playback/source", methodNotAllowed("POST"));
app.all("/api/playback/renew", methodNotAllowed("POST"));
app.all("/api/playback/release", methodNotAllowed("POST"));

app.use("/api/", requireCatalogAuth, (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.get("/favicon.ico", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.status(204).end();
});

app.get("*", (req, res) => {
  if (!isSpaRoute(req.path)) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).type("text/plain").send("Not found");
  }
  res.setHeader("Cache-Control", "no-store");
  return res.type("html").send(INDEX_HTML_DOC);
});

app.all("*", (_req, res) => {
  res.setHeader("Allow", "GET, HEAD");
  return res.status(405).type("text/plain").send("Method not allowed");
});

app.use((err, req, res, _next) => {
  const isTooLarge = err?.type === "entity.too.large" || err?.status === 413;
  const isBadJson = err?.type === "entity.parse.failed" || (err instanceof SyntaxError && err?.status === 400);
  const status = isTooLarge ? 413 : isBadJson ? 400 : 500;
  const msg = isTooLarge
    ? "Payload too large"
    : isBadJson
    ? "Invalid JSON payload"
    : "Internal server error";
  const label = err?.type || err?.name || "Error";
  console.error(`[server] ${req.method} ${req.path} -> ${status} (${label})`);
  if (!IS_PRODUCTION && status === 500 && err?.message) {
    console.error(`[server] detail: ${err.message}`);
  }
  if (res.headersSent) return;
  if (req.path.startsWith("/api/")) {
    return res.status(status).json({ error: msg });
  }
  return res.status(status).type("text/plain").send(msg);
});

export default app;

if (!IS_VERCEL && process.env.ANISORA_NO_LISTEN !== "1") {
  app.listen(PORT, HOST, () => {
    console.log(`AniSora server listening on http://${HOST}:${PORT}`);
  });
}
