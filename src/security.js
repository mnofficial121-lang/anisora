import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  ALLOWED_APP_HOSTS,
  CANONICAL_APP_ORIGIN,
  IS_PRODUCTION,
  IS_VERCEL,
  SESSION_SECRET,
} from "./config.js";
import { b64url } from "./crypto.js";
import { recordSecurityEvent } from "./monitor.js";
import {
  checkMediaIsolateState,
  enforceDistributedApiGate,
  getEffectiveEmergencyControls,
  isIpSoftBlockedInInstance,
  recordAbuseFailure,
} from "./redis.js";
import { verifyTurnstileToken } from "./turnstile.js";

const SESSION_COOKIE_NAME = "__as_sid";
const MASTER_KEY =
  SESSION_SECRET && SESSION_SECRET.length >= 32
    ? crypto.createHash("sha256").update(SESSION_SECRET).digest()
    : null;

const sessionImageIndex = new Map(); // Per-instance memo: `${sid}\n${url}` -> { id, exp }

export const SESSION_TTL_MS = 15 * 60 * 1000;
export const SESSION_MAX_LIFETIME_MS = 90 * 60 * 1000;
export const API_TIMESTAMP_WINDOW_MS = 15 * 1000;

export const EP_TOKEN_TTL_MS = 30 * 60 * 1000;
export const SRV_TOKEN_TTL_MS = 20 * 60 * 1000;
export const PLAY_GRANT_TTL_MS = 45 * 60 * 1000;
export const MANIFEST_TOKEN_TTL_MS = 4 * 60 * 1000;
export const SEGMENT_TOKEN_TTL_MS = 3 * 60 * 1000;
export const VTT_TOKEN_TTL_MS = 10 * 60 * 1000;
export const DL_TOKEN_TTL_MS = 3 * 60 * 1000;
export const IMG_TOKEN_TTL_MS = 45 * 60 * 1000;

const MAX_IMG_INDEX = 10000;

function fromB64url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, "base64");
}

function sealEnvelope(payload) {
  if (!MASTER_KEY) {
    throw new Error("Session encryption unavailable");
  }
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const compressed = zlib.deflateRawSync(raw, { level: 6 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", MASTER_KEY, iv);
  const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return b64url(Buffer.concat([iv, tag, enc]));
}

function openEnvelope(token) {
  if (!MASTER_KEY || !token || typeof token !== "string" || token.length > 4096) return null;
  try {
    const raw = fromB64url(token);
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", MASTER_KEY, iv);
    decipher.setAuthTag(tag);
    const compressed = Buffer.concat([decipher.update(enc), decipher.final()]);
    const jsonBuf = zlib.inflateRawSync(compressed, { maxOutputLength: 16 * 1024 });
    return JSON.parse(jsonBuf.toString("utf8"));
  } catch {
    return null;
  }
}

export function timingSafeEqualStr(aStr, bStr) {
  const a = Buffer.from(String(aStr || ""), "utf8");
  const b = Buffer.from(String(bStr || ""), "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Extracts verified client IP using Vercel-overwritten headers when on Vercel,
 * avoiding blind trust of spoofable X-Forwarded-For values.
 */
export function getClientIp(req) {
  if (IS_VERCEL) {
    const vff = String(req.headers["x-vercel-forwarded-for"] || "").split(",")[0].trim();
    if (vff) return vff;
    const xri = String(req.headers["x-real-ip"] || "").trim();
    if (xri) return xri;
  }
  if (process.env.TRUST_PROXY === "1" && req.ip) {
    return String(req.ip);
  }
  return String(req.socket?.remoteAddress || req.ip || "127.0.0.1");
}

function hashUa(req) {
  const ua = String(req.headers["user-agent"] || "unknown");
  return crypto.createHash("sha256").update(ua).digest("hex").slice(0, 24);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  return (
    process.env.HTTPS === "1" ||
    Boolean(req.secure) ||
    String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https" ||
    IS_VERCEL
  );
}

export function getNormalizedAppHost(req) {
  const hostHeader = String(req.headers.host || "").split(",")[0].trim().toLowerCase();
  const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();

  // Reject conflicting Host vs X-Forwarded-Host header smuggling
  if (!IS_VERCEL && xfHost && hostHeader && xfHost !== hostHeader) {
    return { host: "", hostname: "", mismatch: true };
  }

  const effective = (IS_VERCEL ? xfHost || hostHeader : hostHeader).replace(/\.$/, "");
  const hostname = effective.includes(":") && !effective.startsWith("[")
    ? effective.split(":")[0]
    : effective;
  return { host: effective, hostname, mismatch: false };
}

export function enforceAppHostMiddleware(req, res, next) {
  const { host, hostname, mismatch } = getNormalizedAppHost(req);
  if (mismatch || !host) {
    recordSecurityEvent("disallowed_app_host", { ip: getClientIp(req), reason: "host_mismatch" });
    return res.status(403).type("text/plain").send("Forbidden host");
  }

  const isAllowed =
    (!IS_PRODUCTION && ALLOWED_APP_HOSTS.size === 0) ||
    ALLOWED_APP_HOSTS.has(host) ||
    ALLOWED_APP_HOSTS.has(hostname);

  if (!isAllowed) {
    recordSecurityEvent("disallowed_app_host", { ip: getClientIp(req), host: hostname });
    if (
      process.env.REDIRECT_TO_CANONICAL === "1" &&
      CANONICAL_APP_ORIGIN &&
      req.method === "GET" &&
      !req.path.startsWith("/api/") &&
      !/^\/(m|sg|v|img|d)\//.test(req.path)
    ) {
      try {
        const dest = new URL(req.originalUrl || "/", CANONICAL_APP_ORIGIN).toString();
        return res.redirect(308, dest);
      } catch {}
    }
    return res.status(403).type("text/plain").send("Forbidden host");
  }
  next();
}

export function securityHeadersMiddleware(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
  );
  if (isHttpsRequest(req)) {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com",
      "worker-src 'self' blob:",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self' https://challenges.cloudflare.com",
      "font-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ")
  );
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  }
  next();
}

function getAuthenticatedSession(req) {
  const cookies = parseCookies(req);
  const p = openEnvelope(cookies[SESSION_COOKIE_NAME]);
  if (
    !p ||
    typeof p.i !== "string" ||
    typeof p.c !== "string" ||
    !Array.isArray(p.s) ||
    p.v !== 1
  ) {
    return null;
  }
  if (p.u !== hashUa(req)) return null;
  const now = Date.now();
  if (!Number.isFinite(p.e) || p.e <= now) return null;
  if (!Number.isFinite(p.m) || p.m <= now) return null;
  return {
    id: p.i,
    csrfToken: p.c,
    uaHash: p.u,
    scopes: p.s,
    exp: p.e,
    maxExp: p.m,
    verified: true,
  };
}

function issueSessionCookie(res, req, { sid, uaHash, maxExp, emergency }) {
  const now = Date.now();
  const effectiveTtl = emergency.challengeAll
    ? Math.min(SESSION_TTL_MS, 5 * 60 * 1000)
    : SESSION_TTL_MS;
  const exp = Math.min(maxExp, now + effectiveTtl);
  const csrfToken = b64url(crypto.randomBytes(24));
  const scopes = ["catalog:read", "playback:resolve", "media:play"];
  if (!emergency.disableDownloads) {
    scopes.push("media:download");
  }

  const cookieVal = sealEnvelope({
    i: sid,
    c: csrfToken,
    u: uaHash,
    s: scopes,
    e: exp,
    m: maxExp,
    v: 1,
  });

  res.cookie(SESSION_COOKIE_NAME, cookieVal, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttpsRequest(req),
    path: "/",
    maxAge: Math.max(1000, exp - now),
  });

  return {
    id: sid,
    csrfToken,
    scopes,
    exp,
    maxExp,
    ttlMs: Math.max(1000, exp - now),
  };
}

/**
 * Grants a short-lived, scoped anonymous session ONLY after distributed rate-limit
 * enforcement and mandatory server-side Cloudflare Turnstile verification.
 */
export async function handleSessionInit(req, res) {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ error: "Forbidden" });
  }

  const ip = getClientIp(req);
  const gate = await enforceDistributedApiGate({
    ip,
    tier: "session_init",
    max: 15,
    windowSec: 60,
  });

  if (gate.unavailable) {
    return res.status(503).json({ error: "Service temporarily unavailable" });
  }
  if (!gate.allowed) {
    if (gate.retryAfter) res.setHeader("Retry-After", String(gate.retryAfter));
    return res.status(429).json({ error: "Too many requests" });
  }

  const { hostname } = getNormalizedAppHost(req);
  const tsCheck = await verifyTurnstileToken({
    token: req.body?.turnstileToken,
    remoteIp: ip,
    requestHost: hostname,
    expectedAction: "session_init",
  });

  if (!tsCheck.ok) {
    await recordAbuseFailure(ip, "turnstile_failed");
    return res.status(tsCheck.status || 403).json({
      error: tsCheck.reason || "Verification required",
      requireTurnstile: true,
    });
  }

  const now = Date.now();
  const sid = b64url(crypto.randomBytes(18));
  const uaHash = hashUa(req);
  const maxExp = now + SESSION_MAX_LIFETIME_MS;
  const emergency = getEffectiveEmergencyControls();

  const issued = issueSessionCookie(res, req, { sid, uaHash, maxExp, emergency });
  return res.json({
    csrfToken: issued.csrfToken,
    expiresAt: issued.exp,
    maxExpiresAt: issued.maxExp,
    ttlMs: issued.ttlMs,
    scopes: issued.scopes,
    verified: true,
  });
}

/**
 * Silently extends a valid Turnstile-verified session in 15m increments up to its
 * 90m absolute ceiling without interrupting active playback.
 */
export async function handleSessionRenew(req, res) {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ error: "Forbidden" });
  }

  const ip = getClientIp(req);
  if (isIpSoftBlockedInInstance(ip)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests" });
  }
  const session = getAuthenticatedSession(req);
  if (!session) {
    const fail = await recordAbuseFailure(ip, "invalid_session_renew");
    if (fail.blocked) {
      if (fail.retryAfter) res.setHeader("Retry-After", String(fail.retryAfter));
      return res.status(429).json({ error: "Too many requests" });
    }
    return res.status(401).json({ error: "Verification required", requireTurnstile: true });
  }

  const emergency = getEffectiveEmergencyControls();
  if (emergency.challengeAll) {
    return res.status(401).json({ error: "Fresh verification required", requireTurnstile: true });
  }

  const csrfHdr = String(req.headers["x-session-csrf"] || "");
  if (!timingSafeEqualStr(csrfHdr, session.csrfToken)) {
    await recordAbuseFailure(ip, "bad_csrf_renew", session.id);
    return res.status(403).json({ error: "Forbidden" });
  }

  const tsStr = String(req.headers["x-req-ts"] || "");
  const nonce = String(req.headers["x-req-id"] || "");
  const ts = Number(tsStr);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > API_TIMESTAMP_WINDOW_MS) {
    return res.status(403).json({ error: "Request expired" });
  }
  if (!/^[a-zA-Z0-9_-]{12,64}$/.test(nonce)) {
    return res.status(403).json({ error: "Invalid request proof" });
  }

  const gate = await enforceDistributedApiGate({
    ip,
    sid: session.id,
    nonce,
    tier: "session_renew",
    max: 24,
    windowSec: 60,
  });

  if (gate.unavailable) {
    return res.status(503).json({ error: "Service temporarily unavailable" });
  }
  if (!gate.allowed) {
    if (gate.reason === "REPLAY") {
      await recordAbuseFailure(ip, "replay_renew", session.id);
      return res.status(403).json({ error: "Replay rejected" });
    }
    if (gate.retryAfter) res.setHeader("Retry-After", String(gate.retryAfter));
    return res.status(429).json({ error: "Too many requests" });
  }

  if (session.maxExp - Date.now() < 60_000) {
    return res.status(401).json({ error: "Session ceiling reached", requireTurnstile: true });
  }

  const issued = issueSessionCookie(res, req, {
    sid: session.id,
    uaHash: session.uaHash,
    maxExp: session.maxExp,
    emergency,
  });

  return res.json({
    csrfToken: issued.csrfToken,
    expiresAt: issued.exp,
    maxExpiresAt: issued.maxExp,
    ttlMs: issued.ttlMs,
    scopes: issued.scopes,
    verified: true,
  });
}

export function requireApiAuth(
  requiredScope = "catalog:read",
  { tier = "api", max = 120, windowSec = 60, trackTitleCrawl = false, trackBrowseCrawl = false } = {}
) {
  return async (req, res, next) => {
    if (req.headers["sec-fetch-site"] === "cross-site") {
      return res.status(403).json({ error: "Forbidden" });
    }

    const ip = getClientIp(req);
    const session = getAuthenticatedSession(req);
    if (!session) {
      await recordAbuseFailure(ip, "missing_or_expired_session");
      return res.status(401).json({ error: "Session expired", requireTurnstile: true });
    }

    if (requiredScope && !session.scopes.includes(requiredScope)) {
      return res.status(403).json({ error: "Insufficient scope" });
    }

    const csrfHdr = String(req.headers["x-session-csrf"] || "");
    if (!timingSafeEqualStr(csrfHdr, session.csrfToken)) {
      await recordAbuseFailure(ip, "invalid_csrf", session.id);
      return res.status(403).json({ error: "Invalid session proof" });
    }

    const tsStr = String(req.headers["x-req-ts"] || "");
    const nonce = String(req.headers["x-req-id"] || "");
    const ts = Number(tsStr);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > API_TIMESTAMP_WINDOW_MS) {
      await recordAbuseFailure(ip, "expired_ts", session.id);
      return res.status(403).json({ error: "Request expired" });
    }
    if (!/^[a-zA-Z0-9_-]{12,64}$/.test(nonce)) {
      await recordAbuseFailure(ip, "malformed_nonce", session.id);
      return res.status(403).json({ error: "Invalid request proof" });
    }

    const titleSlug = trackTitleCrawl && typeof req.params?.slug === "string"
      ? req.params.slug.slice(0, 120)
      : "";
    let browseKey = "";
    if (trackBrowseCrawl) {
      const p = String(req.baseUrl || req.path || "");
      const q = req.query || {};
      if (p.includes("/browse")) {
        browseKey = `b:${q.mode || "filter"}:${q.slug || ""}:${q.letter || ""}:${q.page || 1}:${String(q.keyword || "").slice(0, 24)}`;
      } else if (p.includes("/row")) {
        browseKey = `r:${req.params?.tab || "all"}:${q.page || 1}`;
      } else if (p.includes("/search")) {
        browseKey = `s:${String(q.q || "").trim().toLowerCase().slice(0, 32)}`;
      } else if (p.includes("/schedule")) {
        browseKey = `d:${q.day || "week"}:${q.tz || 0}`;
      } else {
        browseKey = p.slice(0, 64);
      }
    }

    const gate = await enforceDistributedApiGate({
      ip,
      sid: session.id,
      nonce,
      tier,
      max,
      windowSec,
      titleSlug,
      browseKey,
    });

    if (gate.unavailable) {
      return res.status(503).json({ error: "Service temporarily unavailable" });
    }
    if (!gate.allowed) {
      if (gate.reason === "REPLAY") {
        recordSecurityEvent("replay_detected", { ip, sid: session.id, path: req.path });
        await recordAbuseFailure(ip, "api_replay", session.id);
        return res.status(403).json({ error: "Replay rejected" });
      }
      if (gate.retryAfter) res.setHeader("Retry-After", String(gate.retryAfter));
      return res.status(429).json({ error: "Too many requests" });
    }

    req.session = session;
    req.clientIp = ip;
    next();
  };
}

export function requireMediaAuth(
  requiredScope = "media:play",
  { checkRedisControl = false } = {}
) {
  return async (req, res, next) => {
    if (req.headers["sec-fetch-site"] === "cross-site") {
      return res.status(403).send("Forbidden");
    }

    const ip = getClientIp(req);
    let emergency = getEffectiveEmergencyControls();
    let softBlocked = isIpSoftBlockedInInstance(ip);

    if (checkRedisControl) {
      const synced = await checkMediaIsolateState(ip);
      emergency = synced.emergency;
      softBlocked = softBlocked || synced.blocked;
    }

    if (emergency.blockMedia && !req.path.startsWith("/img/")) {
      return res.status(503).send("Media temporarily unavailable");
    }
    if (requiredScope === "media:download" && emergency.disableDownloads) {
      return res.status(503).send("Downloads temporarily disabled");
    }

    if (softBlocked) {
      res.setHeader("Retry-After", "60");
      return res.status(429).send("Too many requests");
    }

    const session = getAuthenticatedSession(req);
    if (!session) {
      const reqUrl = String(req.originalUrl || req.path || "");
      const isPassiveMedia =
        reqUrl.startsWith("/img/") ||
        reqUrl.startsWith("/sg/") ||
        reqUrl.startsWith("/m/") ||
        reqUrl.startsWith("/v/");
      if (!isPassiveMedia) {
        await recordAbuseFailure(ip, "media_unauth");
      }
      return res.status(403).send("Session invalid");
    }
    if (requiredScope && !session.scopes.includes(requiredScope)) {
      return res.status(403).send("Forbidden");
    }

    req.session = session;
    req.clientIp = ip;
    next();
  };
}

/**
 * Stateless AES-256-GCM encrypted media & playback vault bound strictly to
 * session ID, resource kind, optional episode key, playback grant ID, and expiry.
 */
export const vault = {
  seal(sid, kind, data, ttlMs = 30 * 60 * 1000, { ep = "", gid = "" } = {}) {
    return sealEnvelope({
      s: sid,
      k: kind,
      ep: ep || "",
      g: gid || "",
      d: data,
      e: Date.now() + ttlMs,
    });
  },

  sealImage(sid, rawUrl) {
    if (!rawUrl) return "";
    const imgKey = `${sid}\n${rawUrl}`;
    const existing = sessionImageIndex.get(imgKey);
    if (existing && existing.exp > Date.now()) {
      return `/img/${existing.id}`;
    }
    const exp = Date.now() + IMG_TOKEN_TTL_MS;
    const id = sealEnvelope({
      s: sid,
      k: "img",
      ep: "",
      g: "",
      d: { url: rawUrl },
      e: exp,
    });
    if (sessionImageIndex.size >= MAX_IMG_INDEX) {
      const oldest = sessionImageIndex.keys().next().value;
      if (oldest) sessionImageIndex.delete(oldest);
    }
    sessionImageIndex.set(imgKey, { id, exp });
    return `/img/${id}`;
  },

  open(id, sid, expectedKind, { expectedEp = "", expectedGid = "", allowExpired = false } = {}) {
    if (!id || !sid) return null;
    const entry = openEnvelope(String(id));
    if (!entry || typeof entry.s !== "string") return null;
    if (entry.s !== sid) return null;
    if (expectedKind && entry.k !== expectedKind) return null;
    if (expectedEp && entry.ep !== expectedEp) return null;
    if (expectedGid && entry.g !== expectedGid) return null;
    if (!allowExpired && (!Number.isFinite(entry.e) || entry.e <= Date.now())) return null;
    return entry.d ?? null;
  },

  openWithMeta(id, sid, allowedKinds = null, { allowExpired = false } = {}) {
    if (!id || !sid) return null;
    const entry = openEnvelope(String(id));
    if (!entry || typeof entry.s !== "string") return null;
    if (entry.s !== sid) return null;
    if (allowedKinds && !allowedKinds.includes(entry.k)) return null;
    if (!allowExpired && (!Number.isFinite(entry.e) || entry.e <= Date.now())) return null;
    return {
      kind: entry.k,
      ep: entry.ep || "",
      gid: entry.g || "",
      exp: entry.e,
      data: entry.d ?? null,
    };
  },
};
