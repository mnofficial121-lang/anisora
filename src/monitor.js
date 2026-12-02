import crypto from "node:crypto";
import {
  EMERGENCY_BLOCK_MEDIA,
  EMERGENCY_CHALLENGE_ALL,
  EMERGENCY_DISABLE_DOWNLOADS,
  SESSION_SECRET,
} from "./config.js";

const MAX_EVENTS = 120;
const recentEvents = [];

const LOG_SALT = SESSION_SECRET
  ? crypto.createHash("sha256").update(`monitor:${SESSION_SECRET}`).digest()
  : crypto.randomBytes(16);

export function anonymizeIp(ip) {
  return crypto
    .createHmac("sha256", LOG_SALT)
    .update(String(ip || "unknown"))
    .digest("hex")
    .slice(0, 14);
}

/**
 * Emits sanitized security telemetry without exposing raw IPs, cookies, tokens,
 * credentials, or upstream URLs.
 */
export function recordSecurityEvent(type, details = {}) {
  const safeDetails = {};
  for (const [k, v] of Object.entries(details || {})) {
    if (["token", "cookie", "secret", "password", "url", "authorization"].includes(k.toLowerCase())) {
      continue;
    }
    if (k === "ip") {
      safeDetails.ipHash = anonymizeIp(v);
      continue;
    }
    if (k === "sid" && typeof v === "string") {
      safeDetails.sidPrefix = v.slice(0, 8);
      continue;
    }
    if (typeof v === "string") {
      safeDetails[k] = v.replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]").slice(0, 120);
    } else if (typeof v === "number" || typeof v === "boolean") {
      safeDetails[k] = v;
    }
  }

  const entry = {
    ts: new Date().toISOString(),
    type: String(type || "security_event"),
    ...safeDetails,
  };

  if (recentEvents.length >= MAX_EVENTS) {
    recentEvents.shift();
  }
  recentEvents.push(entry);

  console.warn(`[sec-event] ${JSON.stringify(entry)}`);
  return entry;
}

export function getRecentSecurityEvents() {
  return [...recentEvents];
}

export function clearSecurityEventsForTest() {
  if (process.env.NODE_ENV === "test") {
    recentEvents.length = 0;
  }
}

export function getEnvEmergencyControls() {
  return {
    blockMedia: EMERGENCY_BLOCK_MEDIA,
    disableDownloads: EMERGENCY_DISABLE_DOWNLOADS,
    challengeAll: EMERGENCY_CHALLENGE_ALL,
  };
}
