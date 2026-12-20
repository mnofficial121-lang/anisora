import {
  ABUSE_FAIL_LIMIT,
  BANDWIDTH_QUOTA_BYTES,
  CONCURRENT_STREAM_LIMIT,
  REDIS_FAIL_MODE,
  SCRAPE_PAGES_LIMIT,
  SCRAPE_TITLES_LIMIT,
  TEMP_BLOCK_SECONDS,
  UPSTASH_REDIS_REST_TOKEN,
  UPSTASH_REDIS_REST_URL,
} from "./config.js";
import { anonymizeIp, getEnvEmergencyControls, recordSecurityEvent } from "./monitor.js";

const CIRCUIT_BREAKER_MS = 30_000;
const EMERGENCY_CACHE_MS = 10_000;
const REDIS_TIMEOUT_MS = 1_500;
const LOCAL_BAN_CACHE_MS = 10_000;

let circuitOpenUntil = 0;
let lastOutageLogAt = 0;
let emergencyCache = { exp: 0, value: getEnvEmergencyControls() };

// Per-instance degraded fallback Maps (ONLY used when Redis is unconfigured or tripped)
const localBans = new Map(); // ipHash -> expMs
const localBuckets = new Map(); // key -> { count, resetAt }
const localNonces = new Map(); // key -> expMs
const localTurnstileUsed = new Map(); // hash -> expMs
const localCrawlSets = new Map(); // ipHash -> { items: Set, exp }
const localBrowseCrawlSets = new Map(); // ipHash -> { items: Set, exp }
const localFailCounts = new Map(); // ipHash -> { count, exp }
const localStreamGrants = new Map(); // scopeKey -> Map(gid -> expMs)
const localDlLocks = new Map(); // ipHash -> { id, exp }
const localBandwidth = new Map(); // dayKey -> { bytes, exp }
const localBanHintCache = new Map(); // ipHash -> { blocked: bool, exp }
const pendingBwDeltas = new Map(); // ipHash -> bytes not yet flushed to Redis

let customTransportForTest = null;

export function setRedisTransportForTest(fn) {
  if (process.env.NODE_ENV === "test") {
    customTransportForTest = typeof fn === "function" ? fn : null;
  }
}

export function resetRedisStateForTest() {
  if (process.env.NODE_ENV !== "test") return;
  circuitOpenUntil = 0;
  lastOutageLogAt = 0;
  emergencyCache = { exp: 0, value: getEnvEmergencyControls() };
  localBans.clear();
  localBuckets.clear();
  localNonces.clear();
  localTurnstileUsed.clear();
  localCrawlSets.clear();
  localBrowseCrawlSets.clear();
  localFailCounts.clear();
  localStreamGrants.clear();
  localDlLocks.clear();
  localBandwidth.clear();
  localBanHintCache.clear();
  pendingBwDeltas.clear();
  customTransportForTest = null;
}

setInterval(() => {
  const now = Date.now();
  for (const map of [localBans, localNonces, localTurnstileUsed, localBanHintCache]) {
    for (const [k, v] of map) {
      const exp = typeof v === "number" ? v : v.exp;
      if (exp <= now) map.delete(k);
    }
  }
  for (const map of [localBuckets, localCrawlSets, localBrowseCrawlSets, localFailCounts, localBandwidth, localDlLocks]) {
    for (const [k, v] of map) {
      const exp = v.resetAt ?? v.exp ?? 0;
      if (exp <= now) map.delete(k);
    }
  }
  for (const [scopeKey, m] of localStreamGrants) {
    for (const [gid, exp] of m) {
      if (exp <= now) m.delete(gid);
    }
    if (m.size === 0) localStreamGrants.delete(scopeKey);
  }
}, 60_000).unref();

function isRedisConfigured() {
  return Boolean(customTransportForTest || (UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN));
}

function getEffectiveUrlAndToken() {
  return {
    url: UPSTASH_REDIS_REST_URL,
    token: UPSTASH_REDIS_REST_TOKEN,
  };
}

function noteRedisFailure(reason, quotaExhausted = false) {
  const now = Date.now();
  circuitOpenUntil = now + CIRCUIT_BREAKER_MS;
  if (now - lastOutageLogAt > 10_000) {
    lastOutageLogAt = now;
    recordSecurityEvent(quotaExhausted ? "redis_quota_exhausted" : "redis_outage", {
      reason: String(reason || "error").slice(0, 60),
      failMode: REDIS_FAIL_MODE,
    });
  }
}

async function execRedisCommand(cmdArray) {
  if (!isRedisConfigured()) {
    throw new Error("REDIS_NOT_CONFIGURED");
  }
  if (Date.now() < circuitOpenUntil) {
    throw new Error("REDIS_CIRCUIT_OPEN");
  }

  if (customTransportForTest) {
    const out = await customTransportForTest(cmdArray);
    if (out && out.error) {
      const isQuota = /quota|limit|max.*request|429/i.test(String(out.error));
      noteRedisFailure(out.error, isQuota);
      throw new Error(out.error);
    }
    return out && typeof out === "object" && Object.prototype.hasOwnProperty.call(out, "result")
      ? out.result
      : out;
  }

  const { url, token } = getEffectiveUrlAndToken();
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(cmdArray),
    signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });

  const json = await res.json().catch(() => null);
  if (res.status === 429 || (json?.error && /quota|limit|max.*request/i.test(json.error))) {
    noteRedisFailure(`HTTP_${res.status}`, true);
    throw new Error("REDIS_QUOTA_EXHAUSTED");
  }
  if (!res.ok || json?.error) {
    noteRedisFailure(`HTTP_${res.status}`, false);
    throw new Error(json?.error || `HTTP_${res.status}`);
  }
  return json?.result;
}

async function execRedisPipeline(commands) {
  if (!isRedisConfigured()) {
    throw new Error("REDIS_NOT_CONFIGURED");
  }
  if (Date.now() < circuitOpenUntil) {
    throw new Error("REDIS_CIRCUIT_OPEN");
  }

  if (customTransportForTest) {
    const results = [];
    for (const cmd of commands) {
      const out = await customTransportForTest(cmd);
      if (out && out.error) {
        const isQuota = /quota|limit|max.*request|429/i.test(String(out.error));
        noteRedisFailure(out.error, isQuota);
        throw new Error(out.error);
      }
      const val =
        out && typeof out === "object" && Object.prototype.hasOwnProperty.call(out, "result")
          ? out.result
          : out;
      results.push({ result: val });
    }
    return results;
  }

  const { url, token } = getEffectiveUrlAndToken();
  const res = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });

  const arr = await res.json().catch(() => null);
  if (res.status === 429) {
    noteRedisFailure("HTTP_429", true);
    throw new Error("REDIS_QUOTA_EXHAUSTED");
  }
  if (!res.ok || !Array.isArray(arr)) {
    const msg = arr?.error || `HTTP_${res.status}`;
    const isQuota = /quota|limit|max.*request/i.test(String(msg));
    noteRedisFailure(msg, isQuota);
    throw new Error(msg);
  }
  for (const item of arr) {
    if (item?.error) {
      const isQuota = /quota|limit|max.*request/i.test(String(item.error));
      noteRedisFailure(item.error, isQuota);
      throw new Error(item.error);
    }
  }
  return arr;
}

function capMap(map, limit = 10000) {
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

function localCheckBucket(key, max, windowSec) {
  const now = Date.now();
  let b = localBuckets.get(key);
  if (!b || b.resetAt <= now) {
    capMap(localBuckets);
    b = { count: 0, resetAt: now + windowSec * 1000 };
    localBuckets.set(key, b);
  }
  b.count += 1;
  const retryAfter = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
  return { allowed: b.count <= max, count: b.count, retryAfter };
}

function handleStorageFailure(err, fnDegraded) {
  if (isRedisConfigured() && REDIS_FAIL_MODE === "closed") {
    return { unavailable: true, error: err.message };
  }
  return fnDegraded();
}

/**
 * Single atomic Redis Lua script executed in 1 command/roundtrip per API call:
 * checks IP ban, checks emergency state, enforces distributed rate limit,
 * verifies single-use replay nonce (SET NX EX), and tracks unique title crawls.
 */
const API_GATE_LUA = `
local banKey = KEYS[1]
local rlKey = KEYS[2]
local nonceKey = KEYS[3]
local crawlKey = KEYS[4]
local browseCrawlKey = KEYS[5]

local rlMax = tonumber(ARGV[1])
local rlWin = tonumber(ARGV[2])
local checkNonce = tonumber(ARGV[3])
local nonceTtl = tonumber(ARGV[4])
local titleSlug = ARGV[5]
local crawlMax = tonumber(ARGV[6])
local crawlWin = tonumber(ARGV[7])
local banSec = tonumber(ARGV[8])
local browseKey = ARGV[9]
local browseMax = tonumber(ARGV[10])

local banTtl = redis.call("TTL", banKey)
if banTtl and banTtl > 0 then
  return {0, "BANNED", banTtl}
end

local rlCount = redis.call("INCR", rlKey)
if rlCount == 1 then
  redis.call("EXPIRE", rlKey, rlWin)
end
if rlCount > rlMax then
  local ttl = redis.call("TTL", rlKey)
  if ttl < 1 then ttl = rlWin end
  return {0, "RATE_LIMIT", ttl}
end

if checkNonce == 1 then
  local ok = redis.call("SET", nonceKey, "1", "EX", nonceTtl, "NX")
  if not ok then
    return {0, "REPLAY", 0}
  end
end

if titleSlug ~= "" then
  redis.call("SADD", crawlKey, titleSlug)
  local cTtl = redis.call("TTL", crawlKey)
  if cTtl < 0 then
    redis.call("EXPIRE", crawlKey, crawlWin)
  end
  local uniq = redis.call("SCARD", crawlKey)
  if uniq > crawlMax then
    redis.call("SET", banKey, "crawl", "EX", banSec)
    return {0, "SCRAPE_BLOCK", banSec}
  end
end

if browseKey ~= "" then
  redis.call("SADD", browseCrawlKey, browseKey)
  local bTtl = redis.call("TTL", browseCrawlKey)
  if bTtl < 0 then
    redis.call("EXPIRE", browseCrawlKey, crawlWin)
  end
  local bUniq = redis.call("SCARD", browseCrawlKey)
  if bUniq > browseMax then
    redis.call("SET", banKey, "browse_crawl", "EX", banSec)
    return {0, "SCRAPE_BLOCK", banSec}
  end
end

local emRaw = redis.call("GET", "anisora:emergency")
return {1, "OK", rlCount, emRaw or ""}
`;

export async function enforceDistributedApiGate({
  ip,
  sid = "",
  nonce = "",
  tier,
  max,
  windowSec,
  titleSlug = "",
  browseKey = "",
}) {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();

  const degradedCheck = () => {
    const banExp = localBans.get(ipHash) || 0;
    if (banExp > now) {
      return {
        allowed: false,
        reason: "BANNED",
        retryAfter: Math.max(1, Math.ceil((banExp - now) / 1000)),
        mode: "degraded-local",
      };
    }

    // Halve per-isolate rate limits in degraded mode to avoid wide bypass during outages
    const degradedMax = isRedisConfigured() ? Math.max(1, Math.ceil(max / 2)) : max;
    const rl = localCheckBucket(`rl:${tier}:${ipHash}`, degradedMax, windowSec);
    if (!rl.allowed) {
      return {
        allowed: false,
        reason: "RATE_LIMIT",
        retryAfter: rl.retryAfter,
        mode: "degraded-local",
      };
    }

    if (nonce) {
      const nk = `${sid}:${nonce}`;
      const existing = localNonces.get(nk);
      if (existing && existing > now) {
        return { allowed: false, reason: "REPLAY", retryAfter: 0, mode: "degraded-local" };
      }
      capMap(localNonces, 20000);
      localNonces.set(nk, now + 35_000);
    }

    if (titleSlug) {
      let c = localCrawlSets.get(ipHash);
      if (!c || c.exp <= now) {
        c = { items: new Set(), exp: now + 600_000 };
        localCrawlSets.set(ipHash, c);
      }
      c.items.add(titleSlug);
      if (c.items.size > SCRAPE_TITLES_LIMIT) {
        localBans.set(ipHash, now + TEMP_BLOCK_SECONDS * 1000);
        return {
          allowed: false,
          reason: "SCRAPE_BLOCK",
          retryAfter: TEMP_BLOCK_SECONDS,
          mode: "degraded-local",
        };
      }
    }

    if (browseKey) {
      let bc = localBrowseCrawlSets.get(ipHash);
      if (!bc || bc.exp <= now) {
        bc = { items: new Set(), exp: now + 600_000 };
        localBrowseCrawlSets.set(ipHash, bc);
      }
      bc.items.add(browseKey);
      if (bc.items.size > SCRAPE_PAGES_LIMIT) {
        localBans.set(ipHash, now + TEMP_BLOCK_SECONDS * 1000);
        return {
          allowed: false,
          reason: "SCRAPE_BLOCK",
          retryAfter: TEMP_BLOCK_SECONDS,
          mode: "degraded-local",
        };
      }
    }

    return { allowed: true, reason: "OK", mode: "degraded-local" };
  };

  if (!isRedisConfigured()) {
    return degradedCheck();
  }

  try {
    const bucket = Math.floor(now / (windowSec * 1000));
    const keys = [
      `anisora:ban:${ipHash}`,
      `anisora:rl:${tier}:${ipHash}:${bucket}`,
      `anisora:nonce:${sid || "anon"}:${nonce || "none"}`,
      `anisora:crawl:${ipHash}`,
      `anisora:bcrawl:${ipHash}`,
    ];
    const res = await execRedisCommand([
      "EVAL",
      API_GATE_LUA,
      "5",
      ...keys,
      String(max),
      String(windowSec),
      nonce ? "1" : "0",
      "35",
      String(titleSlug || ""),
      String(SCRAPE_TITLES_LIMIT),
      "600",
      String(TEMP_BLOCK_SECONDS),
      String(browseKey || ""),
      String(SCRAPE_PAGES_LIMIT),
    ]);

    const ok = Number(res?.[0]) === 1;
    const code = String(res?.[1] || "OK");
    const extra = res?.[2];
    const emStr = String(res?.[3] || "");

    if (emStr) {
      try {
        const parsed = JSON.parse(emStr);
        emergencyCache = {
          exp: now + EMERGENCY_CACHE_MS,
          value: { ...getEnvEmergencyControls(), ...parsed },
        };
      } catch {}
    }

    if (!ok) {
      if (code === "BANNED" || code === "SCRAPE_BLOCK") {
        localBanHintCache.set(ipHash, { blocked: true, exp: now + LOCAL_BAN_CACHE_MS });
      }
      if (code === "SCRAPE_BLOCK") {
        recordSecurityEvent("scrape_threshold_exceeded", { ip, sid, tier });
      }
      return {
        allowed: false,
        reason: code,
        retryAfter: Number(extra) || TEMP_BLOCK_SECONDS,
        mode: "redis",
      };
    }
    localBanHintCache.set(ipHash, { blocked: false, exp: now + LOCAL_BAN_CACHE_MS });
    return { allowed: true, reason: "OK", mode: "redis" };
  } catch (err) {
    return handleStorageFailure(err, degradedCheck);
  }
}

export async function consumeTurnstileTokenOnce(tokenHash) {
  const key = `anisora:ts:${tokenHash}`;
  const degraded = () => {
    const now = Date.now();
    const exp = localTurnstileUsed.get(key);
    if (exp && exp > now) return { fresh: false, mode: "degraded-local" };
    capMap(localTurnstileUsed, 20000);
    localTurnstileUsed.set(key, now + 300_000);
    return { fresh: true, mode: "degraded-local" };
  };

  if (!isRedisConfigured()) return degraded();
  try {
    const r = await execRedisCommand(["SET", key, "1", "EX", "300", "NX"]);
    return { fresh: r === "OK", mode: "redis" };
  } catch (err) {
    return handleStorageFailure(err, degraded);
  }
}

export async function recordAbuseFailure(ip, kind, sid = "") {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();
  const degraded = () => {
    let f = localFailCounts.get(ipHash);
    if (!f || f.exp <= now) {
      f = { count: 0, exp: now + 300_000 };
      localFailCounts.set(ipHash, f);
    }
    f.count += 1;
    if (f.count >= ABUSE_FAIL_LIMIT) {
      localBans.set(ipHash, now + TEMP_BLOCK_SECONDS * 1000);
      localBanHintCache.set(ipHash, { blocked: true, exp: now + LOCAL_BAN_CACHE_MS });
      recordSecurityEvent("temporary_abuse_block", { ip, sid, kind, count: f.count });
      return { blocked: true, retryAfter: TEMP_BLOCK_SECONDS };
    }
    return { blocked: false };
  };

  if (!isRedisConfigured()) return degraded();
  try {
    const failKey = `anisora:fail:${ipHash}`;
    const res = await execRedisPipeline([
      ["INCR", failKey],
      ["EXPIRE", failKey, "300", "NX"],
    ]);
    const count = Number(res?.[0]?.result || 0);
    if (count >= ABUSE_FAIL_LIMIT) {
      await execRedisCommand(["SET", `anisora:ban:${ipHash}`, kind, "EX", String(TEMP_BLOCK_SECONDS)]);
      localBanHintCache.set(ipHash, { blocked: true, exp: now + LOCAL_BAN_CACHE_MS });
      recordSecurityEvent("temporary_abuse_block", { ip, sid, kind, count });
      return { blocked: true, retryAfter: TEMP_BLOCK_SECONDS };
    }
    return { blocked: false };
  } catch {
    return degraded();
  }
}

export async function registerConcurrentStream({
  ip,
  sid,
  gid,
  replaceGid = "",
  ttlSec = 90,
}) {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();
  const expMs = now + ttlSec * 1000;

  const computeRetryAfter = (earliestExpMs) => {
    if (!Number.isFinite(earliestExpMs) || earliestExpMs <= now) return 15;
    return Math.max(5, Math.min(ttlSec, Math.ceil((earliestExpMs - now) / 1000)));
  };

  const degraded = () => {
    const scopeKey = `ip:${ipHash}`;
    let m = localStreamGrants.get(scopeKey);
    if (!m) {
      m = new Map();
      localStreamGrants.set(scopeKey, m);
    }
    for (const [k, e] of m) {
      if (e <= now) m.delete(k);
    }
    if (replaceGid) {
      m.delete(replaceGid);
    }
    if (!m.has(gid) && m.size >= CONCURRENT_STREAM_LIMIT) {
      const earliestExp = m.size ? Math.min(...m.values()) : 0;
      recordSecurityEvent("concurrent_stream_limit", { ip, sid });
      return {
        allowed: false,
        reason: "CONCURRENCY",
        retryAfter: computeRetryAfter(earliestExp),
        mode: "degraded-local",
      };
    }
    m.set(gid, expMs);
    return { allowed: true, mode: "degraded-local" };
  };

  if (!isRedisConfigured()) return degraded();
  try {
    const streamKey = `anisora:streams:ip:${ipHash}`;
    const bwKey = `anisora:bw:${ipHash}:${new Date().toISOString().slice(0, 10)}`;
    const res = await execRedisPipeline([
      ["GET", `anisora:ban:${ipHash}`],
      ["GET", bwKey],
      ["ZREMRANGEBYSCORE", streamKey, "-inf", String(now)],
      ["ZREM", streamKey, replaceGid || "__none__"],
      ["ZADD", streamKey, String(expMs), gid],
      ["ZCARD", streamKey],
      ["EXPIRE", streamKey, String(ttlSec + 60)],
    ]);
    if (res[0]?.result) {
      await execRedisCommand(["ZREM", streamKey, gid]).catch(() => {});
      return { allowed: false, reason: "BANNED", retryAfter: TEMP_BLOCK_SECONDS, mode: "redis" };
    }
    const usedBytes = Number(res[1]?.result || 0);
    if (usedBytes >= BANDWIDTH_QUOTA_BYTES) {
      await execRedisCommand(["ZREM", streamKey, gid]).catch(() => {});
      recordSecurityEvent("bandwidth_quota_exceeded", { ip, sid, usedBytes });
      return { allowed: false, reason: "QUOTA", retryAfter: 3600, mode: "redis" };
    }
    const activeCount = Number(res[5]?.result || 0);
    if (activeCount > CONCURRENT_STREAM_LIMIT) {
      const cleanRes = await execRedisPipeline([
        ["ZREM", streamKey, gid],
        ["ZRANGE", streamKey, "0", "0", "WITHSCORES"],
      ]).catch(() => null);
      const oldestRaw = cleanRes?.[1]?.result;
      const oldestScore =
        Array.isArray(oldestRaw) && oldestRaw.length >= 2 ? Number(oldestRaw[1]) : 0;
      recordSecurityEvent("concurrent_stream_limit", { ip, sid, activeCount });
      return {
        allowed: false,
        reason: "CONCURRENCY",
        retryAfter: computeRetryAfter(oldestScore),
        mode: "redis",
      };
    }
    return { allowed: true, mode: "redis" };
  } catch (err) {
    return handleStorageFailure(err, degraded);
  }
}

export async function releaseConcurrentStream({ ip, gid }) {
  if (!gid) return;
  const ipHash = anonymizeIp(ip);
  const scopeKey = `ip:${ipHash}`;
  const m = localStreamGrants.get(scopeKey);
  if (m) {
    m.delete(gid);
    if (m.size === 0) localStreamGrants.delete(scopeKey);
  }
  if (!isRedisConfigured() || Date.now() < circuitOpenUntil) return;
  await execRedisCommand(["ZREM", `anisora:streams:ip:${ipHash}`, gid]).catch(() => {});
}

/**
 * Checks distributed ban & emergency state on playlist/download boundaries (with 10s
 * per-isolate memoization so individual /sg/ segments incur 0 Redis overhead while cold
 * lambdas sync bans & emergency switches within seconds).
 */
export async function checkMediaIsolateState(ip) {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();
  const cachedHint = localBanHintCache.get(ipHash);
  const emergencyFresh = now < emergencyCache.exp;

  if (cachedHint && cachedHint.exp > now && emergencyFresh) {
    return { blocked: cachedHint.blocked, emergency: emergencyCache.value };
  }

  if (!isRedisConfigured()) {
    return {
      blocked: isIpSoftBlockedInInstance(ip),
      emergency: getEffectiveEmergencyControls(),
    };
  }

  try {
    const res = await execRedisPipeline([
      ["GET", `anisora:ban:${ipHash}`],
      ["GET", "anisora:emergency"],
    ]);
    const banned = Boolean(res?.[0]?.result);
    localBanHintCache.set(ipHash, { blocked: banned, exp: now + LOCAL_BAN_CACHE_MS });

    const emRaw = res?.[1]?.result;
    if (emRaw) {
      try {
        const parsed = JSON.parse(String(emRaw));
        emergencyCache = {
          exp: now + EMERGENCY_CACHE_MS,
          value: { ...getEnvEmergencyControls(), ...parsed },
        };
      } catch {}
    } else {
      emergencyCache = { exp: now + EMERGENCY_CACHE_MS, value: getEnvEmergencyControls() };
    }
    return { blocked: banned || isIpSoftBlockedInInstance(ip), emergency: emergencyCache.value };
  } catch {
    return {
      blocked: isIpSoftBlockedInInstance(ip),
      emergency: getEffectiveEmergencyControls(),
    };
  }
}

export async function acquireDistributedDownloadLock(ip, lockId) {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();
  const degraded = () => {
    const cur = localDlLocks.get(ipHash);
    if (cur && cur.exp > now && cur.id !== lockId) return false;
    capMap(localDlLocks, 5000);
    localDlLocks.set(ipHash, { id: lockId, exp: now + 45_000 });
    return true;
  };
  if (!isRedisConfigured()) return degraded();
  try {
    const res = await execRedisCommand(["SET", `anisora:dl:${ipHash}`, lockId, "EX", "45", "NX"]);
    return res === "OK";
  } catch {
    return degraded();
  }
}

export async function releaseDistributedDownloadLock(ip) {
  const ipHash = anonymizeIp(ip);
  localDlLocks.delete(ipHash);
  if (!isRedisConfigured()) return;
  await execRedisCommand(["DEL", `anisora:dl:${ipHash}`]).catch(() => {});
}

/**
 * Buffers segment byte counts in-memory and flushes to Redis ONLY once every
 * >= 20 MB (or explicitly via flush=true on /api/playback/renew) so individual
 * HLS segments cost ZERO Redis requests.
 */
export function trackMediaBandwidthLocally(ip, bytes) {
  const ipHash = anonymizeIp(ip);
  const prev = pendingBwDeltas.get(ipHash) || 0;
  const next = prev + bytes;
  pendingBwDeltas.set(ipHash, next);

  const dayKey = `${ipHash}:${new Date().toISOString().slice(0, 10)}`;
  const now = Date.now();
  let cur = localBandwidth.get(dayKey);
  if (!cur || cur.exp <= now) {
    cur = { bytes: 0, exp: now + 86_400_000 };
    localBandwidth.set(dayKey, cur);
  }
  cur.bytes += bytes;

  if (next >= 20 * 1024 * 1024) {
    flushBandwidthToRedis(ip).catch(() => {});
  }
  return cur.bytes;
}

export async function flushBandwidthToRedis(ip) {
  const ipHash = anonymizeIp(ip);
  const delta = pendingBwDeltas.get(ipHash) || 0;
  const dayKey = `${ipHash}:${new Date().toISOString().slice(0, 10)}`;
  const localTotal = localBandwidth.get(dayKey)?.bytes || 0;

  if (!isRedisConfigured() || delta <= 0) {
    return { exceeded: localTotal >= BANDWIDTH_QUOTA_BYTES, usedBytes: localTotal };
  }

  pendingBwDeltas.set(ipHash, 0);
  try {
    const bwKey = `anisora:bw:${dayKey}`;
    const res = await execRedisPipeline([
      ["INCRBY", bwKey, String(delta)],
      ["EXPIRE", bwKey, "86400", "NX"],
    ]);
    const total = Number(res?.[0]?.result || 0);
    return { exceeded: total >= BANDWIDTH_QUOTA_BYTES, usedBytes: total };
  } catch {
    pendingBwDeltas.set(ipHash, (pendingBwDeltas.get(ipHash) || 0) + delta);
    return { exceeded: localTotal >= BANDWIDTH_QUOTA_BYTES, usedBytes: localTotal };
  }
}

export function isIpSoftBlockedInInstance(ip) {
  const ipHash = anonymizeIp(ip);
  const now = Date.now();
  if ((localBans.get(ipHash) || 0) > now) return true;
  const hint = localBanHintCache.get(ipHash);
  if (hint && hint.exp > now && hint.blocked) return true;
  const dayKey = `${ipHash}:${new Date().toISOString().slice(0, 10)}`;
  const bw = localBandwidth.get(dayKey);
  if (bw && bw.exp > now && bw.bytes >= BANDWIDTH_QUOTA_BYTES) return true;
  return false;
}

export function getEffectiveEmergencyControls() {
  if (Date.now() < emergencyCache.exp) {
    return emergencyCache.value;
  }
  return getEnvEmergencyControls();
}

export function getRedisModeStatus() {
  if (!isRedisConfigured()) return "local-only";
  if (Date.now() < circuitOpenUntil) return "degraded-circuit-open";
  return "connected";
}

export async function getSharedCatalogCache(cacheKey) {
  if (!cacheKey || !isRedisConfigured() || Date.now() < circuitOpenUntil) {
    return null;
  }
  try {
    const raw = await execRedisCommand(["GET", `anisora:cat:${cacheKey}`]);
    if (!raw || typeof raw !== "string") return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.data) return null;
    const now = Date.now();
    if (Number.isFinite(parsed.staleAt) && now > parsed.staleAt) return null;
    return {
      data: parsed.data,
      stale: !Number.isFinite(parsed.freshAt) || now > parsed.freshAt,
    };
  } catch {
    return null;
  }
}

export async function setSharedCatalogCache(cacheKey, data, ttlSec = 180, staleSec = 900) {
  if (!cacheKey || data === null || data === undefined) return;
  if (!isRedisConfigured() || Date.now() < circuitOpenUntil) return;
  const now = Date.now();
  const payload = JSON.stringify({
    freshAt: now + ttlSec * 1000,
    staleAt: now + Math.max(ttlSec, staleSec) * 1000,
    data,
  });
  await execRedisCommand([
    "SET",
    `anisora:cat:${cacheKey}`,
    payload,
    "EX",
    String(Math.max(ttlSec, staleSec)),
  ]).catch(() => {});
}
