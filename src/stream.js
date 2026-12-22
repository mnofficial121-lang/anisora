import crypto from "node:crypto";
import { ALLOWED_EMBED_HOSTS, DEFAULT_USER_AGENT } from "./config.js";
import { b64url, decryptMegaplayEnc } from "./crypto.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import { registerConcurrentStream, releaseConcurrentStream } from "./redis.js";
import {
  DL_TOKEN_TTL_MS,
  MANIFEST_TOKEN_TTL_MS,
  PLAY_GRANT_TTL_MS,
  SEGMENT_TOKEN_TTL_MS,
  VTT_TOKEN_TTL_MS,
  vault,
} from "./security.js";
import { upstream } from "./upstream.js";

const MAX_EMBED_BYTES = 1 * 1024 * 1024;
const MAX_SOURCES_BYTES = 1 * 1024 * 1024;
const MAX_RESOLVED_CACHE = 150;
const RESOLVED_TTL_MS = 4 * 60_000;
const resolvedStreamCache = new Map(); // linkId -> { exp, val }
const inflightResolvedStreams = new Map(); // linkId -> Promise

function getCachedResolvedStream(linkId) {
  const hit = resolvedStreamCache.get(linkId);
  if (!hit) return null;
  if (hit.exp <= Date.now()) {
    resolvedStreamCache.delete(linkId);
    return null;
  }
  return hit.val;
}

function setCachedResolvedStream(linkId, val) {
  if (!resolvedStreamCache.has(linkId) && resolvedStreamCache.size >= MAX_RESOLVED_CACHE) {
    const oldest = resolvedStreamCache.keys().next().value;
    if (oldest) resolvedStreamCache.delete(oldest);
  }
  resolvedStreamCache.set(linkId, { exp: Date.now() + RESOLVED_TTL_MS, val });
}

async function fetchUpstreamStreamMeta(linkId, watchSlug) {
  const cached = getCachedResolvedStream(linkId);
  if (cached) return cached;
  if (inflightResolvedStreams.has(linkId)) return inflightResolvedStreams.get(linkId);

  const job = (async () => {
    const refererPath = watchSlug ? `/watch/${watchSlug}` : "/home";
    const serverRes = await upstream.fetchAjax(
      `/ajax/server?get=${encodeURIComponent(linkId)}`,
      refererPath
    );

    const embedUrl = serverRes?.result?.url;
    if (!embedUrl) {
      throw new Error("Stream unavailable");
    }

    const parsedEmbed = await assertSafeHttpsTarget(embedUrl, ALLOWED_EMBED_HOSTS);
    const embedOrigin = parsedEmbed.origin || parsedEmbed.url.origin;

    const { res: embedPageRes } = await safeFetch(
      embedUrl,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Referer: `${upstream.baseUrl}/`,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(10000),
      },
      { allowedHosts: ALLOWED_EMBED_HOSTS, maxRedirectHops: 0 }
    );

    if (!embedPageRes.ok) {
      await embedPageRes.body?.cancel().catch(() => {});
      throw new Error("Stream unavailable");
    }

    const embedHtml = (await readBodyLimited(embedPageRes, MAX_EMBED_BYTES)).toString("utf8");
    const dataId =
      embedHtml.match(/id="megaplay-player"[\s\S]*?data-id="([^"]+)"/)?.[1] ||
      embedHtml.match(/data-id="([^"]+)"/)?.[1] ||
      embedUrl.match(/\/s-\d+\/([^/?]+)/)?.[1];

    if (!dataId) {
      throw new Error("Stream unavailable");
    }

    const sourcesUrl = `${embedOrigin}/stream/getSources?id=${encodeURIComponent(
      dataId
    )}&platform=OTHER&st=other`;

    const { res: srcRes } = await safeFetch(
      sourcesUrl,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Referer: `${embedOrigin}/`,
          Origin: embedOrigin,
          "X-Requested-With": "XMLHttpRequest",
          Accept: "application/json, text/javascript, */*; q=0.01",
        },
        signal: AbortSignal.timeout(10000),
      },
      { allowedHosts: ALLOWED_EMBED_HOSTS, maxRedirectHops: 0 }
    );

    if (!srcRes.ok) {
      await srcRes.body?.cancel().catch(() => {});
      throw new Error("Stream unavailable");
    }

    const srcJson = JSON.parse(
      (await readBodyLimited(srcRes, MAX_SOURCES_BYTES)).toString("utf8")
    );
    if (srcJson.error) {
      throw new Error("Stream unavailable");
    }

    let decrypted = null;
    if (srcJson.enc) {
      decrypted = decryptMegaplayEnc(srcJson.enc);
    } else if (srcJson.sources) {
      decrypted = srcJson;
    }

    const rawMasterUrl =
      decrypted?.file ||
      (Array.isArray(decrypted?.sources) ? decrypted.sources[0]?.file : null);

    if (!rawMasterUrl) {
      throw new Error("Stream unavailable");
    }
    await assertSafeHttpsTarget(rawMasterUrl);

    const safeTracks = [];
    for (const t of srcJson.tracks || []) {
      if (!t?.file) continue;
      try {
        await assertSafeHttpsTarget(t.file);
        safeTracks.push(t);
      } catch {
        continue;
      }
    }

    const ajaxSkip = serverRes?.result?.skip_data || {};
    const intro = normalizeInterval(ajaxSkip.intro) || normalizeInterval(srcJson.intro);
    const outro = normalizeInterval(ajaxSkip.outro) || normalizeInterval(srcJson.outro);

    const val = {
      rawMasterUrl,
      embedRef: `${embedOrigin}/`,
      tracks: safeTracks,
      skip: { intro, outro },
    };
    setCachedResolvedStream(linkId, val);
    return val;
  })().finally(() => {
    inflightResolvedStreams.delete(linkId);
  });

  inflightResolvedStreams.set(linkId, job);
  return job;
}

export class PlaybackLimitError extends Error {
  constructor(message, retryAfter = 30) {
    super(message);
    this.status = 429;
    this.retryAfter = retryAfter;
  }
}

function normalizeInterval(arrOrObj) {
  if (Array.isArray(arrOrObj) && arrOrObj.length >= 2) {
    const start = Number(arrOrObj[0]);
    const end = Number(arrOrObj[1]);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return [start, end];
    }
  } else if (arrOrObj && typeof arrOrObj === "object") {
    const start = Number(arrOrObj.start);
    const end = Number(arrOrObj.end);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return [start, end];
    }
  }
  return null;
}

export async function resolveSealedStream({
  linkId,
  watchSlug,
  epKey = "",
  sid,
  clientIp = "",
  replaceGid = "",
  titleLabel,
}) {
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
    const { rawMasterUrl, embedRef, tracks: safeTracks, skip } =
      await fetchUpstreamStreamMeta(linkId, watchSlug);

    const bindOpts = { ep: epKey || String(watchSlug || ""), gid };
    const m3u8Id = vault.seal(sid, "m3u8", { url: rawMasterUrl, ref: embedRef }, MANIFEST_TOKEN_TTL_MS, bindOpts);
    const dlId = vault.seal(
      sid,
      "dl",
      {
        masterUrl: rawMasterUrl,
        ref: embedRef,
        filename: titleLabel || "AniSora-Episode",
      },
      DL_TOKEN_TTL_MS,
      bindOpts
    );

    const tracks = [];
    let thumbsUrl = null;
    for (const t of safeTracks) {
      if (t.kind === "thumbnails") {
        const vttId = vault.seal(
          sid,
          "vtt",
          {
            url: t.file,
            ref: embedRef,
            isThumbs: true,
          },
          VTT_TOKEN_TTL_MS,
          bindOpts
        );
        thumbsUrl = `/v/${vttId}.vtt`;
      } else if (t.kind === "captions" || t.kind === "subtitles") {
        const vttId = vault.seal(
          sid,
          "vtt",
          {
            url: t.file,
            ref: embedRef,
            isThumbs: false,
          },
          VTT_TOKEN_TTL_MS,
          bindOpts
        );
        tracks.push({
          label: t.label || "Subtitles",
          url: `/v/${vttId}.vtt`,
          isDefault: /english/i.test(t.label || ""),
        });
      }
    }

    const grantToken = vault.seal(
      sid,
      "grant",
      {
        gid,
        ep: bindOpts.ep,
        slug: watchSlug,
        masterUrl: rawMasterUrl,
        ref: embedRef,
      },
      PLAY_GRANT_TTL_MS,
      bindOpts
    );

    return {
      streamUrl: `/m/${m3u8Id}.m3u8`,
      downloadUrl: `/d/${dlId}`,
      grantToken,
      tokenTtlMs: SEGMENT_TOKEN_TTL_MS,
      manifestTtlMs: MANIFEST_TOKEN_TTL_MS,
      tracks,
      thumbsUrl,
      skip,
    };
  } catch (err) {
    await releaseConcurrentStream({ ip: clientIp, gid }).catch(() => {});
    throw err;
  }
}
