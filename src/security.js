import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  CDN_TOKEN_SECRET,
  IS_VERCEL,
  MEGAPLAY_AES_IV,
  MEGAPLAY_AES_KEY,
  SESSION_SECRET,
  VRF_KEY,
} from "./config.js";
import { b64url } from "./crypto.js";

const SESSION_COOKIE_NAME = "__as_sid";
const MASTER_KEY = SESSION_SECRET
  ? crypto.createHash("sha256").update(SESSION_SECRET).digest()
  : VRF_KEY
  ? crypto
      .createHmac("sha256", VRF_KEY)
      .update(`${MEGAPLAY_AES_KEY}:${MEGAPLAY_AES_IV}:${CDN_TOKEN_SECRET}:anisora-master`)
      .digest()
  : crypto.randomBytes(32);

const usedNonces = new Map();
const sessionImageIndex = new Map(); // Per-instance memo: `${sid}\n${url}` -> opaqueId

const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const SESSION_RENEW_WINDOW_MS = 30 * 60 * 1000;
const NONCE_TTL_MS = 65 * 1000;
const MAX_NONCES = 20000;
const MAX_IMG_INDEX = 10000;
const MAX_BUCKETS = 10000;

setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of usedNonces) {
    if (exp <= now) usedNonces.delete(k);
  }
}, 60_000).unref();

function fromB64url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, "base64");
}

function sealEnvelope(payload) {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const compressed = zlib.deflateRawSync(raw, { level: 6 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", MASTER_KEY, iv);
  const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return b64url(Buffer.concat([iv, tag, enc]));
}

function openEnvelope(token) {
  if (!token || typeof token !== "string" || token.length > 4096) return null;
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

function isSameOriginHeader(req) {
  const sfs = req.headers["sec-fetch-site"];
  if (sfs && sfs !== "same-origin") {
    return false;
  }
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();
  if (!host) return false;

  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }

  const referer = req.headers.referer;
  if (referer) {
    try {
      if (new URL(referer).host !== host) return false;
    } catch {
      return false;
    }
  }

  return sfs === "same-origin" || Boolean(origin) || Boolean(referer);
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
      "script-src 'self'",
      "worker-src 'self' blob:",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self'",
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

export function createRateLimiter({ windowMs, max }) {
  const buckets = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, b] of buckets) {
      if (b.resetAt <= now) buckets.delete(key);
    }
  }, Math.min(windowMs, 60_000)).unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${ip}`;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest) buckets.delete(oldest);
      }
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      return res.status(429).json({ error: "Too many requests" });
    }
    next();
  };
}

function getAuthenticatedSession(req) {
  const cookies = parseCookies(req);
  const p = openEnvelope(cookies[SESSION_COOKIE_NAME]);
  if (!p || typeof p.i !== "string" || typeof p.k !== "string") return null;
  if (p.u !== hashUa(req)) return null;
  if (!Number.isFinite(p.e) || p.e <= Date.now()) return null;
  return {
    id: p.i,
    clientSecret: p.k,
    uaHash: p.u,
    exp: p.e,
  };
}

export function ensureSessionCookie(req, res) {
  const existing = getAuthenticatedSession(req);
  if (existing && existing.exp - Date.now() > SESSION_RENEW_WINDOW_MS) {
    return existing;
  }

  const now = Date.now();
  const sid = b64url(crypto.randomBytes(18));
  const clientSecret = b64url(crypto.randomBytes(32));
  const uaHash = hashUa(req);
  const exp = now + SESSION_TTL_MS;

  const cookieVal = sealEnvelope({ i: sid, k: clientSecret, u: uaHash, e: exp });
  res.cookie(SESSION_COOKIE_NAME, cookieVal, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttpsRequest(req),
    path: "/",
    maxAge: SESSION_TTL_MS,
  });

  return { id: sid, clientSecret, uaHash, exp };
}

/**
 * Requires a valid pre-session cookie issued on GET / document delivery
 * plus same-origin headers before returning the ephemeral API signing secret.
 */
export function handleSessionInit(req, res) {
  if (!isSameOriginHeader(req)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const session = getAuthenticatedSession(req);
  if (!session) {
    return res.status(401).json({ error: "Session required" });
  }
  return res.json({
    token: session.clientSecret,
    ttl: SESSION_TTL_MS,
  });
}

export function requireApiAuth(req, res, next) {
  if (!isSameOriginHeader(req)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const session = getAuthenticatedSession(req);
  if (!session) {
    return res.status(401).json({ error: "Session expired" });
  }

  const tsStr = String(req.headers["x-api-ts"] || "");
  const nonce = String(req.headers["x-api-nonce"] || "");
  const sig = String(req.headers["x-api-sig"] || "");

  const ts = Number(tsStr);
  const now = Date.now();
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 30_000) {
    return res.status(403).json({ error: "Request expired" });
  }
  if (!/^[a-zA-Z0-9_-]{12,64}$/.test(nonce)) {
    return res.status(403).json({ error: "Invalid request proof" });
  }

  const nonceKey = `${session.id}:${nonce}`;
  if (usedNonces.has(nonceKey)) {
    return res.status(403).json({ error: "Replay rejected" });
  }

  const bodyText =
    req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
      ? req.rawBody || ""
      : "";
  const bodyHash = crypto.createHash("sha256").update(bodyText).digest("hex");
  const canonical = `${req.method.toUpperCase()}\n${req.originalUrl}\n${tsStr}\n${nonce}\n${bodyHash}`;
  const expectedSig = b64url(
    crypto.createHmac("sha256", session.clientSecret).update(canonical).digest()
  );

  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ error: "Invalid signature" });
  }

  if (usedNonces.size >= MAX_NONCES) {
    const oldest = usedNonces.keys().next().value;
    if (oldest) usedNonces.delete(oldest);
  }
  usedNonces.set(nonceKey, now + NONCE_TTL_MS);
  req.session = session;
  next();
}

export function requireMediaAuth(req, res, next) {
  if (!isSameOriginHeader(req)) {
    return res.status(403).send("Forbidden");
  }
  const session = getAuthenticatedSession(req);
  if (!session) {
    return res.status(403).send("Session invalid");
  }
  req.session = session;
  next();
}

/**
 * Stateless AES-256-GCM encrypted vault so media tokens, episodes,
 * servers, images, and segments work across cold-starts and Vercel instances.
 */
export const vault = {
  seal(sid, kind, data, ttlMs = 30 * 60 * 1000) {
    return sealEnvelope({
      s: sid,
      k: kind,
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
    const exp = Date.now() + 2 * 60 * 60 * 1000;
    const id = sealEnvelope({
      s: sid,
      k: "img",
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

  open(id, sid, expectedKind) {
    if (!id || !sid) return null;
    const entry = openEnvelope(String(id));
    if (!entry || typeof entry.s !== "string") return null;
    if (!Number.isFinite(entry.e) || entry.e <= Date.now()) return null;
    if (entry.s !== sid) return null;
    if (expectedKind && entry.k !== expectedKind) return null;
    return entry.d ?? null;
  },
};
