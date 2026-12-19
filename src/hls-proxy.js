import crypto from "node:crypto";
import { ALLOWED_EMBED_HOSTS, DEFAULT_USER_AGENT } from "./config.js";
import { signCdnUrl } from "./crypto.js";
import {
  ALLOWED_HINDI_PLAYER_HOSTS,
  fetchRavokMasterPlaylist,
  fetchViaHindiRelay,
  getCachedRavokMaster,
  getHindiRelayConfig,
} from "./hindi.js";
import { recordSecurityEvent } from "./monitor.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import {
  acquireDistributedDownloadLock,
  flushBandwidthToRedis,
  recordAbuseFailure,
  releaseDistributedDownloadLock,
  trackMediaBandwidthLocally,
} from "./redis.js";
import {
  MANIFEST_TOKEN_TTL_MS,
  requireMediaAuth,
  SEGMENT_TOKEN_TTL_MS,
  vault,
} from "./security.js";

const DEFAULT_IMAGE_REFERER = [...ALLOWED_EMBED_HOSTS][0]
  ? `https://${[...ALLOWED_EMBED_HOSTS][0]}/`
  : "";

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_VTT_BYTES = 2 * 1024 * 1024;
const MAX_IMG_BYTES = 4 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 25 * 1024 * 1024;
const MAX_DOWNLOAD_SEGMENTS = 1200;

export const SAFE_IMG_PATH_RE = /^\/img\/[A-Za-z0-9_-]+$/;

const ALLOWED_RASTER_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const ACTIVE_DOC_MIMES = new Set([
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
]);

const ALLOWED_SEGMENT_MIMES = new Set([
  "video/mp2t",
  "video/mp4",
  "video/iso.segment",
  "audio/mp4",
  "audio/aac",
  "audio/mpeg",
  "application/mp4",
  "application/octet-stream",
]);

export function normalizeDeclaredMime(raw) {
  const clean = String(raw || "").split(";")[0].trim().toLowerCase();
  if (clean === "image/jpg") return "image/jpeg";
  if (clean === "binary/octet-stream") return "application/octet-stream";
  return clean;
}

function startsWithTextSignature(buf, prefixes) {
  if (!buf || buf.length === 0) return false;
  const head = buf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  return prefixes.some((p) => head.startsWith(p));
}

export function detectRasterImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (startsWithTextSignature(buf, ["<svg", "<?xml", "<!doctype", "<html", "<script"])) {
    return null;
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") {
      return "image/gif";
    }
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") {
      return "image/avif";
    }
  }
  return null;
}

export function validateImagePayload(buf, rawDeclaredMime, { allowRasterMismatch = false } = {}) {
  const declared = normalizeDeclaredMime(rawDeclaredMime);
  if (declared && !ALLOWED_RASTER_IMAGE_MIMES.has(declared)) {
    if (!allowRasterMismatch || declared !== "application/octet-stream") {
      return null;
    }
  }
  const detected = detectRasterImageMime(buf);
  if (!detected) return null;
  if (!allowRasterMismatch && declared && declared !== detected) {
    return null;
  }
  return detected;
}

export function validateSegmentPayload(buf, rawDeclaredMime) {
  if (!buf || buf.length === 0) return null;
  if (startsWithTextSignature(buf, ["<svg", "<?xml", "<!doctype", "<html", "<script"])) {
    return null;
  }

  // Genuine MPEG-TS transport stream (sync byte 0x47 at byte 0 and byte 188).
  // Many anime HLS CDNs disguise .ts chunks behind decoy Content-Type headers
  // (e.g. text/html, application/javascript, image/jpeg), so verify TS magic bytes
  // and always emit strict Content-Type: video/mp2t instead of reflecting headers.
  const isMpegTs =
    buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47);
  if (isMpegTs) {
    return "video/mp2t";
  }

  // Genuine ISOBMFF / fMP4 / AAC / ADTS media segments
  const boxTag = buf.length >= 12 ? buf.subarray(4, 8).toString("ascii") : "";
  const isIsobmff = ["ftyp", "moof", "styp", "sidx", "mdat"].includes(boxTag);
  if (isIsobmff) {
    const declared = normalizeDeclaredMime(rawDeclaredMime);
    return declared === "audio/mp4" ? "audio/mp4" : "video/mp4";
  }

  const declared = normalizeDeclaredMime(rawDeclaredMime);
  if (ACTIVE_DOC_MIMES.has(declared)) {
    return null;
  }

  // AES-128 / decryption key payloads referenced by #EXT-X-KEY URIs (16-64 raw bytes)
  if (buf.length <= 64 && ALLOWED_SEGMENT_MIMES.has(declared || "application/octet-stream")) {
    return "application/octet-stream";
  }

  if (ALLOWED_SEGMENT_MIMES.has(declared)) {
    return declared;
  }
  return null;
}

export function rewriteThumbsVtt(text, baseVttUrl, sid) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t || t === "WEBVTT" || t.startsWith("NOTE") || t.includes("-->") || /^\d+$/.test(t)) {
        return line;
      }
      const [imgPart, hashPart] = t.split("#");
      if (!/\.(webp|jpe?g|png|gif|avif)(\?|$)/i.test(imgPart)) {
        return "";
      }
      let abs;
      try {
        abs = new URL(imgPart, baseVttUrl).toString();
      } catch {
        return "";
      }
      const proxied = vault.sealImage(sid, abs);
      if (!SAFE_IMG_PATH_RE.test(proxied)) return "";
      const validXywh = hashPart && /^xywh=\d+,\d+,\d+,\d+$/.test(hashPart)
        ? `#${hashPart}`
        : "";
      return `${proxied}${validXywh}`;
    })
    .join("\n");
}

const imgCache = new Map();
const MAX_IMG_CACHE = 60;
const imgRefererHosts = new Set(); // Poster hosts that require DEFAULT_IMAGE_REFERER
const imgRateBuckets = new Map(); // ip -> { count, resetAt }

function allowImageRequest(ip) {
  const now = Date.now();
  const key = String(ip || "unknown");
  let b = imgRateBuckets.get(key);
  if (!b || b.resetAt <= now) {
    if (imgRateBuckets.size >= 5000) {
      const oldest = imgRateBuckets.keys().next().value;
      if (oldest) imgRateBuckets.delete(oldest);
    }
    b = { count: 0, resetAt: now + 60_000 };
    imgRateBuckets.set(key, b);
  }
  b.count += 1;
  return b.count <= 120;
}

// Concurrent download caps (FIND-05)
const activeSessionDownloads = new Map();
let activeGlobalDownloads = 0;
const MAX_GLOBAL_DOWNLOADS = 4;

function applyPreferredAudioDefault(line, preferAudioLang) {
  if (!preferAudioLang || !/^#EXT-X-MEDIA:/i.test(line) || !/TYPE=AUDIO/i.test(line)) {
    return line;
  }
  const want = String(preferAudioLang).trim().toLowerCase();
  const langMatch = line.match(/LANGUAGE="([^"]+)"/i)?.[1]?.toLowerCase() || "";
  const nameMatch = line.match(/NAME="([^"]+)"/i)?.[1]?.toLowerCase() || "";
  const isTarget =
    langMatch === want ||
    (want === "hin" && (nameMatch.includes("hindi") || langMatch === "hi"));

  let updated = line;
  if (/DEFAULT=(?:YES|NO)/i.test(updated)) {
    updated = updated.replace(/DEFAULT=(?:YES|NO)/i, `DEFAULT=${isTarget ? "YES" : "NO"}`);
  } else {
    updated = `${updated},DEFAULT=${isTarget ? "YES" : "NO"}`;
  }
  if (isTarget) {
    if (/AUTOSELECT=(?:YES|NO)/i.test(updated)) {
      updated = updated.replace(/AUTOSELECT=(?:YES|NO)/i, "AUTOSELECT=YES");
    } else {
      updated = `${updated},AUTOSELECT=YES`;
    }
  }
  return updated;
}

export function rewritePlaylistOpaque(
  text,
  basePlaylistUrl,
  referer,
  sid,
  bindOpts = {},
  { preferAudioLang = null } = {}
) {
  const lines = String(text || "").split(/\r?\n/);
  let expectVariantPlaylist = false;

  return lines
    .map((rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return rawLine;

      if (trimmed.startsWith("#")) {
        expectVariantPlaylist = /^#EXT-X-STREAM-INF:/i.test(trimmed);
        const isSubPlaylistMediaTag =
          /^#EXT-X-MEDIA:/i.test(trimmed) &&
          /TYPE=(?:AUDIO|SUBTITLES|CLOSED-CAPTIONS)/i.test(trimmed);
        const adjusted = applyPreferredAudioDefault(rawLine, preferAudioLang);

        return adjusted.replace(/URI="([^"]+)"/g, (_, rawUri) => {
          const abs = new URL(rawUri, basePlaylistUrl).toString();
          if (isSubPlaylistMediaTag || /\.m3u8(\?|$)/i.test(abs)) {
            const id = vault.seal(sid, "m3u8", { url: abs, ref: referer }, MANIFEST_TOKEN_TTL_MS, bindOpts);
            return `URI="/m/${id}.m3u8"`;
          }
          const id = vault.seal(sid, "seg", { url: abs, ref: referer }, SEGMENT_TOKEN_TTL_MS, bindOpts);
          return `URI="/sg/${id}"`;
        });
      }

      const wasVariant = expectVariantPlaylist;
      expectVariantPlaylist = false;
      const abs = new URL(trimmed, basePlaylistUrl).toString();
      if (wasVariant || /\.m3u8(\?|$)/i.test(abs)) {
        const id = vault.seal(sid, "m3u8", { url: abs, ref: referer }, MANIFEST_TOKEN_TTL_MS, bindOpts);
        return `/m/${id}.m3u8`;
      }
      const id = vault.seal(sid, "seg", { url: abs, ref: referer }, SEGMENT_TOKEN_TTL_MS, bindOpts);
      return `/sg/${id}`;
    })
    .join("\n");
}

async function fetchCdnResponse(targetUrl, referer, timeoutMs = 20000) {
  const signedTarget = signCdnUrl(targetUrl, 90);
  const reqOpts = {
    headers: {
      "User-Agent": DEFAULT_USER_AGENT,
      Referer: referer,
      Origin: new URL(referer).origin,
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  const first = await safeFetch(signedTarget, reqOpts, { maxRedirectHops: 0 });
  if (first.res.status === 403 || first.res.status === 503) {
    await first.res.body?.cancel().catch(() => {});
    const retry = await safeFetch(
      signedTarget,
      { ...reqOpts, signal: AbortSignal.timeout(timeoutMs) },
      { maxRedirectHops: 0, preferHttp2: true }
    );
    if ((retry.res.status === 403 || retry.res.status === 503) && getHindiRelayConfig()) {
      const targetHost = new URL(signedTarget).hostname.toLowerCase();
      const refHost = new URL(referer).hostname.toLowerCase();
      if (ALLOWED_HINDI_PLAYER_HOSTS.has(targetHost) || ALLOWED_HINDI_PLAYER_HOSTS.has(refHost)) {
        await retry.res.body?.cancel().catch(() => {});
        try {
          return await fetchViaHindiRelay(
            signedTarget,
            { ...reqOpts, signal: AbortSignal.timeout(timeoutMs) },
            { maxRedirectHops: 0 }
          );
        } catch {
          return new Response("", { status: 502 });
        }
      }
    }
    return retry.res;
  }
  return first.res;
}

export function parseMediaPathToken(rawPath) {
  const s = String(rawPath || "").split("?")[0].trim();
  let m;
  if ((m = s.match(/^\/m\/([A-Za-z0-9_-]+)\.m3u8$/))) return { kind: "m3u8", id: m[1] };
  if ((m = s.match(/^\/sg\/([A-Za-z0-9_-]+)$/))) return { kind: "seg", id: m[1] };
  if ((m = s.match(/^\/v\/([A-Za-z0-9_-]+)\.vtt$/))) return { kind: "vtt", id: m[1] };
  if ((m = s.match(/^\/d\/([A-Za-z0-9_-]+)$/))) return { kind: "dl", id: m[1] };
  return null;
}

export function registerVaultMediaRoutes(app) {
  const manifestAuth = requireMediaAuth("media:play", { checkRedisControl: true });
  const playAuth = requireMediaAuth("media:play");
  const dlAuth = requireMediaAuth("media:download", { checkRedisControl: true });

  app.get("/m/:id.m3u8", manifestAuth, async (req, res) => {
    try {
      const meta = vault.openWithMeta(req.params.id, req.session.id, ["m3u8"]);
      const entry = meta?.data;
      if (!entry) {
        const isExpiredSameSession = Boolean(
          vault.openWithMeta(req.params.id, req.session.id, ["m3u8"], { allowExpired: true })
        );
        if (!isExpiredSameSession) {
          recordSecurityEvent("media_token_rejected", { ip: req.clientIp, sid: req.session.id, kind: "m3u8" });
          await recordAbuseFailure(req.clientIp, "bad_m3u8_token", req.session.id);
        }
        return res.status(403).send("Unavailable");
      }
      await assertSafeHttpsTarget(entry.url);

      let basePlaylistUrl = entry.url;
      let text = "";
      if (entry.provider === "ravok" && entry.ravokHash) {
        const cached = getCachedRavokMaster(entry.ravokHash);
        if (cached?.masterPlaylistText) {
          basePlaylistUrl = cached.masterUrl || entry.url;
          text = cached.masterPlaylistText;
        } else {
          const fresh = await fetchRavokMasterPlaylist(entry.ravokHash, 15000);
          basePlaylistUrl = fresh.masterUrl;
          text = fresh.masterPlaylistText;
        }
        if (basePlaylistUrl !== entry.url) {
          await assertSafeHttpsTarget(basePlaylistUrl);
        }
      } else {
        const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 15000);
        if (!upstreamRes.ok) {
          await upstreamRes.body?.cancel().catch(() => {});
          return res.status(502).send("Stream error");
        }
        text = (await readBodyLimited(upstreamRes, MAX_PLAYLIST_BYTES)).toString("utf8");
      }

      const rewritten = rewritePlaylistOpaque(
        text,
        basePlaylistUrl,
        entry.ref,
        req.session.id,
        {
          ep: meta.ep,
          gid: meta.gid,
        },
        { preferAudioLang: entry.preferAudioLang || null }
      );
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.send(rewritten);
    } catch {
      return res.status(502).send("Stream error");
    }
  });

  app.get("/sg/:id", playAuth, async (req, res) => {
    try {
      const meta = vault.openWithMeta(req.params.id, req.session.id, ["seg"]);
      const entry = meta?.data;
      if (!entry) {
        const isExpiredSameSession = Boolean(
          vault.openWithMeta(req.params.id, req.session.id, ["seg"], { allowExpired: true })
        );
        if (!isExpiredSameSession) {
          recordSecurityEvent("media_token_rejected", { ip: req.clientIp, sid: req.session.id, kind: "seg" });
          await recordAbuseFailure(req.clientIp, "bad_seg_token", req.session.id);
        }
        return res.status(403).send("Unavailable");
      }
      await assertSafeHttpsTarget(entry.url);

      const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 20000);
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(502).send("Segment error");
      }

      const buf = await readBodyLimited(upstreamRes, MAX_SEGMENT_BYTES);
      const outMime = validateSegmentPayload(buf, upstreamRes.headers.get("content-type"));
      if (!outMime) {
        return res.status(403).send("Invalid segment type");
      }
      trackMediaBandwidthLocally(req.clientIp, buf.length);
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      res.setHeader("Content-Type", outMime);
      res.setHeader("Cache-Control", "private, max-age=180");
      return res.send(buf);
    } catch {
      return res.status(502).send("Segment error");
    }
  });

  app.get("/v/:id.vtt", playAuth, async (req, res) => {
    try {
      const meta = vault.openWithMeta(req.params.id, req.session.id, ["vtt"]);
      const entry = meta?.data;
      if (!entry) {
        await recordAbuseFailure(req.clientIp, "bad_vtt_token", req.session.id);
        return res.status(403).send("Unavailable");
      }
      await assertSafeHttpsTarget(entry.url);

      const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 15000);
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(502).send("Subtitle error");
      }

      const vttMime = normalizeDeclaredMime(upstreamRes.headers.get("content-type"));
      if (ACTIVE_DOC_MIMES.has(vttMime)) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(403).send("Invalid subtitle type");
      }

      const buf = await readBodyLimited(upstreamRes, MAX_VTT_BYTES);
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      res.setHeader("Cache-Control", "private, max-age=600");

      if (entry.isThumbs) {
        const text = buf.toString("utf8");
        const rewritten = rewriteThumbsVtt(text, entry.url, req.session.id);
        return res.send(rewritten);
      }

      return res.send(buf);
    } catch {
      return res.status(502).send("Subtitle error");
    }
  });

  app.get("/img/:id", playAuth, async (req, res) => {
    try {
      if (!allowImageRequest(req.clientIp)) {
        res.setHeader("Retry-After", "60");
        return res.status(429).end();
      }
      const entry = vault.open(req.params.id, req.session.id, "img");
      if (!entry) return res.status(404).end();
      await assertSafeHttpsTarget(entry.url);

      const cached = imgCache.get(entry.url);
      if (cached && cached.exp > Date.now()) {
        trackMediaBandwidthLocally(req.clientIp, cached.buf.length);
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
        res.setHeader("Content-Type", cached.contentType);
        res.setHeader("Cache-Control", "private, max-age=3600");
        return res.send(cached.buf);
      }

      let upstreamRes;
      let imgHost = "";
      try {
        imgHost = new URL(entry.url).hostname.toLowerCase();
      } catch {}

      if (DEFAULT_IMAGE_REFERER && imgRefererHosts.has(imgHost)) {
        upstreamRes = await fetchCdnResponse(entry.url, DEFAULT_IMAGE_REFERER, 12000);
      } else {
        const direct = await safeFetch(
          entry.url,
          {
            headers: { "User-Agent": DEFAULT_USER_AGENT },
            signal: AbortSignal.timeout(12000),
          },
          { maxRedirectHops: 1 }
        );
        upstreamRes = direct.res;
        if (!upstreamRes.ok && DEFAULT_IMAGE_REFERER && (upstreamRes.status === 401 || upstreamRes.status === 403)) {
          await upstreamRes.body?.cancel().catch(() => {});
          if (imgRefererHosts.size >= 100) {
            const first = imgRefererHosts.values().next().value;
            if (first) imgRefererHosts.delete(first);
          }
          if (imgHost) imgRefererHosts.add(imgHost);
          upstreamRes = await fetchCdnResponse(entry.url, DEFAULT_IMAGE_REFERER, 12000);
        }
      }

      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(404).end();
      }

      const declaredMime = normalizeDeclaredMime(upstreamRes.headers.get("content-type"));
      if (
        declaredMime &&
        !ALLOWED_RASTER_IMAGE_MIMES.has(declaredMime) &&
        declaredMime !== "application/octet-stream"
      ) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(403).end();
      }

      const buf = await readBodyLimited(upstreamRes, MAX_IMG_BYTES);
      const verifiedMime = validateImagePayload(buf, declaredMime, { allowRasterMismatch: true });
      if (!verifiedMime) {
        return res.status(403).end();
      }

      if (buf.length < 2 * 1024 * 1024) {
        if (imgCache.size >= MAX_IMG_CACHE) {
          const oldest = imgCache.keys().next().value;
          if (oldest) imgCache.delete(oldest);
        }
        imgCache.set(entry.url, {
          buf,
          contentType: verifiedMime,
          exp: Date.now() + 60 * 60 * 1000,
        });
      }

      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      res.setHeader("Content-Type", verifiedMime);
      res.setHeader("Cache-Control", "private, max-age=3600");
      trackMediaBandwidthLocally(req.clientIp, buf.length);
      return res.send(buf);
    } catch {
      return res.status(404).end();
    }
  });

  app.get("/d/:id", dlAuth, async (req, res) => {
    const sid = req.session.id;
    const bwState = await flushBandwidthToRedis(req.clientIp);
    if (bwState.exceeded) {
      res.setHeader("Retry-After", "3600");
      return res.status(429).send("Daily bandwidth quota reached");
    }

    const sessionActive = activeSessionDownloads.get(sid) || 0;
    if (sessionActive >= 1 || activeGlobalDownloads >= MAX_GLOBAL_DOWNLOADS) {
      res.setHeader("Retry-After", "15");
      return res.status(429).send("Concurrent download limit reached");
    }

    const dlLockId = crypto.randomUUID();
    const gotDistLock = await acquireDistributedDownloadLock(req.clientIp, dlLockId);
    if (!gotDistLock) {
      res.setHeader("Retry-After", "15");
      return res.status(429).send("Concurrent download limit reached");
    }

    activeSessionDownloads.set(sid, sessionActive + 1);
    activeGlobalDownloads += 1;

    try {
      const entry = vault.open(req.params.id, sid, "dl");
      if (!entry) {
        await recordAbuseFailure(req.clientIp, "bad_dl_token", sid);
        return res.status(403).send("Download unavailable");
      }
      await assertSafeHttpsTarget(entry.masterUrl);

      const masterRes = await fetchCdnResponse(entry.masterUrl, entry.ref, 15000);
      if (!masterRes.ok) {
        await masterRes.body?.cancel().catch(() => {});
        return res.status(502).send("Download unavailable");
      }
      const masterText = (await readBodyLimited(masterRes, MAX_PLAYLIST_BYTES)).toString("utf8");

      const lines = masterText.split(/\r?\n/);
      let bestBandwidth = -1;
      let chosenVariant = null;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (l.startsWith("#EXT-X-STREAM-INF:")) {
          const bw = Number(l.match(/BANDWIDTH=(\d+)/)?.[1] || 0);
          const nextLine = (lines[i + 1] || "").trim();
          if (nextLine && !nextLine.startsWith("#") && bw >= bestBandwidth) {
            bestBandwidth = bw;
            chosenVariant = new URL(nextLine, entry.masterUrl).toString();
          }
        }
      }

      const variantUrl = chosenVariant || entry.masterUrl;
      await assertSafeHttpsTarget(variantUrl);
      const varRes = await fetchCdnResponse(variantUrl, entry.ref, 15000);
      if (!varRes.ok) {
        await varRes.body?.cancel().catch(() => {});
        return res.status(502).send("Download unavailable");
      }
      const varText = (await readBodyLimited(varRes, MAX_PLAYLIST_BYTES)).toString("utf8");

      const segUrls = varText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .slice(0, MAX_DOWNLOAD_SEGMENTS)
        .map((l) => new URL(l, variantUrl).toString());

      if (!segUrls.length) return res.status(502).send("No segments available");

      const safeName = String(entry.filename || "AniSora-Episode")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .slice(0, 80);

      res.setHeader("Content-Type", "video/mp2t");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeName}.ts"`
      );
      res.setHeader("Cache-Control", "no-store");

      let aborted = false;
      req.on("close", () => {
        aborted = true;
      });

      for (const segUrl of segUrls) {
        if (aborted) break;
        const segRes = await fetchCdnResponse(segUrl, entry.ref, 20000);
        if (!segRes.ok) {
          await segRes.body?.cancel().catch(() => {});
          continue;
        }
        const chunk = await readBodyLimited(segRes, MAX_SEGMENT_BYTES);
        trackMediaBandwidthLocally(req.clientIp, chunk.length);
        if (!res.write(chunk)) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
      await flushBandwidthToRedis(req.clientIp).catch(() => {});
      res.end();
    } catch {
      if (!res.headersSent) {
        res.status(502).send("Download failed");
      } else {
        res.end();
      }
    } finally {
      activeGlobalDownloads = Math.max(0, activeGlobalDownloads - 1);
      const cur = (activeSessionDownloads.get(sid) || 1) - 1;
      if (cur <= 0) activeSessionDownloads.delete(sid);
      else activeSessionDownloads.set(sid, cur);
      await releaseDistributedDownloadLock(req.clientIp).catch(() => {});
    }
  });

  app.all(
    ["/m/:id.m3u8", "/sg/:id", "/v/:id.vtt", "/img/:id", "/d/:id"],
    playAuth,
    (_req, res) => {
      res.setHeader("Allow", "GET, HEAD");
      return res.status(405).send("Method not allowed");
    }
  );
}
