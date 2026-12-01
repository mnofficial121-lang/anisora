import { ALLOWED_EMBED_HOSTS, DEFAULT_USER_AGENT } from "./config.js";
import { signCdnUrl } from "./crypto.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import { requireMediaAuth, vault } from "./security.js";

const DEFAULT_IMAGE_REFERER = [...ALLOWED_EMBED_HOSTS][0]
  ? `https://${[...ALLOWED_EMBED_HOSTS][0]}/`
  : "";

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_VTT_BYTES = 2 * 1024 * 1024;
const MAX_IMG_BYTES = 4 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 25 * 1024 * 1024;

const imgCache = new Map();
const MAX_IMG_CACHE = 250;

// Concurrent download caps (FIND-05)
const activeSessionDownloads = new Map();
let activeGlobalDownloads = 0;
const MAX_GLOBAL_DOWNLOADS = 4;

function rewritePlaylistOpaque(text, basePlaylistUrl, referer, sid) {
  const lines = text.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, rawUri) => {
          const abs = new URL(rawUri, basePlaylistUrl).toString();
          if (/\.m3u8(\?|$)/i.test(abs)) {
            const id = vault.seal(sid, "m3u8", { url: abs, ref: referer });
            return `URI="/m/${id}.m3u8"`;
          }
          const id = vault.seal(sid, "seg", { url: abs, ref: referer });
          return `URI="/sg/${id}"`;
        });
      }

      const abs = new URL(trimmed, basePlaylistUrl).toString();
      if (/\.m3u8(\?|$)/i.test(abs)) {
        const id = vault.seal(sid, "m3u8", { url: abs, ref: referer });
        return `/m/${id}.m3u8`;
      }
      const id = vault.seal(sid, "seg", { url: abs, ref: referer });
      return `/sg/${id}`;
    })
    .join("\n");
}

async function fetchCdnResponse(targetUrl, referer, timeoutMs = 20000) {
  const signedTarget = signCdnUrl(targetUrl, 90);
  const { res } = await safeFetch(
    signedTarget,
    {
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Referer: referer,
        Origin: new URL(referer).origin,
      },
      signal: AbortSignal.timeout(timeoutMs),
    },
    { maxRedirectHops: 0 }
  );
  return res;
}

export function registerVaultMediaRoutes(app) {
  app.get("/m/:id.m3u8", requireMediaAuth, async (req, res) => {
    try {
      const entry = vault.open(req.params.id, req.session.id, "m3u8");
      if (!entry) return res.status(403).send("Unavailable");
      await assertSafeHttpsTarget(entry.url);

      const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 15000);
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(502).send("Stream error");
      }

      const text = (await readBodyLimited(upstreamRes, MAX_PLAYLIST_BYTES)).toString("utf8");
      const rewritten = rewritePlaylistOpaque(text, entry.url, entry.ref, req.session.id);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.send(rewritten);
    } catch {
      return res.status(502).send("Stream error");
    }
  });

  app.get("/sg/:id", requireMediaAuth, async (req, res) => {
    try {
      const entry = vault.open(req.params.id, req.session.id, "seg");
      if (!entry) return res.status(403).send("Unavailable");
      await assertSafeHttpsTarget(entry.url);

      const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 20000);
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(502).send("Segment error");
      }

      const buf = await readBodyLimited(upstreamRes, MAX_SEGMENT_BYTES);
      const isMpegTs = buf.length > 0 && buf[0] === 0x47;
      res.setHeader(
        "Content-Type",
        isMpegTs
          ? "video/mp2t"
          : upstreamRes.headers.get("content-type") || "application/octet-stream"
      );
      res.setHeader("Cache-Control", "private, max-age=300");
      return res.send(buf);
    } catch {
      return res.status(502).send("Segment error");
    }
  });

  app.get("/v/:id.vtt", requireMediaAuth, async (req, res) => {
    try {
      const entry = vault.open(req.params.id, req.session.id, "vtt");
      if (!entry) return res.status(403).send("Unavailable");
      await assertSafeHttpsTarget(entry.url);

      const upstreamRes = await fetchCdnResponse(entry.url, entry.ref, 15000);
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(502).send("Subtitle error");
      }

      const buf = await readBodyLimited(upstreamRes, MAX_VTT_BYTES);
      if (entry.isThumbs) {
        const text = buf.toString("utf8");
        const rewritten = text
          .split(/\r?\n/)
          .map((line) => {
            const t = line.trim();
            if (!t || t === "WEBVTT" || t.startsWith("NOTE") || t.includes("-->")) {
              return line;
            }
            const [imgPart, hashPart] = t.split("#");
            if (!/\.(webp|jpe?g|png)(\?|$)/i.test(imgPart)) return line;
            const abs = new URL(imgPart, entry.url).toString();
            const proxied = vault.sealImage(req.session.id, abs);
            const validXywh = hashPart && /^xywh=\d+,\d+,\d+,\d+$/.test(hashPart)
              ? `#${hashPart}`
              : "";
            return `${proxied}${validXywh}`;
          })
          .join("\n");
        res.setHeader("Content-Type", "text/vtt; charset=utf-8");
        res.setHeader("Cache-Control", "private, max-age=600");
        return res.send(rewritten);
      }

      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      res.setHeader("Cache-Control", "private, max-age=600");
      return res.send(buf);
    } catch {
      return res.status(502).send("Subtitle error");
    }
  });

  app.get("/img/:id", requireMediaAuth, async (req, res) => {
    try {
      const entry = vault.open(req.params.id, req.session.id, "img");
      if (!entry) return res.status(404).end();
      await assertSafeHttpsTarget(entry.url);

      const cached = imgCache.get(entry.url);
      if (cached && cached.exp > Date.now()) {
        res.setHeader("Content-Type", cached.contentType);
        res.setHeader("Cache-Control", "private, max-age=3600");
        return res.send(cached.buf);
      }

      let upstreamRes;
      try {
        if (!DEFAULT_IMAGE_REFERER) throw new Error("Direct fetch");
        upstreamRes = await fetchCdnResponse(entry.url, DEFAULT_IMAGE_REFERER, 12000);
        if (!upstreamRes.ok) {
          await upstreamRes.body?.cancel().catch(() => {});
          throw new Error("Retry direct");
        }
      } catch {
        const direct = await safeFetch(
          entry.url,
          {
            headers: { "User-Agent": DEFAULT_USER_AGENT },
            signal: AbortSignal.timeout(12000),
          },
          { maxRedirectHops: 1 }
        );
        upstreamRes = direct.res;
      }

      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(404).end();
      }

      const contentType = upstreamRes.headers.get("content-type") || "image/jpeg";
      if (!contentType.startsWith("image/")) {
        await upstreamRes.body?.cancel().catch(() => {});
        return res.status(403).end();
      }

      const buf = await readBodyLimited(upstreamRes, MAX_IMG_BYTES);
      if (buf.length < 2 * 1024 * 1024) {
        if (imgCache.size >= MAX_IMG_CACHE) {
          const oldest = imgCache.keys().next().value;
          if (oldest) imgCache.delete(oldest);
        }
        imgCache.set(entry.url, {
          buf,
          contentType,
          exp: Date.now() + 60 * 60 * 1000,
        });
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "private, max-age=3600");
      return res.send(buf);
    } catch {
      return res.status(404).end();
    }
  });

  app.get("/d/:id", requireMediaAuth, async (req, res) => {
    const sid = req.session.id;
    const sessionActive = activeSessionDownloads.get(sid) || 0;
    if (sessionActive >= 1 || activeGlobalDownloads >= MAX_GLOBAL_DOWNLOADS) {
      return res.status(429).send("Concurrent download limit reached");
    }

    activeSessionDownloads.set(sid, sessionActive + 1);
    activeGlobalDownloads += 1;

    try {
      const entry = vault.open(req.params.id, sid, "dl");
      if (!entry) return res.status(403).send("Download unavailable");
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
        if (!res.write(chunk)) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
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
    }
  });
}
