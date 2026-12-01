import crypto from "node:crypto";
import { b64url } from "./crypto.js";

const SESSION_COOKIE_NAME = "__as_sid";
const SERVER_COOKIE_SECRET = crypto.randomBytes(32);

const sessions = new Map();
const usedNonces = new Map();
const vaultEntries = new Map();
const sessionImageIndex = new Map(); // `${sid}\n${url}` -> opaqueId

const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const NONCE_TTL_MS = 65 * 1000;
const MAX_SESSIONS = 5000;
const MAX_VAULT_ENTRIES = 40000;
const MAX_BUCKETS = 10000;

function purgeSessionVault(sid) {
  for (const [id, entry] of vaultEntries) {
    if (entry.sid === sid) {
      vaultEntries.delete(id);
      if (entry.imgKey) sessionImageIndex.delete(entry.imgKey);
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of usedNonces) {
    if (exp <= now) usedNonces.delete(k);
  }
  for (const [id, entry] of vaultEntries) {
    if (entry.exp <= now) {
      vaultEntries.delete(id);
      if (entry.imgKey) sessionImageIndex.delete(entry.imgKey);
    }
  }
  for (const [sid, s] of sessions) {
    if (now - s.lastSeen > SESSION_TTL_MS) {
      sessions.delete(sid);
      purgeSessionVault(sid);
    }
  }
}, 60_000).unref();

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
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function signCookieValue(sid) {
  const sig = b64url(
    crypto.createHmac("sha256", SERVER_COOKIE_SECRET).update(sid).digest()
  );
  return `${sid}.${sig}`;
}

function verifyCookieValue(raw) {
  if (!raw || typeof raw !== "string") return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const sid = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = b64url(
    crypto.createHmac("sha256", SERVER_COOKIE_SECRET).update(sid).digest()
  );
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return sid;
}

function isSameOriginHeader(req) {
  const sfs = req.headers["sec-fetch-site"];
  if (sfs && sfs !== "same-origin") {
    return false;
  }
  const host = req.headers.host;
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
  if (process.env.HTTPS === "1" || req.secure) {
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

export function ensureSessionCookie(req, res) {
  const cookies = parseCookies(req);
  const sid = verifyCookieValue(cookies[SESSION_COOKIE_NAME]);
  const uaHash = hashUa(req);

  if (sid && sessions.has(sid)) {
    const existing = sessions.get(sid);
    if (existing.uaHash === uaHash) {
      existing.lastSeen = Date.now();
      return existing;
    }
  }

  if (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey) {
      sessions.delete(oldestKey);
      purgeSessionVault(oldestKey);
    }
  }

  const newSid = b64url(crypto.randomBytes(18));
  const session = {
    id: newSid,
    clientSecret: b64url(crypto.randomBytes(32)),
    uaHash,
    createdAt: Date.now(),
    lastSeen: Date.now(),
  };
  sessions.set(newSid, session);

  res.cookie(SESSION_COOKIE_NAME, signCookieValue(newSid), {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.HTTPS === "1" || Boolean(req.secure),
    path: "/",
    maxAge: SESSION_TTL_MS,
  });

  return session;
}

function getAuthenticatedSession(req) {
  const cookies = parseCookies(req);
  const sid = verifyCookieValue(cookies[SESSION_COOKIE_NAME]);
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session) return null;
  if (session.uaHash !== hashUa(req)) return null;
  if (Date.now() - session.lastSeen > SESSION_TTL_MS) {
    sessions.delete(sid);
    purgeSessionVault(sid);
    return null;
  }
  session.lastSeen = Date.now();
  return session;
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

export const vault = {
  seal(sid, kind, data, ttlMs = 30 * 60 * 1000) {
    if (vaultEntries.size >= MAX_VAULT_ENTRIES) {
      const oldest = vaultEntries.keys().next().value;
      if (oldest) {
        const prev = vaultEntries.get(oldest);
        if (prev?.imgKey) sessionImageIndex.delete(prev.imgKey);
        vaultEntries.delete(oldest);
      }
    }
    const id = b64url(crypto.randomBytes(18));
    vaultEntries.set(id, {
      sid,
      kind,
      data,
      exp: Date.now() + ttlMs,
    });
    return id;
  },

  sealImage(sid, rawUrl) {
    if (!rawUrl) return "";
    const imgKey = `${sid}\n${rawUrl}`;
    const existingId = sessionImageIndex.get(imgKey);
    if (existingId) {
      const entry = vaultEntries.get(existingId);
      if (entry && entry.exp > Date.now()) {
        return `/img/${existingId}`;
      }
      sessionImageIndex.delete(imgKey);
    }
    const id = b64url(crypto.randomBytes(16));
    if (vaultEntries.size >= MAX_VAULT_ENTRIES) {
      const oldest = vaultEntries.keys().next().value;
      if (oldest) {
        const prev = vaultEntries.get(oldest);
        if (prev?.imgKey) sessionImageIndex.delete(prev.imgKey);
        vaultEntries.delete(oldest);
      }
    }
    vaultEntries.set(id, {
      sid,
      kind: "img",
      data: { url: rawUrl },
      imgKey,
      exp: Date.now() + 2 * 60 * 60 * 1000,
    });
    sessionImageIndex.set(imgKey, id);
    return `/img/${id}`;
  },

  open(id, sid, expectedKind) {
    if (!id || !sid) return null;
    const entry = vaultEntries.get(String(id));
    if (!entry) return null;
    if (entry.exp <= Date.now()) {
      vaultEntries.delete(id);
      if (entry.imgKey) sessionImageIndex.delete(entry.imgKey);
      return null;
    }
    if (entry.sid !== sid) return null;
    if (expectedKind && entry.kind !== expectedKind) return null;
    return entry.data;
  },
};
