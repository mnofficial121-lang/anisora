import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { DEFAULT_USER_AGENT, IS_TEST_ENV } from "./config.js";
import { b64url } from "./crypto.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import { registerConcurrentStream } from "./redis.js";
import { MANIFEST_TOKEN_TTL_MS, PLAY_GRANT_TTL_MS, SEGMENT_TOKEN_TTL_MS, vault } from "./security.js";
import { PlaybackLimitError } from "./stream.js";

export const ALLOWED_HINDI_INDEX_HOSTS = new Set(["animesalt.cx", "www.animesalt.cx"]);
export const ALLOWED_HINDI_PLAYER_HOSTS = new Set(["ravok.buzz", "www.ravok.buzz"]);

const HINDI_BASE_URL = "https://animesalt.cx";
const RAVOK_BASE_URL = "https://ravok.buzz";
const MAX_HTML_BYTES = 1 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 150;

const searchCache = new Map(); // queryKey -> { exp, items }
const seriesCache = new Map(); // seriesSlug -> { exp, seasons: [{ season, minEp, maxEp, isSub }] }
const epMatchCache = new Map(); // cacheKey -> { exp, match }
const inflightLookups = new Map();

let hindiResolverForTest = null;
export function setHindiResolverForTest(fn) {
  if (process.env.NODE_ENV === "test") {
    hindiResolverForTest = typeof fn === "function" ? fn : null;
  }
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

function scoreCandidate(cand, queries, preferMovie) {
  const candNorm = normalizeText(cand.title);
  if (!candNorm) return -1;
  const candWords = new Set(candNorm.split(" ").filter(Boolean));

  let best = 0;
  for (const q of queries) {
    const qNorm = normalizeText(q);
    if (!qNorm) continue;
    if (candNorm === qNorm) {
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

  const { res } = await safeFetch(
    url,
    {
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        ...extraHeaders,
      },
      signal: reqSignal,
    },
    { allowedHosts, maxRedirectHops: 1, redirectAllowedHosts: allowedHosts }
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status, text: "" };
  }
  const buf = await readBodyLimited(res, MAX_HTML_BYTES);
  return { ok: true, status: res.status, text: buf.toString("utf8") };
}

async function searchAnimeSalt(query, signal = null) {
  const key = normalizeText(query);
  if (!key) return [];
  const cached = getBoundedCache(searchCache, key);
  if (cached) return cached.val;

  const r = await fetchHindiHostText(
    `${HINDI_BASE_URL}/?s=${encodeURIComponent(query)}`,
    ALLOWED_HINDI_INDEX_HOSTS,
    { Referer: `${HINDI_BASE_URL}/` },
    5000,
    signal
  );
  if (!r.ok) return [];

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
  return items;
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
  if (!ravokHash) return null;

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
  if (!hasHindi) return null;
  return { provider: "ravok", ravokHash, languages };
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
}) {
  if (process.env.ENABLE_HINDI_AUDIO === "0") {
    return null;
  }
  if (IS_TEST_ENV) {
    return hindiResolverForTest
      ? hindiResolverForTest({ title, jpTitle, altNames, mediaType, epNum, slug })
      : null;
  }

  const cacheKey = `${slug}|${epNum}|${title}`;
  const cached = getBoundedCache(epMatchCache, cacheKey);
  if (cached) return cached.val;
  if (inflightLookups.has(cacheKey)) return inflightLookups.get(cacheKey);

  const job = (async () => {
    try {
      const preferMovie = /^movie$/i.test(String(mediaType || "").trim());
      const { fullTitle, baseTitle, season } = extractFranchiseAndSeason(title);
      const colonHead = baseTitle.includes(":") ? baseTitle.split(":")[0].trim() : "";
      const searchQueries = [
        ...new Set([fullTitle, baseTitle, colonHead, jpTitle].filter((q) => q && q.length >= 2)),
      ].slice(0, 4);
      if (!searchQueries.length) return null;

      let candidates = [];
      for (const q of searchQueries) {
        if (signal?.aborted) return null;
        const hits = await searchAnimeSalt(q, signal);
        candidates.push(...hits);
        if (hits.length > 0 && q === fullTitle && baseTitle === fullTitle) break;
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
        setBoundedCache(epMatchCache, cacheKey, null, 3 * 60_000);
        return null;
      }

      let found = null;
      const num = Number.parseInt(String(epNum || "1"), 10) || 1;

      if (best.isMovie) {
        if (signal?.aborted) return null;
        const page = await fetchHindiHostText(
          `${HINDI_BASE_URL}/movies/${encodeURIComponent(best.slug)}/`,
          ALLOWED_HINDI_INDEX_HOSTS,
          { Referer: `${HINDI_BASE_URL}/` },
          5000,
          signal
        );
        if (page.ok) found = parseEpisodeHindiEmbed(page.text);
      } else {
        const trySeasons = [season];
        if (num > 32 || season > 1) {
          if (signal?.aborted) return null;
          const seasons = await getSeriesSeasons(best.slug, signal);
          const matchingRange = seasons.find((s) => !s.isSubOnly && num >= s.minEp && num <= s.maxEp);
          if (matchingRange && !trySeasons.includes(matchingRange.season)) {
            trySeasons.unshift(matchingRange.season);
          }
          if (!trySeasons.includes(1)) trySeasons.push(1);
        }

        for (const sNum of trySeasons.slice(0, 2)) {
          if (signal?.aborted) return null;
          const epPageUrl = `${HINDI_BASE_URL}/episode/${encodeURIComponent(best.slug)}-${sNum}x${num}/`;
          const page = await fetchHindiHostText(
            epPageUrl,
            ALLOWED_HINDI_INDEX_HOSTS,
            { Referer: `${HINDI_BASE_URL}/series/${encodeURIComponent(best.slug)}/` },
            5000,
            signal
          );
          if (page.ok) {
            found = parseEpisodeHindiEmbed(page.text);
            if (found) break;
          }
        }
      }

      setBoundedCache(epMatchCache, cacheKey, found, found ? 10 * 60_000 : 3 * 60_000);
      return found;
    } catch {
      return null;
    } finally {
      inflightLookups.delete(cacheKey);
    }
  })();

  inflightLookups.set(cacheKey, job);
  return job;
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
    ttlSec: 180,
  });
  if (!streamLimit.allowed) {
    throw new PlaybackLimitError(
      streamLimit.reason === "QUOTA"
        ? "Daily streaming quota reached"
        : "Concurrent playback limit reached",
      streamLimit.retryAfter || 30
    );
  }

  const videoPageUrl = `${RAVOK_BASE_URL}/video/${encodeURIComponent(ravokHash)}`;
  const apiUrl = `${RAVOK_BASE_URL}/player/index.php?data=${encodeURIComponent(ravokHash)}&do=getVideo`;

  const [apiFetch, videoPage] = await Promise.all([
    safeFetch(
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
        signal: AbortSignal.timeout(12000),
      },
      { allowedHosts: ALLOWED_HINDI_PLAYER_HOSTS, maxRedirectHops: 0 }
    ),
    fetchHindiHostText(
      videoPageUrl,
      ALLOWED_HINDI_PLAYER_HOSTS,
      { Referer: `${HINDI_BASE_URL}/` },
      8000
    ).catch(() => ({ ok: false, text: "" })),
  ]);

  if (!apiFetch.res.ok) {
    await apiFetch.res.body?.cancel().catch(() => {});
    throw new Error("Hindi stream unavailable");
  }

  const srcJson = JSON.parse((await readBodyLimited(apiFetch.res, MAX_HTML_BYTES)).toString("utf8"));
  const rawMasterUrl = srcJson?.videoSource || srcJson?.securedLink;
  if (!rawMasterUrl || !srcJson?.hls) {
    throw new Error("Hindi stream unavailable");
  }

  await assertSafeHttpsTarget(rawMasterUrl);

  const ravokRef = `${RAVOK_BASE_URL}/`;
  const bindOpts = { ep: epKey || String(watchSlug || ""), gid };

  const m3u8Id = vault.seal(
    sid,
    "m3u8",
    { url: rawMasterUrl, ref: ravokRef, preferAudioLang: "hin" },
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
    },
    PLAY_GRANT_TTL_MS,
    bindOpts
  );

  const skip = videoPage.ok ? extractPackerSkipIntervals(videoPage.text) : {};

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
      intro: skip.intro || null,
      outro: skip.outro || null,
    },
  };
}
