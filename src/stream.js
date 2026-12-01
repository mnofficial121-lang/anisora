import { ALLOWED_EMBED_HOSTS, DEFAULT_USER_AGENT } from "./config.js";
import { decryptMegaplayEnc } from "./crypto.js";
import { assertSafeHttpsTarget, readBodyLimited, safeFetch } from "./net.js";
import { vault } from "./security.js";
import { upstream } from "./upstream.js";

const MAX_EMBED_BYTES = 1 * 1024 * 1024;
const MAX_SOURCES_BYTES = 1 * 1024 * 1024;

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

export async function resolveSealedStream({ linkId, watchSlug, sid, titleLabel }) {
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
  const embedOrigin = parsedEmbed.origin;

  const { res: embedPageRes } = await safeFetch(
    embedUrl,
    {
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Referer: `${upstream.baseUrl}/`,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(15000),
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
      signal: AbortSignal.timeout(15000),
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

  const embedRef = `${embedOrigin}/`;
  const m3u8Id = vault.seal(sid, "m3u8", { url: rawMasterUrl, ref: embedRef });
  const dlId = vault.seal(
    sid,
    "dl",
    {
      masterUrl: rawMasterUrl,
      ref: embedRef,
      filename: titleLabel || "AniSora-Episode",
    },
    2 * 60 * 60 * 1000
  );

  const tracks = [];
  let thumbsUrl = null;
  for (const t of srcJson.tracks || []) {
    if (!t?.file) continue;
    try {
      await assertSafeHttpsTarget(t.file);
    } catch {
      continue;
    }
    if (t.kind === "thumbnails") {
      const vttId = vault.seal(sid, "vtt", {
        url: t.file,
        ref: embedRef,
        isThumbs: true,
      });
      thumbsUrl = `/v/${vttId}.vtt`;
    } else if (t.kind === "captions" || t.kind === "subtitles") {
      const vttId = vault.seal(sid, "vtt", {
        url: t.file,
        ref: embedRef,
        isThumbs: false,
      });
      tracks.push({
        label: t.label || "Subtitles",
        url: `/v/${vttId}.vtt`,
        isDefault: /english/i.test(t.label || ""),
      });
    }
  }

  const ajaxSkip = serverRes?.result?.skip_data || {};
  const intro = normalizeInterval(ajaxSkip.intro) || normalizeInterval(srcJson.intro);
  const outro = normalizeInterval(ajaxSkip.outro) || normalizeInterval(srcJson.outro);

  return {
    streamUrl: `/m/${m3u8Id}.m3u8`,
    downloadUrl: `/d/${dlId}`,
    tracks,
    thumbsUrl,
    skip: { intro, outro },
  };
}
