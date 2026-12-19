export const config = {
  runtime: "edge",
  regions: ["bom1", "sin1", "iad1"],
};

const ALLOWED_HOSTS = new Set([
  "animesalt.cx",
  "www.animesalt.cx",
  "ravok.buzz",
  "www.ravok.buzz",
]);

const STRIP_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "x-real-ip",
  "x-relay-auth",
  "x-relay-hop",
]);

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function isIpLiteral(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, "");
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) ||
    clean.includes(":") ||
    /^(?:127|10|0)\./.test(clean)
  );
}

export function isAllowedEdgeRelayTarget(rawUrl, refHeader = "") {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isIpLiteral(host)
  ) {
    return null;
  }
  if (ALLOWED_HOSTS.has(host) || host.endsWith(".ravok.buzz")) return u;
  if (
    /^https:\/\/(?:www\.)?ravok\.buzz\//i.test(String(refHeader || "")) &&
    /^[a-z0-9.-]*as-cdn\d*\.[a-z]{2,}$/i.test(host)
  ) {
    return u;
  }
  return null;
}

async function verifyTokenConstantTime(provided, expected) {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [bufA, bufB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(provided))),
    crypto.subtle.digest("SHA-256", enc.encode(String(expected))),
  ]);
  const a = new Uint8Array(bufA);
  const b = new Uint8Array(bufB);
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function buildForwardHeaders(rawHeaders) {
  const fwdHeaders = new Headers();
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lk = String(k || "").toLowerCase();
    if (
      !lk ||
      STRIP_HEADERS.has(lk) ||
      lk.startsWith("cf-") ||
      lk.startsWith("x-forwarded-") ||
      lk.startsWith("x-vercel-")
    ) {
      continue;
    }
    fwdHeaders.set(k, String(v));
  }
  return fwdHeaders;
}

function edgeError(message, status, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
  });
}

export default async function handler(request) {
  try {
    if (request.method !== "POST") {
      return edgeError("Method Not Allowed", 405, { Allow: "POST" });
    }

    const expectedToken = String(process.env.HINDI_RELAY_TOKEN || "").trim();
    if (expectedToken.length < 16) {
      return edgeError("Relay unavailable", 503);
    }

    const authorized = await verifyTokenConstantTime(
      request.headers.get("x-relay-auth"),
      expectedToken
    );
    if (!authorized) {
      return edgeError("Unauthorized", 401);
    }

    const rawText = await request.text();
    if (rawText.length > 65536) {
      return edgeError("Payload Too Large", 413);
    }

    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return edgeError("Bad Request", 400);
    }

    const rawHeaders =
      payload?.headers && typeof payload.headers === "object"
        ? payload.headers
        : {};
    const refHdr = rawHeaders.Referer || rawHeaders.referer || "";
    const targetUrl = isAllowedEdgeRelayTarget(payload?.url, refHdr);
    if (!targetUrl) {
      return edgeError("Forbidden Target", 403);
    }

    const method = String(payload?.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      return edgeError("Method Not Allowed", 405, { Allow: "POST" });
    }

    const fwdHeaders = buildForwardHeaders(rawHeaders);
    const bodyStr =
      method === "POST" && typeof payload?.body === "string"
        ? payload.body
        : undefined;

    let upstream = await fetch(targetUrl.toString(), {
      method,
      headers: fwdHeaders,
      body: bodyStr,
      redirect: "manual",
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get("location");
      await upstream.body?.cancel().catch(() => {});
      const nextUrl = loc
        ? isAllowedEdgeRelayTarget(new URL(loc, targetUrl).toString(), refHdr)
        : null;
      if (!nextUrl) {
        return edgeError("Redirect Blocked", 502);
      }
      upstream = await fetch(nextUrl.toString(), {
        method,
        headers: fwdHeaders,
        body: bodyStr,
        redirect: "manual",
      });
    }

    if (
      payload?.followRavokMaster === true &&
      upstream.ok &&
      targetUrl.hostname.toLowerCase().endsWith("ravok.buzz") &&
      targetUrl.pathname.startsWith("/player/index.php")
    ) {
      const rawJson = await upstream.text();
      let parsed = null;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return new Response(rawJson, {
          status: upstream.status,
          headers: { ...SECURITY_HEADERS, "content-type": "application/json" },
        });
      }
      const masterUrl = parsed?.videoSource || parsed?.securedLink || "";
      const validMaster = isAllowedEdgeRelayTarget(masterUrl, targetUrl.toString());
      if (validMaster && parsed?.hls) {
        const mHdrs = new Headers();
        mHdrs.set("User-Agent", fwdHeaders.get("user-agent") || "Mozilla/5.0");
        mHdrs.set("Referer", "https://ravok.buzz/");
        mHdrs.set("Origin", "https://ravok.buzz");
        let mRes = await fetch(validMaster.toString(), {
          method: "GET",
          headers: mHdrs,
          redirect: "manual",
        });
        if (mRes.status >= 300 && mRes.status < 400) {
          const mLoc = mRes.headers.get("location");
          await mRes.body?.cancel().catch(() => {});
          const nextMaster = mLoc
            ? isAllowedEdgeRelayTarget(new URL(mLoc, validMaster).toString(), "https://ravok.buzz/")
            : null;
          if (nextMaster) {
            mRes = await fetch(nextMaster.toString(), {
              method: "GET",
              headers: mHdrs,
              redirect: "manual",
            });
          }
        }
        if (mRes.ok) {
          const mText = await mRes.text();
          if (mText.length <= 1048576 && mText.includes("#EXTM3U")) {
            parsed.masterUrl = validMaster.toString();
            parsed.masterPlaylistText = mText;
          }
        } else {
          await mRes.body?.cancel().catch(() => {});
        }
      }
      return Response.json(parsed, {
        status: upstream.status,
        headers: SECURITY_HEADERS,
      });
    }

    const outHeaders = new Headers(SECURITY_HEADERS);
    const ct = upstream.headers.get("content-type");
    if (ct) outHeaders.set("content-type", ct);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch {
    return edgeError("Relay upstream failed", 502);
  }
}
