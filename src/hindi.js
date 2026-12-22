import crypto from "node:crypto";
import * as cheerio from "cheerio";
import {
  ALLOWED_APP_HOSTS,
  CANONICAL_APP_ORIGIN,
  DEFAULT_USER_AGENT,
  IS_TEST_ENV,
  IS_VERCEL,
  VERCEL_ENV,
} from "./config.js";
import { b64url } from "./crypto.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import {
  getSharedCatalogCache,
  registerConcurrentStream,
  releaseConcurrentStream,
  setSharedCatalogCache,
} from "./redis.js";
import { MANIFEST_TOKEN_TTL_MS, PLAY_GRANT_TTL_MS, SEGMENT_TOKEN_TTL_MS, vault } from "./security.js";
import { PlaybackLimitError } from "./stream.js";

export const ALLOWED_HINDI_INDEX_HOSTS = new Set(["animesalt.cx", "www.animesalt.cx"]);
export const ALLOWED_HINDI_PLAYER_HOSTS = new Set(["ravok.buzz", "www.ravok.buzz"]);

const HINDI_BASE_URL = "https://animesalt.cx";
const RAVOK_BASE_URL = "https://ravok.buzz";
const MAX_HTML_BYTES = 1 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 150;

const searchCache = new Map(); // queryKey -> { exp, val }
const seriesCache = new Map(); // seriesSlug -> { exp, val }
const epMatchCache = new Map(); // cacheKey -> { exp, val: { match, diag } }
const ravokMasterCache = new Map(); // ravokHash -> { exp, val: { masterUrl, masterPlaylistText } }
const ravokSkipCache = new Map(); // ravokHash -> { exp, val: { intro, outro } }
const inflightLookups = new Map();
const hindiCookies = new Map(); // cookieName -> value for Cloudflare/session continuity

let hindiResolverForTest = null;
export function setHindiResolverForTest(fn) {
  if (process.env.NODE_ENV === "test") {
    hindiResolverForTest = typeof fn === "function" ? fn : null;
  }
}

export function peekCachedHindiOption({ slug = "", epNum = "1", title = "" } = {}) {
  const cacheKey = `${slug}|${epNum}|${title}`;
  const cached = getBoundedCache(epMatchCache, cacheKey);
  if (!cached) return null;
  return {
    hit: true,
    match: cached.val?.match ?? null,
    diag: cached.val?.diag || (cached.val?.match ? "ok" : "no_search_match"),
  };
}

function setBoundedCache(map, key, val, ttlMs) {
  if (!map.has(key) && map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
  map.set(key, { exp: Date.now() + ttlMs, val });
}

function getBoundedCache(map, key) {
  const hit = map.get(key);
  if (hit && hit.exp > Date.now()) return hit;
  map.delete(key);
  return null;
}

function normalizeText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Derive normalized franchise base title + season hint from seasonal Kaido/MAL titles.
 */
export function extractFranchiseAndSeason(rawTitle) {
  const clean = String(rawTitle || "")
    .replace(/\((?:dub|sub|tv|uncensored|hindi)\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  let season = 1;
  let base = clean;

  const arcHints = [
    { re: /mugen train arc/i, season: 2, replace: "" },
    { re: /entertainment district arc/i, season: 2, replace: "" },
    { re: /swordsmith village arc/i, season: 3, replace: "" },
    { re: /hashira training arc/i, season: 4, replace: "" },
    { re: /thousand[- ]year blood war/i, season: 1, replace: "Bleach: Thousand-Year Blood War" },
  ];
  for (const hint of arcHints) {
    if (hint.re.test(base)) {
      season = hint.season;
      if (hint.replace) {
        base = hint.replace;
      } else {
        base = base.replace(hint.re, "").replace(/[:\-–—]\s*$/, "").trim();
      }
      return { fullTitle: clean, baseTitle: base, season };
    }
  }

  const seasonWord = base.match(
    /(?:^|\s)(?:season\s*(\d+)|(\d+)(?:nd|rd|th)\s+season)(?:\b.*)?$/i
  );
  if (seasonWord) {
    season = Number.parseInt(seasonWord[1] || seasonWord[2], 10) || 1;
    base = base.slice(0, seasonWord.index).replace(/[:\-–—]\s*$/, "").trim();
  } else {
    const finalMatch = base.match(/\bthe\s+final\s+season(?:\s+part\s*(\d+))?/i);
    if (finalMatch) {
      season = /attack on titan/i.test(base) ? 4 : 4;
      base = base.slice(0, finalMatch.index).replace(/[:\-–—]\s*$/, "").trim();
    } else {
      const roman = base.match(/\s+(II|III|IV|V)\s*$/);
      if (roman) {
        const map = { II: 2, III: 3, IV: 4, V: 5 };
        season = map[roman[1]] || 1;
        base = base.slice(0, roman.index).replace(/[:\-–—]\s*$/, "").trim();
      }
    }
  }

  return {
    fullTitle: clean,
    baseTitle: base || clean,
    season: Math.max(1, season),
  };
}

export function scoreCandidate(cand, queries, preferMovie) {
  const candNorm = normalizeText(cand.title);
  if (!candNorm) return -1;
  const candCompact = candNorm.replace(/\s+/g, "");
  const candWords = new Set(candNorm.split(" ").filter(Boolean));

  let best = 0;
  for (const q of queries) {
    const qNorm = normalizeText(q);
    if (!qNorm) continue;
    const qCompact = qNorm.replace(/\s+/g, "");
    if (candNorm === qNorm || (qCompact && candCompact === qCompact)) {
      best = Math.max(best, 100);
      continue;
    }
    const qWords = qNorm.split(" ").filter(Boolean);
    const shared = qWords.filter((w) => candWords.has(w)).length;
    const union = new Set([...candWords, ...qWords]).size || 1;
    let score = (shared / union) * 80;
    if (candNorm.startsWith(qNorm) || qNorm.startsWith(candNorm)) score += 12;
    best = Math.max(best, score);
  }

  if (preferMovie && cand.isMovie) best += 15;
  if (!preferMovie && !cand.isMovie) best += 10;
  return best;
}

function ingestHindiCookies(res) {
  const raw =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  for (const entry of raw) {
    const first = String(entry || "").split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      if (hindiCookies.size >= 24) {
        const oldest = hindiCookies.keys().next().value;
        if (oldest) hindiCookies.delete(oldest);
      }
      hindiCookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
}

function formatHindiCookieHeader() {
  if (!hindiCookies.size) return "";
  return [...hindiCookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Detect genuine Cloudflare/WAF interstitial challenge pages without rejecting
 * normal 200 OK pages that include passive JS Detection telemetry scripts.
 */
export function isChallengeHtml(html) {
  const text = String(html || "");
  if (!text) return false;
  return (
    /<title>\s*(?:just a moment|attention required|access denied)/i.test(text) ||
    text.includes("_cf_chl_opt") ||
    text.includes("cf-browser-verification") ||
    /<form[^>]+id=["']challenge-form["']/i.test(text) ||
    /enable javascript and cookies to continue/i.test(text) ||
    /sorry,\s*you have been blocked/i.test(text)
  );
}

function resolveEdgeHindiRelayUrl() {
  const explicit = String(process.env.EDGE_HINDI_RELAY_URL || "").trim();
  if (explicit) return explicit;
  if (!IS_VERCEL || VERCEL_ENV !== "production") return "";
  const canonical = String(CANONICAL_APP_ORIGIN || "").trim().replace(/\/+$/, "");
  if (canonical.startsWith("https://")) {
    return `${canonical}/api/hindi-edge`;
  }
  const wwwHost = [...ALLOWED_APP_HOSTS].find(
    (h) => h.startsWith("www.") && !h.includes(":")
  );
  const fallbackHost =
    wwwHost ||
    String(process.env.VERCEL_PROJECT_PRODUCTION_URL || "").trim().toLowerCase() ||
    [...ALLOWED_APP_HOSTS].find((h) => !h.includes(":")) ||
    "";
  return fallbackHost ? `https://${fallbackHost}/api/hindi-edge` : "";
}

/**
 * Return ordered configured HTTPS egress relays for Hindi upstream providers.
 */
export function getHindiRelayConfigs() {
  const token = String(process.env.HINDI_RELAY_TOKEN || "").trim();
  const cfUrl = String(process.env.HINDI_RELAY_URL || "").trim();
  const edgeUrl = token.length >= 16 ? resolveEdgeHindiRelayUrl() : "";

  const out = [];
  const seen = new Set();
  const pushRelay = (url, relayToken, kind) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, token: relayToken, kind });
  };

  if (IS_VERCEL) {
    pushRelay(edgeUrl, token, "edge");
    pushRelay(cfUrl, token, "worker");
  } else {
    pushRelay(cfUrl, token, "worker");
    pushRelay(edgeUrl, token, "edge");
  }
  return out;
}

/**
 * Return configured optional non-AWS HTTPS egress relay settings for Hindi providers.
 */
export function getHindiRelayConfig() {
  return getHindiRelayConfigs()[0] || null;
}

async function sendRelayRequest(relay, targetUrl, reqOpts = {}, safeOpts = {}) {
  await assertSafeHttpsTarget(targetUrl, safeOpts?.allowedHosts || null);
  await assertSafeHttpsTarget(relay.url);
  const relayHost = new URL(relay.url).hostname;
  const { res } = await safeFetch(
    relay.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Relay-Hop": "1",
        ...(relay.token ? { "X-Relay-Auth": relay.token } : {}),
      },
      body: JSON.stringify({
        url: targetUrl,
        method: String(reqOpts.method || "GET").toUpperCase(),
        headers: reqOpts.headers || {},
        body: typeof reqOpts.body === "string" ? reqOpts.body : undefined,
        ...(reqOpts.followRavokMaster ? { followRavokMaster: true } : {}),
      }),
      signal: reqOpts.signal,
    },
    {
      allowedHosts: new Set([relayHost]),
      maxRedirectHops: 0,
      redirectAllowedHosts: new Set([relayHost]),
      preferHttp2: true,
    }
  );
  return res;
}

/**
 * Forward an already-allowlisted Hindi upstream request through configured validated HTTPS relays.
 */
export async function fetchViaHindiRelay(
  targetUrl,
  reqOpts = {},
  safeOpts = {},
  relayOverride = null
) {
  if (relayOverride) {
    if (!relayOverride?.url) {
      throw new Error("Hindi relay not configured");
    }
    return sendRelayRequest(relayOverride, targetUrl, reqOpts, safeOpts);
  }

  const relays = getHindiRelayConfigs();
  if (!relays.length) {
    throw new Error("Hindi relay not configured");
  }

  let lastRes = null;
  let lastErr = null;
  for (let i = 0; i < relays.length; i += 1) {
    if (reqOpts.signal?.aborted) {
      throw reqOpts.signal.reason || new DOMException("The operation was aborted", "AbortError");
    }
    try {
      const res = await sendRelayRequest(relays[i], targetUrl, reqOpts, safeOpts);
      const isLast = i === relays.length - 1;
      if ((res.status !== 403 && res.status !== 429 && res.status < 500) || isLast) {
        return res;
      }
      await res.body?.cancel().catch(() => {});
      lastRes = res;
    } catch (err) {
      if (reqOpts.signal?.aborted) throw err;
      lastErr = err;
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error("Hindi relay failed");
}

async function fetchHindiTarget(url, reqOpts, safeOpts) {
  const relays = getHindiRelayConfigs();
  const direct = () => safeFetch(url, reqOpts, safeOpts);

  if (!relays.length) {
    const out = await direct();
    return { res: out.res, viaRelay: false };
  }

  if (IS_VERCEL) {
    let lastBlockedStatus = 0;
    for (const relay of relays) {
      if (reqOpts.signal?.aborted) break;
      try {
        const relayRes = await sendRelayRequest(relay, url, reqOpts, safeOpts);
        if (relayRes.status !== 403 && relayRes.status !== 429 && relayRes.status < 500) {
          return { res: relayRes, viaRelay: true };
        }
        lastBlockedStatus = relayRes.status;
        await relayRes.body?.cancel().catch(() => {});
      } catch (err) {
        if (reqOpts.signal?.aborted) throw err;
      }
    }
    try {
      const out = await direct();
      return { res: out.res, viaRelay: false };
    } catch (err) {
      if (lastBlockedStatus) {
        return { res: new Response("", { status: lastBlockedStatus }), viaRelay: false };
      }
      throw err;
    }
  }

  try {
    const out = await direct();
    if (out.res.status !== 403 && out.res.status !== 503 && out.res.status !== 429) {
      return { res: out.res, viaRelay: false };
    }
    await out.res.body?.cancel().catch(() => {});
    try {
      const relayRes = await fetchViaHindiRelay(url, reqOpts, safeOpts);
      return { res: relayRes, viaRelay: true };
    } catch {
      const retryOut = await direct();
      return { res: retryOut.res, viaRelay: false };
    }
  } catch {
    const relayRes = await fetchViaHindiRelay(url, reqOpts, safeOpts);
    return { res: relayRes, viaRelay: true };
  }
}

async function fetchHindiHostText(
  url,
  allowedHosts,
  extraHeaders = {},
  timeoutMs = 6000,
  signal = null
) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const reqSignal =
    signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([timeoutSignal, signal])
      : timeoutSignal;

  const isIndexHost = allowedHosts === ALLOWED_HINDI_INDEX_HOSTS;
  const cookieHdr = isIndexHost ? formatHindiCookieHeader() : "";
  const reqOpts = {
    headers: {
      "User-Agent": DEFAULT_USER_AGENT,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      ...(cookieHdr ? { Cookie: cookieHdr } : {}),
      ...extraHeaders,
    },
    signal: reqSignal,
  };
  const safeOpts = {
    allowedHosts,
    maxRedirectHops: 2,
    redirectAllowedHosts: allowedHosts,
    preferHttp2: true,
  };
  const { res, viaRelay } = await fetchHindiTarget(url, reqOpts, safeOpts);
  if (isIndexHost && !viaRelay) ingestHindiCookies(res);

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    const diag =
      res.status === 403 || res.status === 503 || res.status === 429
        ? `upstream_http_${res.status}`
        : `upstream_error_${res.status}`;
    return {
      ok: false,
      status: res.status,
      blocked: res.status === 403 || res.status === 503 || res.status === 429,
      diag,
      text: "",
    };
  }
  const text = (await readBodyLimited(res, MAX_HTML_BYTES)).toString("utf8");
  if (isChallengeHtml(text)) {
    return {
      ok: false,
      status: res.status,
      blocked: true,
      diag: "upstream_challenge",
      text: "",
    };
  }
  return { ok: true, status: res.status, blocked: false, diag: "ok", text };
}

async function searchAnimeSalt(query, signal = null) {
  const key = normalizeText(query);
  if (!key) return { items: [], diag: "no_search_match", blocked: false };
  const cached = getBoundedCache(searchCache, key);
  if (cached) return { items: cached.val, diag: "ok", blocked: false };

  const r = await fetchHindiHostText(
    `${HINDI_BASE_URL}/?s=${encodeURIComponent(query)}`,
    ALLOWED_HINDI_INDEX_HOSTS,
    { Referer: `${HINDI_BASE_URL}/` },
    5000,
    signal
  );
  if (!r.ok) {
    return { items: [], diag: r.diag, blocked: r.blocked };
  }

  const $ = cheerio.load(r.text);
  const items = [];
  $("article").each((_, el) => {
    const $art = $(el);
    const href = $art.find("a.lnk-blk").attr("href") || $art.find("a[href]").first().attr("href") || "";
    const match = href.match(/\/(series|movies)\/([^/?#]+)\/?$/i);
    if (!match) return;
    const isMovie = match[1].toLowerCase() === "movies";
    const slug = match[2];
    const title = $art.find(".entry-title").first().text().trim() || slug.replace(/-/g, " ");
    items.push({ isMovie, slug, title });
  });

  setBoundedCache(searchCache, key, items, 10 * 60_000);
  return { items, diag: items.length ? "ok" : "no_search_match", blocked: false };
}

async function getSeriesSeasons(seriesSlug, signal = null) {
  const cached = getBoundedCache(seriesCache, seriesSlug);
  if (cached) return cached.val;

  const r = await fetchHindiHostText(
    `${HINDI_BASE_URL}/series/${encodeURIComponent(seriesSlug)}/`,
    ALLOWED_HINDI_INDEX_HOSTS,
    { Referer: `${HINDI_BASE_URL}/` },
    5000,
    signal
  );
  if (!r.ok) return [];

  const $ = cheerio.load(r.text);
  const seasons = [];
  $("[data-season]").each((_, el) => {
    const $el = $(el);
    const season = Number.parseInt($el.attr("data-season") || "", 10);
    if (!Number.isFinite(season)) return;
    const label = $el.text().replace(/\s+/g, " ").trim();
    const range = label.match(/(\d+)\s*-\s*(\d+)/);
    seasons.push({
      season,
      minEp: range ? Number.parseInt(range[1], 10) : 1,
      maxEp: range ? Number.parseInt(range[2], 10) : 9999,
      isSubOnly: /\[sub\]/i.test(label),
    });
  });

  setBoundedCache(seriesCache, seriesSlug, seasons, 15 * 60_000);
  return seasons;
}

function parseEpisodeHindiEmbed(html) {
  const ravokHash = html.match(/https?:\/\/ravok\.buzz\/video\/([A-Za-z0-9]+)/)?.[1] || null;
  if (!ravokHash) return { match: null, diag: "no_embed" };

  const plyrRaw = html.match(/player\.php\?data=([A-Za-z0-9+/=_%-]+)/)?.[1];
  let hasHindi = false;
  const languages = [];
  if (plyrRaw) {
    try {
      const json = JSON.parse(Buffer.from(decodeURIComponent(plyrRaw), "base64").toString("utf8"));
      if (Array.isArray(json)) {
        for (const item of json) {
          if (item?.language) {
            languages.push(String(item.language));
            if (/hindi/i.test(String(item.language))) hasHindi = true;
          }
        }
      }
    } catch {}
  }

  // Only expose the HIN source when Hindi is confirmed present in player.php metadata
  if (!hasHindi) return { match: null, diag: "no_hindi_track" };
  return { match: { provider: "ravok", ravokHash, languages }, diag: "ok" };
}

function toUrlSlug(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function deriveDirectSlugCandidates({ slug = "", baseTitle = "", fullTitle = "" }) {
  const fromBase = toUrlSlug(baseTitle);
  const fromFull = toUrlSlug(fullTitle);
  const fromKaido = String(slug || "")
    .toLowerCase()
    .replace(/-[a-z0-9]{3,6}$/i, "")
    .replace(/-(?:season|part)-\d+$/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const extra = fromBase === "dandadan" ? "dan-da-dan" : "";
  return [...new Set([fromBase, fromKaido, extra, fromFull].filter((s) => /^[a-z0-9-]{2,80}$/.test(s)))].slice(0, 2);
}

/**
 * Find a verified Hindi audio Ravok server option for an anime episode via AnimeSalt.
 * Returns null cleanly if no match or no Hindi audio track exists.
 */
export async function findHindiOptionForEpisode({
  title = "",
  jpTitle = "",
  altNames = "",
  mediaType = "",
  epNum = "1",
  slug = "",
  signal = null,
  onDiag = null,
}) {
  if (process.env.ENABLE_HINDI_AUDIO === "0") {
    onDiag?.("disabled");
    return null;
  }
  if (IS_TEST_ENV) {
    const out = hindiResolverForTest
      ? await hindiResolverForTest({ title, jpTitle, altNames, mediaType, epNum, slug })
      : null;
    onDiag?.(out?.ravokHash ? "ok" : "no_search_match");
    return out;
  }

  const cacheKey = `${slug}|${epNum}|${title}`;
  const redisCacheKey = `hin:${slug}:${epNum}`;
  const cached = getBoundedCache(epMatchCache, cacheKey);
  if (cached) {
    onDiag?.(cached.val?.diag || (cached.val?.match ? "ok" : "no_search_match"));
    return cached.val?.match ?? null;
  }
  const sharedHit = await getSharedCatalogCache(redisCacheKey);
  if (sharedHit?.data && typeof sharedHit.data === "object") {
    const val = sharedHit.data;
    setBoundedCache(epMatchCache, cacheKey, val, val.match ? 10 * 60_000 : 3 * 60_000);
    onDiag?.(val.diag || (val.match ? "ok" : "no_search_match"));
    return val.match ?? null;
  }
  if (inflightLookups.has(cacheKey)) {
    const res = await inflightLookups.get(cacheKey);
    onDiag?.(res?.diag || (res?.match ? "ok" : "no_search_match"));
    return res?.match ?? null;
  }

  const job = (async () => {
    try {
      const preferMovie = /^movie$/i.test(String(mediaType || "").trim());
      const { fullTitle, baseTitle, season } = extractFranchiseAndSeason(title);
      const num = Number.parseInt(String(epNum || "1"), 10) || 1;
      let directBlockDiag = null;

      // Fast-path edge-cached permalinks first (avoids slow /?s= query string & search WAF challenges)
      if (!preferMovie) {
        const directSlugs = deriveDirectSlugCandidates({ slug, baseTitle, fullTitle });
        if (directSlugs.length) {
          const directChecks = await Promise.all(
            directSlugs.map(async (candSlug) => {
              if (signal?.aborted) return { match: null, blocked: true, diag: "timeout" };
              const epUrl = `${HINDI_BASE_URL}/episode/${encodeURIComponent(candSlug)}-${season}x${num}/`;
              const page = await fetchHindiHostText(
                epUrl,
                ALLOWED_HINDI_INDEX_HOSTS,
                { Referer: `${HINDI_BASE_URL}/series/${encodeURIComponent(candSlug)}/` },
                4500,
                signal
              ).catch(() => ({ ok: false, blocked: false, diag: "upstream_error" }));
              if (page.ok) {
                const parsed = parseEpisodeHindiEmbed(page.text);
                if (parsed.match) return { match: parsed.match, blocked: false, diag: "ok" };
              }
              return { match: null, blocked: Boolean(page.blocked), diag: page.diag };
            })
          );
          const hit = directChecks.find((d) => d.match);
          if (hit) {
            const foundVal = { match: hit.match, diag: "ok" };
            setBoundedCache(epMatchCache, cacheKey, foundVal, 10 * 60_000);
            setSharedCatalogCache(redisCacheKey, foundVal, 600, 1800);
            return { match: hit.match, diag: "ok", transient: false };
          }
          if (directChecks.length > 0 && directChecks.every((d) => d.blocked)) {
            return {
              match: null,
              diag: directChecks[0].diag || "upstream_http_403",
              transient: true,
            };
          }
          const blockedDirect = directChecks.find((d) => d.blocked);
          if (blockedDirect) directBlockDiag = blockedDirect.diag;
        }
      }

      const colonHead = baseTitle.includes(":") ? baseTitle.split(":")[0].trim() : "";
      const searchQueries = [
        ...new Set([fullTitle, baseTitle, colonHead, jpTitle].filter((q) => q && q.length >= 2)),
      ].slice(0, 4);
      if (!searchQueries.length) {
        return {
          match: null,
          diag: directBlockDiag || "no_search_match",
          transient: Boolean(directBlockDiag),
        };
      }

      let candidates = [];
      let lastSearchBlockDiag = directBlockDiag;
      const batch1 = await Promise.all(
        searchQueries.slice(0, 2).map((q) => searchAnimeSalt(q, signal))
      );
      for (const res of batch1) {
        candidates.push(...res.items);
        if (res.blocked && !res.items.length) lastSearchBlockDiag = res.diag;
      }
      if (!candidates.length && searchQueries.length > 2 && !signal?.aborted) {
        const batch2 = await Promise.all(
          searchQueries.slice(2, 4).map((q) => searchAnimeSalt(q, signal))
        );
        for (const res of batch2) {
          candidates.push(...res.items);
          if (res.blocked && !res.items.length) lastSearchBlockDiag = res.diag;
        }
      }

      const unique = new Map();
      for (const c of candidates) {
        unique.set(`${c.isMovie ? "m" : "s"}:${c.slug}`, c);
      }

      const ranked = [...unique.values()]
        .map((c) => ({
          ...c,
          score: scoreCandidate(c, [fullTitle, baseTitle, jpTitle, ...(String(altNames || "").split(","))], preferMovie),
        }))
        .filter((c) => c.score >= 30)
        .sort((a, b) => b.score - a.score);

      const best = ranked[0];
      if (!best) {
        if (lastSearchBlockDiag) {
          return { match: null, diag: lastSearchBlockDiag, transient: true };
        }
        const missVal = { match: null, diag: "no_search_match" };
        setBoundedCache(epMatchCache, cacheKey, missVal, 3 * 60_000);
        setSharedCatalogCache(redisCacheKey, missVal, 180, 300);
        return { match: null, diag: "no_search_match", transient: false };
      }

      let found = null;
      let epDiag = "no_ep_page";
      let epBlocked = false;

      if (best.isMovie) {
        if (signal?.aborted) return { match: null, diag: "timeout", transient: true };
        const page = await fetchHindiHostText(
          `${HINDI_BASE_URL}/movies/${encodeURIComponent(best.slug)}/`,
          ALLOWED_HINDI_INDEX_HOSTS,
          { Referer: `${HINDI_BASE_URL}/` },
          5000,
          signal
        );
        if (page.ok) {
          const parsed = parseEpisodeHindiEmbed(page.text);
          found = parsed.match;
          epDiag = parsed.diag;
        } else if (page.blocked) {
          epBlocked = true;
          epDiag = page.diag;
        }
      } else {
        const trySeasons = [season];
        if (num > 32 || season > 1) {
          if (signal?.aborted) return { match: null, diag: "timeout", transient: true };
          const seasons = await getSeriesSeasons(best.slug, signal);
          const matchingRange = seasons.find((s) => !s.isSubOnly && num >= s.minEp && num <= s.maxEp);
          if (matchingRange && !trySeasons.includes(matchingRange.season)) {
            trySeasons.unshift(matchingRange.season);
          }
          if (!trySeasons.includes(1)) trySeasons.push(1);
        }

        for (const sNum of trySeasons.slice(0, 2)) {
          if (signal?.aborted) return { match: null, diag: "timeout", transient: true };
          const epPageUrl = `${HINDI_BASE_URL}/episode/${encodeURIComponent(best.slug)}-${sNum}x${num}/`;
          const page = await fetchHindiHostText(
            epPageUrl,
            ALLOWED_HINDI_INDEX_HOSTS,
            { Referer: `${HINDI_BASE_URL}/series/${encodeURIComponent(best.slug)}/` },
            5000,
            signal
          );
          if (page.ok) {
            const parsed = parseEpisodeHindiEmbed(page.text);
            epDiag = parsed.diag;
            if (parsed.match) {
              found = parsed.match;
              break;
            }
          } else if (page.blocked) {
            epBlocked = true;
            epDiag = page.diag;
          }
        }
      }

      if (!epBlocked) {
        const finalVal = { match: found, diag: epDiag };
        setBoundedCache(
          epMatchCache,
          cacheKey,
          finalVal,
          found ? 10 * 60_000 : 3 * 60_000
        );
        setSharedCatalogCache(redisCacheKey, finalVal, found ? 600 : 180, found ? 1800 : 300);
      }
      return { match: found, diag: epDiag, transient: epBlocked };
    } catch {
      return {
        match: null,
        diag: signal?.aborted ? "timeout" : "upstream_error",
        transient: true,
      };
    } finally {
      inflightLookups.delete(cacheKey);
    }
  })();

  inflightLookups.set(cacheKey, job);
  const res = await job;
  onDiag?.(res?.diag || (res?.match ? "ok" : "no_search_match"));
  return res?.match ?? null;
}

/**
 * Extract optional intro/outro intervals from Dean Edwards packer payload without eval().
 */
export function extractPackerSkipIntervals(html) {
  try {
    const m = String(html || "").match(
      /eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/
    );
    if (!m) return {};
    const [, rawP, aStr, cStr, dictStr] = m;
    const base = Number(aStr);
    const dict = dictStr.split("|");
    let count = Number(cStr);
    const table = new Map();
    const encodeBase = (num) => {
      const prefix = num < base ? "" : encodeBase(Math.floor(num / base));
      const rem = num % base;
      return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
    };
    while (count--) {
      table.set(encodeBase(count), dict[count] || encodeBase(count));
    }
    const unpacked = rawP.replace(/\b\w+\b/g, (w) => table.get(w) ?? w);
    const parseRange = (key) => {
      const rm = unpacked.match(new RegExp(`"${key}":"(\\d+)-(\\d+)"`));
      if (!rm) return null;
      const start = Number(rm[1]);
      const end = Number(rm[2]);
      return Number.isFinite(start) && Number.isFinite(end) && end > start ? [start, end] : null;
    };
    return {
      intro: parseRange("intro"),
      outro: parseRange("outro"),
    };
  } catch {
    return {};
  }
}

/**
 * Read a short-lived same-instance cached Ravok master playlist fetched atomically with getVideo.
 */
export function getCachedRavokMaster(ravokHash) {
  const hit = getBoundedCache(ravokMasterCache, String(ravokHash || ""));
  return hit ? hit.val : null;
}

/**
 * Call Ravok getVideo and fetch the IP-bound master playlist from the exact same egress IP.
 */
export async function fetchRavokMasterPlaylist(ravokHash, timeoutMs = 12000) {
  if (!/^[A-Za-z0-9]{8,64}$/.test(String(ravokHash || ""))) {
    throw new Error("Invalid stream hash");
  }

  const videoPageUrl = `${RAVOK_BASE_URL}/video/${encodeURIComponent(ravokHash)}`;
  const apiUrl = `${RAVOK_BASE_URL}/player/index.php?data=${encodeURIComponent(ravokHash)}&do=getVideo`;

  const apiFetch = await fetchHindiTarget(
    apiUrl,
    {
      method: "POST",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Referer: videoPageUrl,
        Origin: RAVOK_BASE_URL,
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `hash=${encodeURIComponent(ravokHash)}&r=${encodeURIComponent(`${HINDI_BASE_URL}/`)}`,
      followRavokMaster: true,
      signal: AbortSignal.timeout(timeoutMs),
    },
    { allowedHosts: ALLOWED_HINDI_PLAYER_HOSTS, maxRedirectHops: 0, preferHttp2: true }
  );

  if (!apiFetch.res.ok) {
    await apiFetch.res.body?.cancel().catch(() => {});
    throw new Error("Hindi stream unavailable");
  }

  const srcJson = JSON.parse((await readBodyLimited(apiFetch.res, MAX_HTML_BYTES)).toString("utf8"));
  const rawMasterUrl = srcJson?.masterUrl || srcJson?.videoSource || srcJson?.securedLink;
  if (!rawMasterUrl || !srcJson?.hls) {
    throw new Error("Hindi stream unavailable");
  }

  await assertSafeHttpsTarget(rawMasterUrl);

  let masterPlaylistText =
    typeof srcJson.masterPlaylistText === "string" ? srcJson.masterPlaylistText : "";
  if (!masterPlaylistText || !masterPlaylistText.includes("#EXTM3U")) {
    const directMaster = await safeFetch(
      rawMasterUrl,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Referer: `${RAVOK_BASE_URL}/`,
          Origin: RAVOK_BASE_URL,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      { maxRedirectHops: 0 }
    );
    if (!directMaster.res.ok) {
      await directMaster.res.body?.cancel().catch(() => {});
      throw new Error("Hindi stream unavailable");
    }
    masterPlaylistText = (await readBodyLimited(directMaster.res, 1024 * 1024)).toString("utf8");
  }

  if (!masterPlaylistText.includes("#EXTM3U")) {
    throw new Error("Hindi stream unavailable");
  }

  const result = { masterUrl: rawMasterUrl, masterPlaylistText };
  setBoundedCache(ravokMasterCache, String(ravokHash), result, 3 * 60_000);
  return result;
}

/**
 * Resolve a sealed Hindi multi-audio HLS stream from Ravok and bind it to the user's vault session.
 */
export async function resolveHindiStream({
  ravokHash,
  watchSlug,
  epKey = "",
  sid,
  clientIp = "",
  replaceGid = "",
}) {
  if (process.env.ENABLE_HINDI_AUDIO === "0") {
    throw new Error("Hindi stream disabled");
  }
  if (!/^[A-Za-z0-9]{8,64}$/.test(String(ravokHash || ""))) {
    throw new Error("Invalid stream hash");
  }

  const gid = b64url(crypto.randomBytes(12));
  const streamLimit = await registerConcurrentStream({
    ip: clientIp,
    sid,
    gid,
    replaceGid,
    ttlSec: 90,
  });
  if (!streamLimit.allowed) {
    throw new PlaybackLimitError(
      streamLimit.reason === "QUOTA"
        ? "Daily streaming quota reached"
        : "Concurrent playback limit reached",
      streamLimit.retryAfter || 15
    );
  }

  try {
    const cachedMaster = getCachedRavokMaster(ravokHash);
    const cachedSkip = getBoundedCache(ravokSkipCache, String(ravokHash));
    const videoPageUrl = `${RAVOK_BASE_URL}/video/${encodeURIComponent(ravokHash)}`;

    const masterPromise = cachedMaster
      ? Promise.resolve(cachedMaster)
      : fetchRavokMasterPlaylist(ravokHash, 10000);

    const skipPromise = cachedSkip
      ? Promise.resolve(cachedSkip.val)
      : fetchHindiHostText(
          videoPageUrl,
          ALLOWED_HINDI_PLAYER_HOSTS,
          { Referer: `${HINDI_BASE_URL}/` },
          2000
        )
          .then((vp) => {
            const parsed = vp.ok ? extractPackerSkipIntervals(vp.text) : {};
            const val = { intro: parsed.intro || null, outro: parsed.outro || null };
            if (vp.ok) setBoundedCache(ravokSkipCache, String(ravokHash), val, 10 * 60_000);
            return val;
          })
          .catch(() => ({ intro: null, outro: null }));

    const masterInfo = await masterPromise;
    // Never delay playback waiting on optional skip timestamps; give at most 350ms grace
    const skip = await Promise.race([
      skipPromise,
      new Promise((resolve) => setTimeout(() => resolve({ intro: null, outro: null }), 350)),
    ]);

    const rawMasterUrl = masterInfo.masterUrl;
    const ravokRef = `${RAVOK_BASE_URL}/`;
    const bindOpts = { ep: epKey || String(watchSlug || ""), gid };

    const m3u8Id = vault.seal(
      sid,
      "m3u8",
      {
        url: rawMasterUrl,
        ref: ravokRef,
        preferAudioLang: "hin",
        provider: "ravok",
        ravokHash,
      },
      MANIFEST_TOKEN_TTL_MS,
      bindOpts
    );

    const grantToken = vault.seal(
      sid,
      "grant",
      {
        gid,
        ep: bindOpts.ep,
        slug: watchSlug,
        masterUrl: rawMasterUrl,
        ref: ravokRef,
        preferAudioLang: "hin",
        provider: "ravok",
        ravokHash,
      },
      PLAY_GRANT_TTL_MS,
      bindOpts
    );

    return {
      streamUrl: `/m/${m3u8Id}.m3u8`,
      downloadUrl: null, // Demuxed multi-audio HLS stream
      grantToken,
      tokenTtlMs: SEGMENT_TOKEN_TTL_MS,
      manifestTtlMs: MANIFEST_TOKEN_TTL_MS,
      preferAudioLang: "hin",
      tracks: [],
      thumbsUrl: null,
      skip: {
        intro: skip?.intro || null,
        outro: skip?.outro || null,
      },
    };
  } catch (err) {
    await releaseConcurrentStream({ ip: clientIp, gid }).catch(() => {});
    throw err;
  }
}
