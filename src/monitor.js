import crypto from "node:crypto";
import net from "node:net";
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

export function normalizeIpForBucket(rawIp) {
  let s = String(rawIp || "unknown").split(",")[0].trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zoneIdx = s.indexOf("%");
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  if (s.startsWith("::ffff:")) {
    const mapped = s.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  if (net.isIPv6(s)) {
    const halves = s.split("::");
    if (halves.length <= 2) {
      const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
      const fill = Math.max(0, 8 - left.length - right.length);
      const groups = [...left, ...Array(fill).fill("0"), ...right].slice(0, 8);
      if (groups.length >= 4) {
        return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
      }
    }
  }
  return s || "unknown";
}

export function anonymizeIp(ip) {
  return crypto
    .createHmac("sha256", LOG_SALT)
    .update(normalizeIpForBucket(ip))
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
