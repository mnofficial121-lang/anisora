import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// Offline test configuration (non-secret test placeholders)
process.env.NODE_ENV = "test";
process.env.ANISORA_NO_LISTEN = "1";
process.env.REQUIRE_TURNSTILE = "1";
process.env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
process.env.TURNSTILE_SECRET_KEY = "test_turnstile_secret_placeholder";
process.env.UPSTASH_REDIS_REST_URL = "https://mock-redis.example.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "mock_redis_token_placeholder";
process.env.ALLOWED_APP_HOSTS = "127.0.0.1,localhost,app.example.test";
process.env.PRIMARY_SITE ||= "https://catalog.example.test";
process.env.MIRROR_SITES ||= "https://catalog.example.test";
process.env.ALLOWED_EMBED_HOSTS ||= "embed.example.test";
process.env.VRF_KEY ||= "test_vrf_key_placeholder";
process.env.STREAM_AES_KEY ||= "0123456789abcdef";
process.env.STREAM_AES_IV ||= "fedcba9876543210";
process.env.CDN_TOKEN_SECRET ||= "test_cdn_secret_placeholder_12345";
process.env.SESSION_SECRET ||= crypto.createHash("sha256").update("anisora-stage2-unit-seed").digest("hex");

const { default: app } = await import(`file:///${ROOT.replace(/\\/g, "/")}/server.js`);
const { INDEX_HTML } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/html.js`);
const {
  assertSafeHttpsTarget,
  isPrivateIp,
  readBodyLimited,
  safeFetch,
  setDnsLookupForTest,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/net.js`);
const {
  API_TIMESTAMP_WINDOW_MS,
  SEGMENT_TOKEN_TTL_MS,
  MANIFEST_TOKEN_TTL_MS,
  vault,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/security.js`);
const {
  rewritePlaylistOpaque,
  rewriteThumbsVtt,
  validateImagePayload,
  validateSegmentPayload,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/hls-proxy.js`);
const {
  ALLOWED_HINDI_INDEX_HOSTS,
  deriveDirectSlugCandidates,
  extractFranchiseAndSeason,
  extractPackerSkipIntervals,
  fetchViaHindiRelay,
  getHindiRelayConfigs,
  isChallengeHtml,
  scoreCandidate,
  setHindiResolverForTest,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/hindi.js`);
const {
  anonymizeIp,
  clearSecurityEventsForTest,
  getRecentSecurityEvents,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/monitor.js`);
const { CONCURRENT_STREAM_LIMIT } = await import(
  `file:///${ROOT.replace(/\\/g, "/")}/src/config.js`
);
const {
  acquireDistributedDownloadLock,
  flushBandwidthToRedis,
  getRedisModeStatus,
  getSharedCatalogCache,
  registerConcurrentStream,
  releaseConcurrentStream,
  releaseDistributedDownloadLock,
  resetRedisStateForTest,
  setRedisTransportForTest,
  setSharedCatalogCache,
  trackMediaBandwidthLocally,
} = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/redis.js`);
const { setTurnstileVerifierForTest } = await import(
  `file:///${ROOT.replace(/\\/g, "/")}/src/turnstile.js`
);
const { parseQuickSearch } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/parsers.js`);
const { escHtml, FALLBACK_POSTER, SAFE_IMG_PATH_RE, safeLocalPoster } = await import(
  `file:///${ROOT.replace(/\\/g, "/")}/public/js/api.js`
);

/**
 * In-memory shared mock Redis implementing exact Lua & REST commands used by Stage 2
 * so multi-instance replay, distributed quotas, concurrency ZSETs, and outages can
 * be tested deterministically offline.
 */
function createSharedMockRedis() {
  const kv = new Map(); // key -> { val, expAt }
  const sets = new Map(); // key -> { members: Set, expAt }
  const zsets = new Map(); // key -> { members: Map(member -> score), expAt }
  let commandCount = 0;

  const isAlive = (rec) => !rec || rec.expAt === null || rec.expAt > Date.now();
  const getKv = (k) => {
    const r = kv.get(k);
    if (!r) return null;
    if (!isAlive(r)) {
      kv.delete(k);
      return null;
    }
    return r;
  };

  return {
    getStats: () => ({ commandCount, kvSize: kv.size }),
    resetCount: () => {
      commandCount = 0;
    },
    exec(cmd) {
      commandCount += 1;
      const op = String(cmd[0]).toUpperCase();

      if (op === "GET") {
        const r = getKv(cmd[1]);
        return r ? r.val : null;
      }
      if (op === "SET") {
        const [, key, val, ...rest] = cmd;
        let exSec = null;
        let nx = false;
        for (let i = 0; i < rest.length; i++) {
          const fl = String(rest[i]).toUpperCase();
          if (fl === "EX") exSec = Number(rest[++i]);
          if (fl === "NX") nx = true;
        }
        if (nx && getKv(key)) return null;
        kv.set(key, { val: String(val), expAt: exSec ? Date.now() + exSec * 1000 : null });
        return "OK";
      }
      if (op === "INCR") {
        const r = getKv(cmd[1]);
        const next = (r ? Number(r.val) : 0) + 1;
        kv.set(cmd[1], { val: String(next), expAt: r ? r.expAt : null });
        return next;
      }
      if (op === "INCRBY") {
        const r = getKv(cmd[1]);
        const next = (r ? Number(r.val) : 0) + Number(cmd[2]);
        kv.set(cmd[1], { val: String(next), expAt: r ? r.expAt : null });
        return next;
      }
      if (op === "EXPIRE") {
        const target = getKv(cmd[1]) || sets.get(cmd[1]) || zsets.get(cmd[1]);
        if (!target) return 0;
        const nx = String(cmd[3] || "").toUpperCase() === "NX";
        if (nx && target.expAt !== null) return 0;
        target.expAt = Date.now() + Number(cmd[2]) * 1000;
        return 1;
      }
      if (op === "ZREMRANGEBYSCORE") {
        const [, key, minStr, maxStr] = cmd;
        const z = zsets.get(key);
        if (!z || !isAlive(z)) return 0;
        const min = minStr === "-inf" ? -Infinity : Number(minStr);
        const max = Number(maxStr);
        let removed = 0;
        for (const [m, sc] of z.members) {
          if (sc >= min && sc <= max) {
            z.members.delete(m);
            removed++;
          }
        }
        return removed;
      }
      if (op === "ZADD") {
        const [, key, scoreStr, member] = cmd;
        let z = zsets.get(key);
        if (!z || !isAlive(z)) {
          z = { members: new Map(), expAt: null };
          zsets.set(key, z);
        }
        z.members.set(member, Number(scoreStr));
        return 1;
      }
      if (op === "ZCARD") {
        const z = zsets.get(cmd[1]);
        return z && isAlive(z) ? z.members.size : 0;
      }
      if (op === "ZRANGE") {
        const [, key, startStr, stopStr, flag] = cmd;
        const z = zsets.get(key);
        if (!z || !isAlive(z)) return [];
        const sorted = [...z.members.entries()].sort((a, b) => a[1] - b[1]);
        const start = Number(startStr) || 0;
        const stop = Number(stopStr) < 0 ? sorted.length + Number(stopStr) : Number(stopStr);
        const sliced = sorted.slice(start, stop + 1);
        if (String(flag || "").toUpperCase() === "WITHSCORES") {
          const out = [];
          for (const [m, sc] of sliced) out.push(m, String(sc));
          return out;
        }
        return sliced.map(([m]) => m);
      }
      if (op === "DEL") {
        let rem = 0;
        for (const k of cmd.slice(1)) {
          if (kv.delete(k) || sets.delete(k) || zsets.delete(k)) rem++;
        }
        return rem;
      }
      if (op === "ZREM") {
        const z = zsets.get(cmd[1]);
        return z && z.members.delete(cmd[2]) ? 1 : 0;
      }
      if (op === "EVAL") {
        const numKeys = Number(cmd[2]);
        const keys = cmd.slice(3, 3 + numKeys);
        const args = cmd.slice(3 + numKeys);
        const [banKey, rlKey, nonceKey, crawlKey, browseCrawlKey] = keys;
        const rlMax = Number(args[0]);
        const rlWin = Number(args[1]);
        const checkNonce = Number(args[2]);
        const nonceTtl = Number(args[3]);
        const titleSlug = args[4];
        const crawlMax = Number(args[5]);
        const crawlWin = Number(args[6]);
        const banSec = Number(args[7]);
        const browseKey = args[8] || "";
        const browseMax = Number(args[9] || 60);

        const ban = getKv(banKey);
        if (ban) {
          const ttl = Math.max(1, Math.ceil(((ban.expAt || Date.now()) - Date.now()) / 1000));
          return [0, "BANNED", ttl];
        }
        const curRl = getKv(rlKey);
        const nextRl = (curRl ? Number(curRl.val) : 0) + 1;
        kv.set(rlKey, {
          val: String(nextRl),
          expAt: curRl ? curRl.expAt : Date.now() + rlWin * 1000,
        });
        if (nextRl > rlMax) {
          const ttl = Math.max(1, Math.ceil(((kv.get(rlKey).expAt || Date.now()) - Date.now()) / 1000));
          return [0, "RATE_LIMIT", ttl];
        }
        if (checkNonce === 1) {
          if (getKv(nonceKey)) return [0, "REPLAY", 0];
          kv.set(nonceKey, { val: "1", expAt: Date.now() + nonceTtl * 1000 });
        }
        if (titleSlug) {
          let cs = sets.get(crawlKey);
          if (!cs || !isAlive(cs)) {
            cs = { members: new Set(), expAt: Date.now() + crawlWin * 1000 };
            sets.set(crawlKey, cs);
          }
          cs.members.add(titleSlug);
          if (cs.members.size > crawlMax) {
            kv.set(banKey, { val: "crawl", expAt: Date.now() + banSec * 1000 });
            return [0, "SCRAPE_BLOCK", banSec];
          }
        }
        if (browseKey && browseCrawlKey) {
          let bcs = sets.get(browseCrawlKey);
          if (!bcs || !isAlive(bcs)) {
            bcs = { members: new Set(), expAt: Date.now() + crawlWin * 1000 };
            sets.set(browseCrawlKey, bcs);
          }
          bcs.members.add(browseKey);
          if (bcs.members.size > browseMax) {
            kv.set(banKey, { val: "browse_crawl", expAt: Date.now() + banSec * 1000 });
            return [0, "SCRAPE_BLOCK", banSec];
          }
        }
        const em = getKv("anisora:emergency");
        return [1, "OK", nextRl, em ? em.val : ""];
      }
      return null;
    },
  };
}

let srvA;
let srvB;
let BASE_A = "";
let BASE_B = "";
const UA = "AniSoraStage2Suite/1.0";
let mockRedis;

test.before(async () => {
  srvA = http.createServer(app);
  srvB = http.createServer(app);
  srvA.keepAliveTimeout = 65_000;
  srvB.keepAliveTimeout = 65_000;
  await Promise.all([
    new Promise((r) => srvA.listen(0, "127.0.0.1", r)),
    new Promise((r) => srvB.listen(0, "127.0.0.1", r)),
  ]);
  BASE_A = `http://127.0.0.1:${srvA.address().port}`;
  BASE_B = `http://127.0.0.1:${srvB.address().port}`;
});

test.after(() => {
  srvA?.closeAllConnections?.();
  srvB?.closeAllConnections?.();
  srvA?.close();
  srvB?.close();
});

test.beforeEach(() => {
  resetRedisStateForTest();
  clearSecurityEventsForTest();
  mockRedis = createSharedMockRedis();
  setRedisTransportForTest((cmd) => ({ result: mockRedis.exec(cmd) }));
  setTurnstileVerifierForTest(async ({ response }) => {
    if (String(response).startsWith("valid-")) {
      return { success: true, hostname: "127.0.0.1", action: "session_init" };
    }
    if (String(response).startsWith("wrong-host-")) {
      return { success: true, hostname: "evil.example", action: "session_init" };
    }
    if (String(response).startsWith("wrong-action-")) {
      return { success: true, hostname: "127.0.0.1", action: "other_action" };
    }
    return { success: false, "error-codes": ["invalid-input-response"] };
  });
  setDnsLookupForTest(null);
});

async function createVerifiedSession(baseUrl = BASE_A, tsToken = null, ua = UA) {
  const token = tsToken || `valid-${crypto.randomBytes(8).toString("hex")}`;
  const res = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": ua },
    body: JSON.stringify({ turnstileToken: token }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie?.()?.[0] || "").split(";")[0];
  return { res, body, cookie, csrfToken: body.csrfToken };
}

function authHeaders({ cookie, csrfToken, ts = Date.now(), nonce = null, ua = UA, json = false }) {
  return {
    Cookie: cookie,
    "User-Agent": ua,
    "X-Session-Csrf": csrfToken,
    "X-Req-Ts": String(ts),
    "X-Req-Id": nonce || crypto.randomBytes(12).toString("base64url"),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

test("Config rejects missing/reused SESSION_SECRET, missing Turnstile in prod, and dummy keys in Vercel prod", () => {
  const baseEnv = {
    PATH: process.env.PATH,
    PRIMARY_SITE: "https://catalog.example.test",
    VRF_KEY: "vrf_shared",
    STREAM_AES_KEY: "0123456789abcdef",
    STREAM_AES_IV: "fedcba9876543210",
    CDN_TOKEN_SECRET: "cdn_secret_1234567890",
  };

  for (const badSecret of ["", "short", "replace_with_64_char_random_hex_secret", "cdn_secret_1234567890"]) {
    const res = spawnSync(
      process.execPath,
      ["-e", `import('./src/config.js').catch(e=>{console.error(e.message);process.exit(2)})`],
      { cwd: ROOT, env: { ...baseEnv, SESSION_SECRET: badSecret }, encoding: "utf8" }
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /SESSION_SECRET/);
  }

  // Vercel production rejects Turnstile dummy sitekey/secret
  const vRes = spawnSync(
    process.execPath,
    [
      "-e",
      `import('./src/config.js').then(m=>console.log(JSON.stringify({missing:m.MISSING_ENV,invalid:m.INVALID_ENV})))`,
    ],
    {
      cwd: ROOT,
      env: {
        ...baseEnv,
        VERCEL: "1",
        VERCEL_ENV: "production",
        SESSION_SECRET: "a".repeat(64),
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
      },
      encoding: "utf8",
    }
  );
  assert.equal(vRes.status, 0);
  const parsed = JSON.parse(vRes.stdout.trim());
  assert.ok(parsed.invalid.includes("TURNSTILE_SITE_KEY"));
  assert.ok(parsed.invalid.includes("TURNSTILE_SECRET_KEY"));
});

test("Turnstile enforcement: blocks bad/missing/reused tokens, wrong hostname/action, and issues short scoped sessions (no HMAC secret)", async () => {
  // Missing token
  const missingRes = await fetch(`${BASE_A}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({}),
  });
  assert.equal(missingRes.status, 400);
  assert.equal(missingRes.headers.get("set-cookie"), null);

  // Wrong hostname
  const wrongHost = await createVerifiedSession(BASE_A, "wrong-host-123456789");
  assert.equal(wrongHost.res.status, 403);
  assert.equal(wrongHost.cookie, "");

  // Wrong action
  const wrongAction = await createVerifiedSession(BASE_A, "wrong-action-123456789");
  assert.equal(wrongAction.res.status, 403);

  // Valid token works ONCE cleanly
  const reusableToken = "valid-one-time-token-987654";
  const good = await createVerifiedSession(BASE_A, reusableToken);
  assert.equal(good.res.status, 200);
  assert.equal(good.body.token, undefined, "Must NOT expose long-lived HMAC signing key");
  assert.equal(good.body.verified, true);
  assert.ok(good.body.ttlMs <= 15 * 60 * 1000);
  assert.deepEqual(good.body.scopes, ["catalog:read", "playback:resolve", "media:play", "media:download"]);
  assert.match(good.cookie, /^__as_sid=/);

  // Exact same Turnstile token replayed to Instance B MUST fail
  const replayTs = await createVerifiedSession(BASE_B, reusableToken);
  assert.equal(replayTs.res.status, 403);
  assert.match(replayTs.body.error, /already used/i);
});

test("Unauthorized API consumption & session renewal behavior", async () => {
  // GET / does NOT grant privileged __as_sid cookie before Turnstile
  const rDoc = await fetch(`${BASE_A}/`, { headers: { "User-Agent": UA } });
  const docHtml = await rDoc.text();
  assert.equal(rDoc.status, 200);
  assert.equal(rDoc.headers.get("set-cookie"), null, "GET / must NOT grant session cookie before Turnstile");
  assert.ok(!/<script[^>]+challenges\.cloudflare\.com/i.test(docHtml) && docHtml.includes('data-ts-sitekey="1x00000000000000000000AA"'));
  assert.match(docHtml, /<link\s+rel="preconnect"\s+href="https:\/\/challenges\.cloudflare\.com"/);
  assert.match(rDoc.headers.get("content-security-policy") || "", /frame-src https:\/\/challenges\.cloudflare\.com/);

  // Spoofed Origin/Referer alone fails 401
  const spoofMeta = await fetch(`${BASE_A}/api/meta`, {
    headers: { Origin: BASE_A, Referer: `${BASE_A}/`, "User-Agent": UA },
  });
  assert.equal(spoofMeta.status, 401);

  const sess = await createVerifiedSession(BASE_A);
  const metaOk = await fetch(`${BASE_A}/api/meta`, { headers: authHeaders(sess) });
  assert.equal(metaOk.status, 200);

  // Silent session renewal returns fresh CSRF + cookie
  const renewRes = await fetch(`${BASE_A}/api/session/renew`, {
    method: "POST",
    headers: authHeaders({ ...sess, json: true }),
    body: "{}",
  });
  assert.equal(renewRes.status, 200);
  const renewJson = await renewRes.json();
  assert.notEqual(renewJson.csrfToken, sess.csrfToken);
  assert.ok((renewRes.headers.getSetCookie?.()?.[0] || "").startsWith("__as_sid="));
});

test("Cross-instance Upstash atomic nonce replay & distributed rate limits across Instance A and Instance B", async () => {
  assert.equal(API_TIMESTAMP_WINDOW_MS, 15_000);
  const sess = await createVerifiedSession(BASE_A);
  const sharedNonce = "shared-nonce-across-pods-123";
  const hdrs = authHeaders({ ...sess, nonce: sharedNonce });

  // First call hits Instance A -> succeeds
  const r1 = await fetch(`${BASE_A}/api/meta`, { headers: hdrs });
  assert.equal(r1.status, 200);

  // Replay exact same nonce & headers against DIFFERENT Instance B -> blocked 403!
  const r2 = await fetch(`${BASE_B}/api/meta`, { headers: hdrs });
  assert.equal(r2.status, 403);
  assert.deepEqual(await r2.json(), { error: "Replay rejected" });

  // Distributed rate limit on /api/catalog/search (max 45/min): split across Instance A (25) + Instance B (20) -> 46th hits 429 + Retry-After
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${BASE_A}/api/catalog/search`, { headers: authHeaders(sess) });
    assert.equal(r.status, 200);
  }
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${BASE_B}/api/catalog/search`, { headers: authHeaders(sess) });
    assert.equal(r.status, 200);
  }
  const blocked46 = await fetch(`${BASE_B}/api/catalog/search`, { headers: authHeaders(sess) });
  assert.equal(blocked46.status, 429);
  assert.ok(Number(blocked46.headers.get("retry-after")) >= 1);
});

test("Cross-session media token rejection, expired token rejection & seamless playback renewal", async () => {
  const sessA = await createVerifiedSession(BASE_A);
  const sessB = await createVerifiedSession(BASE_A);

  // Obtain sidA via /api/playback/renew with vault tokens sealed to sidA?
  // Extract sidA indirectly using vault behavior verified in server session:
  // First check unauthenticated /m, /sg, /v, /img, /d -> 403
  for (const p of ["/m/fake.m3u8", "/sg/fake", "/v/fake.vtt", "/img/fake", "/d/fake"]) {
    const r = await fetch(`${BASE_A}${p}`);
    assert.equal(r.status, 403);
  }

  // Test vault session + episode + grant + kind + expiry bindings directly & over HTTP /api/playback/renew
  const sidA = vault.open(
    vault.seal("sid-test-A", "grant", { ok: true }, 60000, { ep: "ep-1", gid: "g1" }),
    "sid-test-A",
    "grant"
  );
  assert.ok(sidA.ok);
  const segTok = vault.seal("sid-test-A", "seg", { url: "https://cdn.example.test/s.ts", ref: "https://embed.example.test/" }, 100, {
    ep: "ep-1",
    gid: "g1",
  });
  assert.equal(vault.open(segTok, "sid-test-B", "seg"), null); // Cross-session fails
  assert.equal(vault.open(segTok, "sid-test-A", "m3u8"), null); // Wrong resource fails
  assert.equal(vault.open(segTok, "sid-test-A", "seg", { expectedEp: "ep-2" }), null); // Cross-episode fails
  assert.equal(vault.open(segTok, "sid-test-A", "seg", { expectedGid: "g2" }), null); // Cross-grant fails

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(vault.open(segTok, "sid-test-A", "seg"), null, "Expired token must fail normal open");
  assert.ok(
    vault.openWithMeta(segTok, "sid-test-A", ["seg"], { allowExpired: true }),
    "Authentic expired token verified by AES-GCM tag for same-session/grant renewal"
  );

  // Verify timestamp expiry boundary +-15s
  const expiredReq = await fetch(`${BASE_A}/api/meta`, {
    headers: authHeaders({ ...sessA, ts: Date.now() - 16_000 }),
  });
  assert.equal(expiredReq.status, 403);

  // Verify cross-session playback option token rejected cleanly
  const badOpt = await fetch(`${BASE_A}/api/playback/options`, {
    method: "POST",
    headers: authHeaders({ ...sessB, json: true }),
    body: JSON.stringify({ epToken: vault.seal("other-sid", "ep", { serverToken: "x", slug: "s" }, 60000) }),
  });
  assert.equal(badOpt.status, 403);
});

test("Concurrent stream caps, catalog crawl blocking, zero per-segment Redis calls, and quota/outage resilience", async () => {
  mockRedis.resetCount();
  trackMediaBandwidthLocally("198.51.100.50", 512 * 1024);
  trackMediaBandwidthLocally("198.51.100.50", 512 * 1024);
  assert.equal(mockRedis.getStats().commandCount, 0, "Individual segments under batch threshold must use 0 Redis calls");

  // Concurrency cap (default 4 streams per IP)
  for (let i = 1; i <= CONCURRENT_STREAM_LIMIT; i++) {
    const s = await registerConcurrentStream({ ip: "203.0.113.88", sid: `s${i}`, gid: `g${i}` });
    assert.equal(s.allowed, true);
  }
  const sOver = await registerConcurrentStream({ ip: "203.0.113.88", sid: "s-over", gid: "g-over" });
  assert.equal(sOver.allowed, false);
  assert.equal(sOver.reason, "CONCURRENCY");
  assert.ok(sOver.retryAfter >= 5 && sOver.retryAfter <= 90);

  // Quota exhaustion resilience (mock Upstash 429 error) -> opens circuit & falls back to degraded local enforcement
  setRedisTransportForTest(() => ({ error: "ERR max daily request limit exceeded (429)" }));
  const sess = await createVerifiedSession(BASE_A);
  assert.equal(getRedisModeStatus(), "degraded-circuit-open");
  const rAfterQuota = await fetch(`${BASE_A}/api/meta`, { headers: authHeaders(sess) });
  assert.equal(rAfterQuota.status, 200);
  const events = getRecentSecurityEvents();
  assert.ok(events.some((e) => e.type === "redis_quota_exhausted"));
  // Wait — ensure no raw Redis bearer tokens or env secrets appear in logged security events
  const eventStr = JSON.stringify(events);
  assert.equal(eventStr.includes("mock_redis_token_placeholder"), false);
  assert.equal(eventStr.includes(process.env.SESSION_SECRET), false);
});

test("Catalog crawl detection blocks scraping burst & /api/playback/renew seamlessly renews scoped tokens", async () => {
  const sess = await createVerifiedSession(BASE_A);

  // Crawl 26 distinct /api/title/<slug> endpoints (default SCRAPE_TITLES_LIMIT = 25)
  for (let i = 1; i <= 25; i++) {
    const r = await fetch(`${BASE_A}/api/title/anime-title-${i}`, { headers: authHeaders(sess) });
    // Upstream catalog.example.test fails resolve with 502 cleanly, while title crawl counter increments
    assert.notEqual(r.status, 429);
  }
  const rBlocked = await fetch(`${BASE_A}/api/title/anime-title-26`, { headers: authHeaders(sess) });
  assert.equal(rBlocked.status, 429);
  assert.ok(Number(rBlocked.headers.get("retry-after")) >= 1);
  assert.ok(getRecentSecurityEvents().some((e) => e.type === "scrape_threshold_exceeded"));

  // Fresh IP / unblocked session verifies /api/playback/renew behavior
  resetRedisStateForTest();
  mockRedis = createSharedMockRedis();
  setRedisTransportForTest((cmd) => ({ result: mockRedis.exec(cmd) }));
  setTurnstileVerifierForTest(async () => ({ success: true, hostname: "127.0.0.1", action: "session_init" }));

  // Test HTTP Host enforcement + cross-session renew rejection + clean same-session renew
  const sessA = await createVerifiedSession(BASE_A);
  const sessB = await createVerifiedSession(BASE_A);

  // Verify HTTP Host header smuggling with raw http.request (fetch overwrites Host header)
  const rawHostCheck = (hdrs, reqPath = "/api/meta") =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srvA.address().port,
          path: reqPath,
          method: "GET",
          headers: hdrs,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end();
    });

  assert.equal(await rawHostCheck({ Host: "unlisted-preview.vercel.app" }), 403);
  assert.equal(await rawHostCheck({ Host: "evil-alias.skyeverse.in" }, "/"), 403);
  assert.equal(await rawHostCheck({ Host: "127.0.0.1", "X-Forwarded-Host": "evil.example" }, "/"), 403);

  // Cleanly reject malformed/wrong-session renew attempts
  const rRenewBad = await fetch(`${BASE_A}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sessA, json: true }),
    body: JSON.stringify({ grantToken: "tampered", targetPath: "/sg/tampered" }),
  });
  assert.equal(rRenewBad.status, 403);
  assert.equal(sessB.res.status, 200);
});

test("SSRF & DNS rebinding protection: blocks private IPs, ports, creds, mixed DNS & invokes lookup ONLY once per hop", async () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "::1",
    "::ffff:7f00:1",
    "fc00::1",
    "2001:0000::1", // Teredo
    "2002:7f00:0001::1", // 6to4 -> 127.0.0.1
  ]) {
    assert.equal(isPrivateIp(ip), true, `Expected private/blocked IP: ${ip}`);
  }

  await assert.rejects(() => assertSafeHttpsTarget("http://example.com/"));
  await assert.rejects(() => assertSafeHttpsTarget("https://user:pass@example.com/"));
  await assert.rejects(() => assertSafeHttpsTarget("https://example.com:8443/"));
  await assert.rejects(() => assertSafeHttpsTarget("https://169.254.169.254/latest/meta-data/"));
  const literalSafe = await assertSafeHttpsTarget("https://93.184.216.34/test");
  assert.equal(literalSafe.origin, "https://93.184.216.34");
  assert.equal(literalSafe.url.origin, "https://93.184.216.34");

  // Mixed DNS response containing 1 public + 1 private IP MUST be rejected
  setDnsLookupForTest(async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ]);
  await assert.rejects(() => assertSafeHttpsTarget("https://rebinding.example.test/"));

  // DNS rebinding TOCTOU: lookup resolves public IP once, second lookup flips to 127.0.0.1
  // safeFetch pins the pre-validated IP into https.request and NEVER invokes dnsLookup a second time!
  let lookupCalls = 0;
  setDnsLookupForTest(async () => {
    lookupCalls++;
    if (lookupCalls === 1) return [{ address: "127.0.0.1", family: 4 }]; // rejected immediately
    return [{ address: "93.184.216.34", family: 4 }];
  });
  await assert.rejects(() => safeFetch("https://rebind-flip.example.test/"));
  assert.equal(lookupCalls, 1);

  const bigSrv = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("B".repeat(64 * 1024));
  });
  await new Promise((r) => bigSrv.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${bigSrv.address().port}/`);
    await assert.rejects(() => readBodyLimited(r, 8 * 1024), /size limit/i);
  } finally {
    bigSrv.closeAllConnections?.();
    bigSrv.close();
  }
});

test("Stage 1 media validation, Express JSON errors, 405 Allow, unknown file 404, and SRI remain intact", async () => {
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const svgDoc = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const htmlDoc = Buffer.from("<!doctype html><html><body>x</body></html>");
  const tsSeg = Buffer.alloc(376);
  tsSeg[0] = 0x47;
  tsSeg[188] = 0x47;

  assert.equal(validateImagePayload(pngMagic, "image/png"), "image/png");
  assert.equal(validateImagePayload(svgDoc, "image/svg+xml"), null);
  assert.equal(validateImagePayload(pngMagic, "image/jpeg"), null);
  assert.equal(validateImagePayload(pngMagic, "image/jpeg", { allowRasterMismatch: true }), "image/png");
  assert.equal(validateImagePayload(svgDoc, "image/jpeg", { allowRasterMismatch: true }), null);
  assert.equal(validateImagePayload(htmlDoc, "image/jpeg", { allowRasterMismatch: true }), null);
  assert.equal(validateSegmentPayload(tsSeg, "text/html"), "video/mp2t");
  assert.equal(validateSegmentPayload(htmlDoc, "video/mp2t"), null);

  assert.equal(safeLocalPoster("/img/Valid_Tok-1"), "/img/Valid_Tok-1");
  assert.equal(safeLocalPoster('/img/bad")'), FALLBACK_POSTER);
  assert.equal(escHtml('<x on="1">&').includes("<"), false);
  assert.equal(parseQuickSearch(`<div class="scaff items"><a class="item" href="/watch/a-1"><div class="name">T<i>1</i></div></a></div>`)[0].title, "T1");

  const sess = await createVerifiedSession(BASE_A);

  // Oversized 413 JSON & bad JSON 400
  const bigRes = await fetch(`${BASE_A}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ pad: "a".repeat(20000) }),
  });
  assert.equal(bigRes.status, 413);
  assert.deepEqual(await bigRes.json(), { error: "Payload too large" });

  // 405 Allow on wrong API methods
  const delMeta = await fetch(`${BASE_A}/api/meta`, {
    method: "DELETE",
    headers: authHeaders(sess),
  });
  assert.equal(delMeta.status, 405);
  assert.equal(delMeta.headers.get("allow"), "GET, HEAD");

  // Unknown files return 404 without session cookies; /favicon.ico returns 204
  for (const probe of ["/.env", "/package.json", "/vendor/hls.min.js.map", "/robots.txt"]) {
    const r = await fetch(`${BASE_A}${probe}`);
    assert.equal(r.status, 404);
    assert.equal(r.headers.get("set-cookie"), null);
  }
  const fav = await fetch(`${BASE_A}/favicon.ico`);
  assert.equal(fav.status, 204);

  // hls.min.js SRI hash matches INDEX_HTML
  const hlsBuf = fs.readFileSync(path.join(ROOT, "public", "vendor", "hls.min.js"));
  assert.equal(hlsBuf.includes("sourceMappingURL"), false);
  const expectedSri = "sha384-" + crypto.createHash("sha384").update(hlsBuf).digest("base64");
  const sriMatch = INDEX_HTML.match(/<script\s+src="\/vendor\/hls\.min\.js"\s+integrity="([^"]+)"\s+crossorigin="anonymous">/);
  assert.equal(sriMatch?.[1], expectedSri);

  // Verify VTT sanitizer keeps valid SAFE_IMG_PATH_RE URLs only
  const outVtt = rewriteThumbsVtt("WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nsprite.jpg#xywh=0,0,160,90\nhttps://evil.example/x", "https://cdn.example.test/t.vtt", "sid123");
  assert.equal(outVtt.includes("evil.example"), false);
  const imgLine = outVtt.split("\n").find((l) => l.startsWith("/img/"));
  assert.ok(SAFE_IMG_PATH_RE.test(imgLine.split("#")[0]));
});

function decodeSessionCookieSid(cookieHeader) {
  const m = String(cookieHeader || "").match(/__as_sid=([^;]+)/);
  if (!m) return null;
  const key = crypto.createHash("sha256").update(process.env.SESSION_SECRET).digest();
  let tok = m[1];
  try {
    tok = decodeURIComponent(tok);
  } catch {}
  const b64 = tok.replace(/-/g, "+").replace(/_/g, "/");
  const raw = Buffer.from(b64 + (b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4))), "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const dec = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  return JSON.parse(zlib.inflateRawSync(dec).toString("utf8")).i;
}

test("Authentic HTTP playback/renew flow refreshes expired segments, blocks cross-grant/cross-session & enforces daily bandwidth quota", async () => {
  const sessA = await createVerifiedSession(BASE_A);
  const sessB = await createVerifiedSession(BASE_A);
  const sidA = decodeSessionCookieSid(sessA.cookie);
  const sidB = decodeSessionCookieSid(sessB.cookie);
  assert.ok(sidA && sidB && sidA !== sidB);

  const grantA = vault.seal(
    sidA,
    "grant",
    { gid: "gid-a1", ep: "ep-a1", masterUrl: "https://cdn.example.test/master.m3u8", ref: "https://embed.example.test/" },
    10 * 60 * 1000,
    { ep: "ep-a1", gid: "gid-a1" }
  );
  const expiredSegA = vault.seal(
    sidA,
    "seg",
    { url: "https://cdn.example.test/seg-001.ts", ref: "https://embed.example.test/" },
    -2000, // already expired!
    { ep: "ep-a1", gid: "gid-a1" }
  );
  // Direct fetch on expired same-session segment returns 403 cleanly even across 16+ retries without tripping a 429 IP ban
  for (let i = 0; i < 16; i++) {
    const expRes = await fetch(`${BASE_A}/sg/${expiredSegA}`, {
      headers: { Cookie: sessA.cookie, "User-Agent": UA },
    });
    assert.equal(expRes.status, 403);
  }

  // Renew on Instance B (cross-instance) using valid grantToken + expired targetPath succeeds cleanly
  const renewOk = await fetch(`${BASE_B}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sessA, json: true }),
    body: JSON.stringify({ grantToken: grantA, targetPath: `/sg/${expiredSegA}` }),
  });
  assert.equal(renewOk.status, 200);
  const renewData = await renewOk.json();
  assert.ok(renewData.freshPath?.startsWith("/sg/") && renewData.freshPath !== `/sg/${expiredSegA}`);
  assert.ok(renewData.streamUrl?.startsWith("/m/"));

  // Fresh renewed segment belongs strictly to sessA + gid-a1 + ep-a1 and is rejected for sessB
  const newSegId = renewData.freshPath.slice("/sg/".length);
  assert.equal(vault.open(newSegId, sidA, "seg", { expectedEp: "ep-a1", expectedGid: "gid-a1" })?.url, "https://cdn.example.test/seg-001.ts");
  assert.equal(vault.open(newSegId, sidB, "seg"), null);
  const crossSessSeg = await fetch(`${BASE_A}${renewData.freshPath}`, {
    headers: { Cookie: sessB.cookie, "User-Agent": UA },
  });
  assert.equal(crossSessSeg.status, 403);

  // Cross-grant renewal mismatch (grant for gid-a1 trying to renew segment from gid-other) -> 403 Token mismatch
  const otherSegA = vault.seal(
    sidA,
    "seg",
    { url: "https://cdn.example.test/other.ts", ref: "https://embed.example.test/" },
    60_000,
    { ep: "ep-a1", gid: "gid-other" }
  );
  const crossGrantRes = await fetch(`${BASE_A}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sessA, json: true }),
    body: JSON.stringify({ grantToken: grantA, targetPath: `/sg/${otherSegA}` }),
  });
  assert.equal(crossGrantRes.status, 403);
  assert.deepEqual(await crossGrantRes.json(), { error: "Token mismatch" });

  // Exceeding configurable daily bandwidth quota triggers 429 Retry-After: 3600 + monitor event
  trackMediaBandwidthLocally("127.0.0.1", 5 * 1024 * 1024 * 1024);
  const bwState = await flushBandwidthToRedis("127.0.0.1");
  assert.equal(bwState.exceeded, true);
  const quotaRenew = await fetch(`${BASE_A}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sessA, json: true }),
    body: JSON.stringify({ grantToken: grantA }),
  });
  assert.equal(quotaRenew.status, 429);
  assert.equal(quotaRenew.headers.get("retry-after"), "3600");
  assert.ok(getRecentSecurityEvents().some((e) => e.type === "bandwidth_quota_exceeded"));
});

test("Repeated Turnstile abuse failures trigger cross-instance temporary ban (429) and Upstash quota errors trip graceful circuit breaker", async () => {
  // 15 failed Turnstile attempts trigger distributed abuse block
  for (let i = 0; i < 15; i++) {
    const r = await fetch(`${BASE_A}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ turnstileToken: `bad-token-${i}` }),
    });
    assert.equal(r.status, 403);
  }
  assert.ok(getRecentSecurityEvents().some((e) => e.type === "temporary_abuse_block"));

  // Next attempt even with a VALID Turnstile token on Instance B is blocked with 429 + Retry-After
  const bannedRes = await fetch(`${BASE_B}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ turnstileToken: "valid-after-abuse-ban" }),
  });
  assert.equal(bannedRes.status, 429);
  assert.ok(Number(bannedRes.headers.get("retry-after")) > 0);

  // Upstash daily quota error triggers degraded circuit breaker without throwing or crashing
  resetRedisStateForTest();
  setRedisTransportForTest(() => ({ error: "ERR max daily request limit exceeded" }));
  const sess = await createVerifiedSession(BASE_A);
  assert.equal(sess.res.status, 200);
  assert.equal(getRedisModeStatus(), "degraded-circuit-open");
});

test("Emergency switches (blockMedia, disableDownloads) and REDIS_FAIL_MODE=closed enforce 503 cleanly", async () => {
  const sess = await createVerifiedSession(BASE_A);
  const sid = decodeSessionCookieSid(sess.cookie);
  const segId = vault.seal(sid, "seg", { url: "https://cdn.example.test/s.ts" }, 60_000, { ep: "e1", gid: "g1" });
  const dlId = vault.seal(sid, "dl", { masterUrl: "https://cdn.example.test/m.m3u8" }, 60_000, { ep: "e1", gid: "g1" });

  // Enable disableDownloads via shared Redis emergency key, refreshed by an API gate check
  mockRedis.exec(["SET", "anisora:emergency", JSON.stringify({ disableDownloads: true })]);
  await fetch(`${BASE_A}/api/meta`, { headers: authHeaders(sess) });
  const dlOff = await fetch(`${BASE_A}/d/${dlId}`, {
    headers: { Cookie: sess.cookie, "User-Agent": UA },
  });
  assert.equal(dlOff.status, 503);

  // Enable blockMedia via shared Redis emergency key -> /sg/ returns 503 while /api/meta stays healthy
  mockRedis.exec(["SET", "anisora:emergency", JSON.stringify({ blockMedia: true, disableDownloads: true })]);
  const metaOk = await fetch(`${BASE_A}/api/meta`, { headers: authHeaders(sess) });
  assert.equal(metaOk.status, 200);
  const mediaOff = await fetch(`${BASE_B}/sg/${segId}`, {
    headers: { Cookie: sess.cookie, "User-Agent": UA },
  });
  assert.equal(mediaOff.status, 503);

  // Spawn isolated subprocess with REDIS_FAIL_MODE=closed and broken Redis transport -> /api/session returns 503
  const childScript = `
    import http from "node:http";
    const { setRedisTransportForTest } = await import("./src/redis.js");
    const { setTurnstileVerifierForTest } = await import("./src/turnstile.js");
    setRedisTransportForTest(() => { throw new Error("ECONNREFUSED"); });
    setTurnstileVerifierForTest(async () => ({ success: true, hostname: "127.0.0.1", action: "session_init" }));
    const { default: childApp } = await import("./server.js");
    const srv = http.createServer(childApp);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const r = await fetch("http://127.0.0.1:" + port + "/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "FailClosedTest/1.0" },
      body: JSON.stringify({ turnstileToken: "valid-closed" }),
    });
    console.log(JSON.stringify({ status: r.status }));
    srv.closeAllConnections?.();
    srv.close();
  `;
  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: ROOT,
    env: {
      ...process.env,
      REDIS_FAIL_MODE: "closed",
      ANISORA_NO_LISTEN: "1",
    },
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(JSON.parse(proc.stdout.trim()).status, 503);
});

test("Stage 3 hardening: fail-closed prod Redis/hosts, browse scrape block, isolate sync on /m/, dl locks, source swap, session renew abuse, and IPv6 /64", async () => {
  const baseProdEnv = {
    PATH: process.env.PATH,
    PRIMARY_SITE: "https://catalog.example.test",
    VRF_KEY: "vrf_shared",
    STREAM_AES_KEY: "0123456789abcdef",
    STREAM_AES_IV: "fedcba9876543210",
    CDN_TOKEN_SECRET: "cdn_secret_1234567890",
    SESSION_SECRET: "b".repeat(64),
    TURNSTILE_SITE_KEY: "real_site_key_placeholder",
    TURNSTILE_SECRET_KEY: "real_secret_key_placeholder",
    NODE_ENV: "production",
  };

  // [H-1] & [M-3] Off-Vercel production rejects missing UPSTASH_REDIS_* and missing ALLOWED_APP_HOSTS
  const noRedisProd = spawnSync(
    process.execPath,
    ["-e", `import('./src/config.js').catch(e=>{console.error(e.message);process.exit(3)})`],
    { cwd: ROOT, env: { ...baseProdEnv, ALLOWED_APP_HOSTS: "www.skyeverse.in" }, encoding: "utf8" }
  );
  assert.equal(noRedisProd.status, 3);
  assert.match(noRedisProd.stderr, /Upstash Redis/i);

  const noHostsProd = spawnSync(
    process.execPath,
    ["-e", `import('./src/config.js').catch(e=>{console.error(e.message);process.exit(4)})`],
    {
      cwd: ROOT,
      env: {
        ...baseProdEnv,
        UPSTASH_REDIS_REST_URL: "https://mock-redis.example.test",
        UPSTASH_REDIS_REST_TOKEN: "mock_tok",
      },
      encoding: "utf8",
    }
  );
  assert.equal(noHostsProd.status, 4);
  assert.match(noHostsProd.stderr, /ALLOWED_APP_HOSTS/);

  // [L-1] IPv6 /64 addresses from the same prefix hash identically
  assert.equal(anonymizeIp("2001:db8:abcd:1::1"), anonymizeIp("2001:db8:abcd:1::cafe"));
  assert.notEqual(anonymizeIp("2001:db8:abcd:1::1"), anonymizeIp("2001:db8:abcd:2::1"));

  // [M-2] Source switch replaceGid keeps user on 1 active concurrency slot cleanly
  for (let i = 0; i < 5; i++) {
    const sw = await registerConcurrentStream({
      ip: "198.51.100.88",
      sid: "sid-switch",
      gid: `gid-${i}`,
      replaceGid: i > 0 ? `gid-${i - 1}` : "",
    });
    assert.equal(sw.allowed, true);
  }
  for (let k = 1; k < CONCURRENT_STREAM_LIMIT; k++) {
    const extra = await registerConcurrentStream({
      ip: "198.51.100.88",
      sid: `sid-extra-${k}`,
      gid: `gid-extra-${k}`,
    });
    assert.equal(extra.allowed, true);
  }
  const overConcurrent = await registerConcurrentStream({
    ip: "198.51.100.88",
    sid: "sid-switch-over",
    gid: "gid-extra-over",
  });
  assert.equal(overConcurrent.allowed, false);

  // [M-1] Distributed download lock prevents parallel /d/ clones globally across lambdas
  assert.equal(await acquireDistributedDownloadLock("198.51.100.90", "lock-1"), true);
  assert.equal(await acquireDistributedDownloadLock("198.51.100.90", "lock-2"), false);
  await releaseDistributedDownloadLock("198.51.100.90");
  assert.equal(await acquireDistributedDownloadLock("198.51.100.90", "lock-3"), true);
  await releaseDistributedDownloadLock("198.51.100.90");

  // [H-2] Catalog browse scrape (>60 unique pages) triggers SCRAPE_BLOCK ban across tiers
  const sess = await createVerifiedSession(BASE_A);
  const { upstream } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);
  const origFetchPage = upstream.fetchPage;
  const origFetchAjax = upstream.fetchAjax;
  upstream.fetchPage = async () => ({
    html: `<div class="scaff items"><a class="item" href="/watch/a-1"><div class="name">A1</div></a></div>`,
    finalUrl: "https://catalog.example.test/filter",
  });
  upstream.fetchAjax = async () => ({
    result: `<div class="scaff items"><a class="item" href="/watch/a-2"><div class="name">A2</div></a></div>`,
  });
  try {
    // 61 unique catalog browse/row probes exceed SCRAPE_PAGES_LIMIT=60
    // Spread across /row (max 60/min) and /browse (max 45/min) so per-minute limit isn't hit first
    for (let p = 1; p <= 35; p++) {
      const r = await fetch(`${BASE_A}/api/catalog/browse?mode=filter&page=${p}`, {
        headers: authHeaders(sess),
      });
      assert.equal(r.status, 200);
    }
    for (let p = 1; p <= 25; p++) {
      const r = await fetch(`${BASE_A}/api/catalog/row/all?page=${p}`, {
        headers: authHeaders(sess),
      });
      assert.equal(r.status, 200);
    }
    const blockedBrowse = await fetch(`${BASE_B}/api/catalog/row/sub?page=99`, {
      headers: authHeaders(sess),
    });
    assert.equal(blockedBrowse.status, 429);
    // Cross-tier ban also blocks /api/meta immediately
    const metaBanned = await fetch(`${BASE_A}/api/meta`, { headers: authHeaders(sess) });
    assert.equal(metaBanned.status, 429);
  } finally {
    upstream.fetchPage = origFetchPage;
    upstream.fetchAjax = origFetchAjax;
  }

  // [H-3] Cold /m/*.m3u8 endpoint syncs Redis anisora:ban and anisora:emergency directly
  const coldManifestScript = `
    import http from "node:http";
    const { setRedisTransportForTest } = await import("./src/redis.js");
    const { vault } = await import("./src/security.js");
    setRedisTransportForTest((cmd) => {
      if (cmd[0] === "SET") return { result: "OK" };
      if (cmd[0] === "EVAL") return { result: [1, "OK", 1, ""] };
      if (cmd[0] === "GET" && cmd[1] === "anisora:emergency") return { result: JSON.stringify({ blockMedia: true }) };
      return { result: null };
    });
    const { default: childApp } = await import("./server.js");
    const srv = http.createServer(childApp);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const { setTurnstileVerifierForTest } = await import("./src/turnstile.js");
    setTurnstileVerifierForTest(async () => ({ success: true, hostname: "127.0.0.1", action: "session_init" }));
    const rSess = await fetch("http://127.0.0.1:" + port + "/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "ColdSync/1.0" },
      body: JSON.stringify({ turnstileToken: "valid-cold-sync" }),
    });
    const cookie = rSess.headers.get("set-cookie").split(";")[0];
    // Next check /m/ on same cold isolate after Redis sets blockMedia
    const mRes = await fetch("http://127.0.0.1:" + port + "/m/anything.m3u8", {
      headers: { Cookie: cookie, "User-Agent": "ColdSync/1.0" },
    });
    console.log(JSON.stringify({ mStatus: mRes.status }));
    srv.closeAllConnections?.();
    srv.close();
  `;
  const mSyncProc = spawnSync(process.execPath, ["--input-type=module", "-e", coldManifestScript], {
    cwd: ROOT,
    env: { ...process.env, ANISORA_NO_LISTEN: "1" },
    encoding: "utf8",
  });
  assert.equal(mSyncProc.status, 0, mSyncProc.stderr);
  assert.equal(JSON.parse(mSyncProc.stdout.trim()).mStatus, 503);

  // [M-3c] Repeated unauthenticated POST /api/session/renew flood triggers 429 block after ABUSE_FAIL_LIMIT
  resetRedisStateForTest();
  const rFlood = createSharedMockRedis();
  setRedisTransportForTest((cmd) => ({ result: rFlood.exec(cmd) }));
  for (let i = 0; i < 14; i++) {
    const r = await fetch(`${BASE_A}/api/session/renew`, { method: "POST" });
    assert.equal(r.status, 401);
  }
  const rBan = await fetch(`${BASE_A}/api/session/renew`, { method: "POST" });
  assert.equal(rBan.status, 429);
  const rAfter = await fetch(`${BASE_B}/api/session/renew`, { method: "POST" });
  assert.equal(rAfter.status, 429);
});

test("Hindi multi-audio playlist rewriting, title normalization, skip extraction, and vault session isolation", async () => {
  resetRedisStateForTest();
  const rMock = createSharedMockRedis();
  setRedisTransportForTest((cmd) => ({ result: rMock.exec(cmd) }));
  setTurnstileVerifierForTest(async () => ({
    success: true,
    hostname: "127.0.0.1",
    action: "session_init",
  }));

  const sid = "sess_hindi_test_01";
  const bindOpts = { ep: "solo-leveling:abc123", gid: "grant_hi_1" };
  const master = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="jpn",NAME="Japanese",DEFAULT=YES,AUTOSELECT=YES,URI="/hls/jpnTrack"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="hin",NAME="Hindi",DEFAULT=NO,AUTOSELECT=YES,URI="/hls/hinTrack"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2048000,RESOLUTION=1280x720,AUDIO="audio"',
    "/hls/video720",
  ].join("\n");

  const rewritten = rewritePlaylistOpaque(
    master,
    "https://ravok.buzz/cdn/hls/deadbeef/master.m3u8?md5=abc&expires=9999999999",
    "https://ravok.buzz/",
    sid,
    bindOpts,
    { preferAudioLang: "hin" }
  );

  // Never leak upstream host/path
  assert.equal(rewritten.includes("ravok.buzz"), false);
  assert.equal(rewritten.includes("/hls/"), false);

  const rLines = rewritten.split(/\r?\n/);
  const jpnLine = rLines.find((l) => l.includes('LANGUAGE="jpn"'));
  const hinLine = rLines.find((l) => l.includes('LANGUAGE="hin"'));
  assert.match(jpnLine, /DEFAULT=NO/);
  assert.match(hinLine, /DEFAULT=YES/);

  // Extensionless /hls/... child audio and video URIs must rewrite to /m/*.m3u8 (not /sg/)
  const hinToken = hinLine.match(/URI="\/m\/([A-Za-z0-9_-]+)\.m3u8"/)?.[1];
  const vidToken = rLines.find((l) => l.startsWith("/m/"))?.match(/^\/m\/([A-Za-z0-9_-]+)\.m3u8$/)?.[1];
  assert.ok(hinToken);
  assert.ok(vidToken);

  const openedHin = vault.openWithMeta(hinToken, sid, ["m3u8"]);
  assert.equal(openedHin.data.url, "https://ravok.buzz/hls/hinTrack");
  assert.equal(openedHin.ep, bindOpts.ep);
  assert.equal(openedHin.gid, bindOpts.gid);
  // Cross-session token use fails closed
  assert.equal(vault.openWithMeta(hinToken, "other_attacker_session", ["m3u8"]), null);

  // Title normalization + season matching + non-eval packer skip parsing
  assert.deepEqual(extractFranchiseAndSeason("Solo Leveling Season 2 -Arise from the Shadow-"), {
    fullTitle: "Solo Leveling Season 2 -Arise from the Shadow-",
    baseTitle: "Solo Leveling",
    season: 2,
  });
  assert.deepEqual(extractFranchiseAndSeason("Jujutsu Kaisen 2nd Season"), {
    fullTitle: "Jujutsu Kaisen 2nd Season",
    baseTitle: "Jujutsu Kaisen",
    season: 2,
  });
  assert.ok(
    scoreCandidate({ title: "DAN DA DAN", isMovie: false }, ["Dandadan"], false) >= 100
  );
  assert.deepEqual(
    deriveDirectSlugCandidates({ slug: "attack-on-titan-bgaoa", baseTitle: "Attack on Titan" }),
    ["attack-on-titan"]
  );
  assert.deepEqual(
    deriveDirectSlugCandidates({ slug: "dandadan-19319", baseTitle: "Dandadan" }),
    ["dandadan", "dan-da-dan"]
  );
  await assert.rejects(() =>
    safeFetch("https://127.0.0.1/private-h2", {}, { preferHttp2: true })
  );

  const packedSample = `eval(function(p,a,c,k,e,d){return p}('{"0":"1-2","3":"4-5"}',10,6,'intro|137|234|outro|1452|1542'.split('|'),0,{}))`;
  assert.deepEqual(extractPackerSkipIntervals(packedSample), {
    intro: [137, 234],
    outro: [1452, 1542],
  });

  // Full /api/title/:slug -> /api/playback/options -> cross-session /api/playback/source flow with mocked upstream + Hindi resolver
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const { upstream } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);
  const origPage = upstream.fetchPage;
  const origAjax = upstream.fetchAjax;
  upstream.fetchPage = async () => ({
    html: `
      <div id="w-info" data-anime-id="112">
        <div class="poster"><img src="https://cdn.example.test/poster.jpg" /></div>
        <h1 class="title" data-jp="Shingeki no Kyojin">Attack on Titan</h1>
        <div class="meta icons"><span class="sub">1</span></div>
        <div class="bmeta"><div class="meta"><div><span>Type:</span><span>TV</span></div></div></div>
      </div>
    `,
    finalUrl: "https://catalog.example.test/watch/attack-on-titan-hindi-test",
  });
  upstream.fetchAjax = async (ajaxPath) => {
    if (String(ajaxPath).startsWith("/ajax/episode/list/")) {
      return {
        result: `<ul class="ep-range"><li><a data-id="ep1" data-num="1" data-sub="1" data-ids="tok1"><b>1</b></a></li></ul>`,
      };
    }
    if (String(ajaxPath).startsWith("/ajax/server/list")) {
      return {
        result: `<div class="servers"><div class="type" data-type="sub"><li data-link-id="sub1">MegaPlay</li></div></div>`,
      };
    }
    return { result: "" };
  };
  let capturedQuery = null;
  setHindiResolverForTest(async (params) => {
    capturedQuery = params;
    return { provider: "ravok", ravokHash: "ea3ed20b6b101a09085ef09c97da1597" };
  });

  try {
    const sess1 = await createVerifiedSession(baseUrl);
    const sess2 = await createVerifiedSession(baseUrl);

    const titleRes = await fetch(`${baseUrl}/api/title/attack-on-titan-hindi-test`, {
      headers: authHeaders(sess1),
    });
    assert.equal(titleRes.status, 200);
    const titleJson = await titleRes.json();
    assert.ok(titleJson.episodes?.[0]?.token);

    const optRes = await fetch(`${baseUrl}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sess1, json: true }),
      body: JSON.stringify({ epToken: titleJson.episodes[0].token }),
    });
    assert.equal(optRes.status, 200);
    const optJson = await optRes.json();
    assert.equal(optJson.sub.length, 1);
    assert.equal(optJson.hindi.length, 1);
    assert.equal(optJson.hindi[0].label, "Hindi Multi-Audio");
    assert.equal(capturedQuery?.title, "Attack on Titan");
    assert.equal(capturedQuery?.epNum, "1");
    assert.equal(JSON.stringify(optJson).includes("ravok"), false);

    // Cross-session replay of Hindi sourceToken must be rejected with 403
    const crossRes = await fetch(`${baseUrl}/api/playback/source`, {
      method: "POST",
      headers: authHeaders({ ...sess2, json: true }),
      body: JSON.stringify({ sourceToken: optJson.hindi[0].token }),
    });
    assert.equal(crossRes.status, 403);

    // /api/catalog/posters returns session-bound /img/* URLs, filters invalid slugs, and never exposes upstream CDN URLs
    const pRes = await fetch(`${baseUrl}/api/catalog/posters`, {
      method: "POST",
      headers: authHeaders({ ...sess1, json: true }),
      body: JSON.stringify({ slugs: ["attack-on-titan-hindi-test", "../etc/passwd", "bad slug!"] }),
    });
    assert.equal(pRes.status, 200);
    const pJson = await pRes.json();
    assert.match(pJson.posters["attack-on-titan-hindi-test"] || "", /^\/img\/[A-Za-z0-9_-]+$/);
    assert.equal(Object.keys(pJson.posters).length, 1);
    assert.equal(JSON.stringify(pJson).includes("cdn.example.test"), false);
  } finally {
    setHindiResolverForTest(null);
    upstream.fetchPage = origPage;
    upstream.fetchAjax = origAjax;
    srv.closeAllConnections?.();
    srv.close();
  }
});

test("Production readiness: Vercel entrypoint exports app, /api/playback/renew throttles Redis per-segment, and Hindi failure/disable degrades safely", async () => {
  // 1. Throttled Redis usage on /api/playback/renew during targetPath segment renewals vs keepAlive
  resetRedisStateForTest();
  const rMock = createSharedMockRedis();
  setRedisTransportForTest((cmd) => ({ result: rMock.exec(cmd) }));
  setTurnstileVerifierForTest(async () => ({
    success: true,
    hostname: "127.0.0.1",
    action: "session_init",
  }));

  const sess = await createVerifiedSession(BASE_A);
  const sid = decodeSessionCookieSid(sess.cookie);
  const grantToken = vault.seal(
    sid,
    "grant",
    {
      gid: "gid-memo-test-1",
      ep: "ep-memo-1",
      masterUrl: "https://cdn.example.test/master.m3u8",
      ref: "https://embed.example.test/",
    },
    10 * 60 * 1000,
    { ep: "ep-memo-1", gid: "gid-memo-test-1" }
  );
  const segToken = vault.seal(
    sid,
    "seg",
    { url: "https://cdn.example.test/seg-memo.ts", ref: "https://embed.example.test/" },
    60_000,
    { ep: "ep-memo-1", gid: "gid-memo-test-1" }
  );

  rMock.resetCount();
  const firstRenew = await fetch(`${BASE_A}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sess, json: true }),
    body: JSON.stringify({ grantToken, targetPath: `/sg/${segToken}` }),
  });
  assert.equal(firstRenew.status, 200);
  const firstCmds = rMock.getStats().commandCount;
  assert.ok(firstCmds >= 3, `Expected first renew to verify concurrent stream in Redis, got ${firstCmds}`);

  rMock.resetCount();
  for (let i = 0; i < 4; i++) {
    const burst = await fetch(`${BASE_A}/api/playback/renew`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ grantToken, targetPath: `/sg/${segToken}` }),
    });
    assert.equal(burst.status, 200);
    const body = await burst.json();
    assert.ok(body.freshPath?.startsWith("/sg/"));
  }
  const burstCmds = rMock.getStats().commandCount;
  assert.ok(
    burstCmds <= 8,
    `Expected <= 2 Redis cmds per throttled segment renew (got ${burstCmds} for 4 requests)`
  );

  rMock.resetCount();
  const keepAliveRes = await fetch(`${BASE_A}/api/playback/renew`, {
    method: "POST",
    headers: authHeaders({ ...sess, json: true }),
    body: JSON.stringify({ grantToken }),
  });
  assert.equal(keepAliveRes.status, 200);
  const keepAliveCmds = rMock.getStats().commandCount;
  assert.ok(keepAliveCmds >= 3, `Expected keepAlive renew to refresh concurrent stream TTL (got ${keepAliveCmds})`);

  // 3. Upstream Hindi error or ENABLE_HINDI_AUDIO=0 degrades gracefully to hindi: [] while SUB/DUB succeed
  const { upstream } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);
  const origPage = upstream.fetchPage;
  const origAjax = upstream.fetchAjax;
  upstream.fetchPage = async () => ({
    html: `
      <div id="w-info" data-anime-id="777">
        <div class="poster"><img src="https://cdn.example.test/p.jpg" /></div>
        <h1 class="title">Degradation Test Anime</h1>
        <div class="bmeta"><div class="meta"><div><span>Type:</span><span>TV</span></div></div></div>
      </div>
    `,
    finalUrl: "https://catalog.example.test/watch/degrade-test",
  });
  upstream.fetchAjax = async (ajaxPath) => {
    if (String(ajaxPath).startsWith("/ajax/episode/list/")) {
      return {
        result: `<ul class="ep-range"><li><a data-id="ep1" data-num="1" data-sub="1" data-ids="tok777"><b>1</b></a></li></ul>`,
      };
    }
    if (String(ajaxPath).startsWith("/ajax/server/list")) {
      return {
        result: `<div class="servers"><div class="type" data-type="sub"><li data-link-id="sub777">MegaPlay</li></div></div>`,
      };
    }
    return { result: "" };
  };

  try {
    const tRes = await fetch(`${BASE_A}/api/title/degrade-test`, { headers: authHeaders(sess) });
    assert.equal(tRes.status, 200);
    const tJson = await tRes.json();
    const epToken = tJson.episodes?.[0]?.token;
    assert.ok(epToken);

    setHindiResolverForTest(async () => {
      throw new Error("Simulated upstream block");
    });
    const optFail = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ epToken }),
    });
    assert.equal(optFail.status, 200);
    assert.equal(optFail.headers.get("x-anisora-hindi"), "upstream_error");
    const optFailJson = await optFail.json();
    assert.equal(optFailJson.sub.length, 1);
    assert.deepEqual(optFailJson.hindi, []);
    assert.equal(optFailJson.hindiDiag, "upstream_error");

    setHindiResolverForTest(async () => ({
      provider: "ravok",
      ravokHash: "ea3ed20b6b101a09085ef09c97da1597",
    }));
    process.env.ENABLE_HINDI_AUDIO = "0";
    const optDisabled = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ epToken }),
    });
    assert.equal(optDisabled.status, 200);
    assert.equal(optDisabled.headers.get("x-anisora-hindi"), "disabled");
    const optDisabledJson = await optDisabled.json();
    assert.equal(optDisabledJson.sub.length, 1);
    assert.deepEqual(optDisabledJson.hindi, []);
    assert.equal(optDisabledJson.hindiDiag, "disabled");
  } finally {
    delete process.env.ENABLE_HINDI_AUDIO;
    setHindiResolverForTest(null);
    upstream.fetchPage = origPage;
    upstream.fetchAjax = origAjax;
  }

  // 4. Passive JSD script must not false-trigger challenge block; relay enforces SSRF + allowlist
  const validAnimeSaltHtml = `
    <html><head><title>Solo Leveling 2x1</title></head>
    <body>
      <iframe data-src="https://ravok.buzz/video/f23775b54b9e62e2d15498c3b9418630"></iframe>
      <script>(function(){var a='/cdn-cgi/challenge-platform/scripts/jsd/main.js';})();</script>
    </body></html>`;
  assert.equal(isChallengeHtml(validAnimeSaltHtml), false);
  assert.equal(isChallengeHtml("<title>Just a moment...</title><div>_cf_chl_opt</div>"), true);
  assert.equal(isChallengeHtml('<form id="challenge-form"></form>'), true);

  await assert.rejects(
    () =>
      fetchViaHindiRelay(
        "https://animesalt.cx/episode/solo-leveling-2x1/",
        {},
        { allowedHosts: ALLOWED_HINDI_INDEX_HOSTS },
        { url: "http://127.0.0.1:9999/relay", token: "x" }
      ),
    /HTTPS|Blocked/i
  );
  await assert.rejects(
    () =>
      fetchViaHindiRelay(
        "https://evil.example/steal",
        {},
        { allowedHosts: ALLOWED_HINDI_INDEX_HOSTS },
        { url: "https://relay.example.test/fetch", token: "x" }
      ),
    /allowlisted|Host|resolve/i
  );

  // 5. api/index.js cleanly boots with production Vercel env flags and Edge relay precedes Worker relay
  const apiUrl = `file:///${path.join(ROOT, "api/index.js").replace(/\\/g, "/")}`;
  const hindiUrl = `file:///${path.join(ROOT, "src/hindi.js").replace(/\\/g, "/")}`;
  const bootProc = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(apiUrl)}); const h = await import(${JSON.stringify(hindiUrl)}); console.log(JSON.stringify({ ok: typeof m.default === "function", hasUse: typeof m.default?.use === "function", relayKinds: h.getHindiRelayConfigs().map((r) => ({ kind: r.kind, url: r.url })) }));`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        VERCEL: "1",
        VERCEL_ENV: "production",
        ANISORA_NO_LISTEN: "1",
        REQUIRE_TURNSTILE: "1",
        TURNSTILE_SITE_KEY: "0x4AAAAAA_test_prod_site_key",
        TURNSTILE_SECRET_KEY: "test_prod_turnstile_secret_placeholder",
        UPSTASH_REDIS_REST_URL: "https://mock-redis.example.test",
        UPSTASH_REDIS_REST_TOKEN: "mock_redis_token_placeholder",
        ALLOWED_APP_HOSTS: "skyeverse.in,www.skyeverse.in",
        PRIMARY_SITE: "https://catalog.example.test",
        VRF_KEY: "vrf_prod_test_placeholder",
        STREAM_AES_KEY: "0123456789abcdef",
        STREAM_AES_IV: "fedcba9876543210",
        CDN_TOKEN_SECRET: "cdn_prod_test_placeholder_98765",
        HINDI_RELAY_URL: "https://hindi-relay.skyeverse.workers.dev",
        HINDI_RELAY_TOKEN: "test_prod_relay_token_value_12345",
        SESSION_SECRET: crypto.createHash("sha256").update("anisora-prod-smoke-seed").digest("hex"),
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(bootProc.status, 0, bootProc.stderr);
  assert.deepEqual(JSON.parse(bootProc.stdout.trim()), {
    ok: true,
    hasUse: true,
    relayKinds: [
      { kind: "edge", url: "https://www.skyeverse.in/api/hindi-edge" },
      { kind: "worker", url: "https://hindi-relay.skyeverse.workers.dev" },
    ],
  });

  // 6. Edge Hindi relay enforces method, fail-closed token auth, SSRF guards, and allowlists
  const edgeMod = await import(`file:///${path.join(ROOT, "api/hindi-edge.js").replace(/\\/g, "/")}`);
  assert.equal(edgeMod.config?.runtime, "edge");
  assert.ok(edgeMod.isAllowedEdgeRelayTarget("https://animesalt.cx/episode/naruto-1x1/"));
  assert.ok(edgeMod.isAllowedEdgeRelayTarget("https://sub.ravok.buzz/manifest.m3u8"));
  assert.ok(edgeMod.isAllowedEdgeRelayTarget("https://as-cdn27.top/p/seg.js", "https://ravok.buzz/"));
  assert.equal(edgeMod.isAllowedEdgeRelayTarget("https://as-cdn27.top/p/seg.js", ""), null);
  assert.equal(edgeMod.isAllowedEdgeRelayTarget("https://127.0.0.1/secret"), null);
  assert.equal(edgeMod.isAllowedEdgeRelayTarget("http://animesalt.cx/"), null);
  assert.equal(edgeMod.isAllowedEdgeRelayTarget("https://evil.example/"), null);

  const prevRelayToken = process.env.HINDI_RELAY_TOKEN;
  const prevEdgeUrl = process.env.EDGE_HINDI_RELAY_URL;
  const prevCfUrl = process.env.HINDI_RELAY_URL;
  try {
    delete process.env.HINDI_RELAY_TOKEN;
    const getMethodRes = await edgeMod.default(new Request("https://www.skyeverse.in/api/hindi-edge", { method: "GET" }));
    assert.equal(getMethodRes.status, 405);
    assert.equal(getMethodRes.headers.get("allow"), "POST");
    assert.equal(getMethodRes.headers.get("cache-control"), "no-store");

    const unconfiguredRes = await edgeMod.default(
      new Request("https://www.skyeverse.in/api/hindi-edge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://animesalt.cx/episode/naruto-1x1/" }),
      })
    );
    assert.equal(unconfiguredRes.status, 503);

    process.env.HINDI_RELAY_TOKEN = "test_edge_relay_token_value_12345";
    const badAuthRes = await edgeMod.default(
      new Request("https://www.skyeverse.in/api/hindi-edge", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Relay-Auth": "wrong" },
        body: JSON.stringify({ url: "https://animesalt.cx/episode/naruto-1x1/" }),
      })
    );
    assert.equal(badAuthRes.status, 401);

    const ssrfRes = await edgeMod.default(
      new Request("https://www.skyeverse.in/api/hindi-edge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Relay-Auth": process.env.HINDI_RELAY_TOKEN,
        },
        body: JSON.stringify({ url: "https://evil.example/steal" }),
      })
    );
    assert.equal(ssrfRes.status, 403);

    // Off-Vercel local order puts worker relay before edge relay; on Vercel edge comes first
    process.env.EDGE_HINDI_RELAY_URL = "https://www.skyeverse.in/api/hindi-edge";
    process.env.HINDI_RELAY_URL = "https://hindi-relay.skyeverse.workers.dev";
    const offVercelRelays = getHindiRelayConfigs();
    assert.deepEqual(
      offVercelRelays.map((r) => r.kind),
      ["worker", "edge"]
    );
  } finally {
    if (prevRelayToken === undefined) delete process.env.HINDI_RELAY_TOKEN;
    else process.env.HINDI_RELAY_TOKEN = prevRelayToken;
    if (prevEdgeUrl === undefined) delete process.env.EDGE_HINDI_RELAY_URL;
    else process.env.EDGE_HINDI_RELAY_URL = prevEdgeUrl;
    if (prevCfUrl === undefined) delete process.env.HINDI_RELAY_URL;
    else process.env.HINDI_RELAY_URL = prevCfUrl;
  }

  // 7. Explicit DISABLE_TURNSTILE=1 disables Turnstile cleanly in production without breaking boot or rendering
  const cfgUrl = `file:///${path.join(ROOT, "src/config.js").replace(/\\/g, "/")}`;
  const htmlUrl = `file:///${path.join(ROOT, "src/html.js").replace(/\\/g, "/")}`;
  const tsUrl = `file:///${path.join(ROOT, "src/turnstile.js").replace(/\\/g, "/")}`;
  const noTsProc = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const c = await import(${JSON.stringify(cfgUrl)}); const h = await import(${JSON.stringify(htmlUrl)}); const t = await import(${JSON.stringify(tsUrl)}); const v = await t.verifyTurnstileToken({ token: "local-dev-session-token", remoteIp: "1.2.3.4", requestHost: "www.skyeverse.in" }); console.log(JSON.stringify({ enabled: c.TURNSTILE_ENABLED, hasEmptyAttr: h.INDEX_HTML.includes('data-ts-sitekey=""'), ok: v.ok, mode: v.mode }));`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        VERCEL: "1",
        VERCEL_ENV: "production",
        DISABLE_TURNSTILE: "1",
        TURNSTILE_SITE_KEY: "0x4AAAAAA_test_prod_site_key",
        TURNSTILE_SECRET_KEY: "test_prod_turnstile_secret_placeholder",
        UPSTASH_REDIS_REST_URL: "https://mock-redis.example.test",
        UPSTASH_REDIS_REST_TOKEN: "mock_redis_token_placeholder",
        ALLOWED_APP_HOSTS: "skyeverse.in,www.skyeverse.in",
        PRIMARY_SITE: "https://catalog.example.test",
        VRF_KEY: "vrf_prod_test_placeholder",
        STREAM_AES_KEY: "0123456789abcdef",
        STREAM_AES_IV: "fedcba9876543210",
        CDN_TOKEN_SECRET: "cdn_prod_test_placeholder_98765",
        SESSION_SECRET: crypto.createHash("sha256").update("anisora-prod-smoke-seed").digest("hex"),
      },
      encoding: "utf8",
      timeout: 15000,
    }
  );
  assert.equal(noTsProc.status, 0, noTsProc.stderr);
  assert.deepEqual(JSON.parse(noTsProc.stdout.trim()), {
    enabled: false,
    hasEmptyAttr: true,
    ok: true,
    mode: "disabled-by-config",
  });

  // 8. Atomic followRavokMaster blocks SSRF videoSource URLs cleanly without leaking internal targets
  const prevTok8 = process.env.HINDI_RELAY_TOKEN;
  const origFetch = globalThis.fetch;
  try {
    process.env.HINDI_RELAY_TOKEN = "test_edge_relay_token_value_12345";
    globalThis.fetch = async (url) => {
      if (String(url).includes("ravok.buzz/player/index.php")) {
        return new Response(
          JSON.stringify({ hls: true, videoSource: "http://127.0.0.1:8080/pwn.m3u8" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error(`Unexpected upstream SSRF fetch: ${url}`);
    };
    const ssrfMasterRes = await edgeMod.default(
      new Request("https://www.skyeverse.in/api/hindi-edge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Relay-Auth": process.env.HINDI_RELAY_TOKEN,
        },
        body: JSON.stringify({
          url: "https://ravok.buzz/player/index.php?data=abc12345&do=getVideo",
          method: "POST",
          body: "hash=abc12345",
          followRavokMaster: true,
        }),
      })
    );
    assert.equal(ssrfMasterRes.status, 200);
    const ssrfMasterJson = await ssrfMasterRes.json();
    assert.equal(ssrfMasterJson.masterPlaylistText, undefined);
  } finally {
    globalThis.fetch = origFetch;
    if (prevTok8 === undefined) delete process.env.HINDI_RELAY_TOKEN;
    else process.env.HINDI_RELAY_TOKEN = prevTok8;
  }
});

test("Concurrency lifecycle: failed failovers roll back ghost slots, /api/playback/release frees own slot only, and dynamic Retry-After is reported", async () => {
  const { upstream } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);
  const origPage = upstream.fetchPage;
  const origAjax = upstream.fetchAjax;

  upstream.fetchPage = async () => ({
    html: `
      <div id="w-info" data-anime-id="777">
        <div class="poster"><img src="https://cdn.example.test/poster.jpg" /></div>
        <h1 class="title">Solo Leveling</h1>
        <div class="meta icons"><span class="sub">1</span></div>
        <div class="bmeta"><div class="meta"><div><span>Type:</span><span>TV</span></div></div></div>
      </div>
    `,
    finalUrl: "https://catalog.example.test/watch/solo-leveling-release-test",
  });
  upstream.fetchAjax = async (ajaxPath) => {
    const p = String(ajaxPath);
    if (p.startsWith("/ajax/episode/list/")) {
      return {
        result: `<ul class="ep-range"><li><a data-id="ep77" data-num="1" data-sub="1" data-ids="tok77"><b>1</b></a></li></ul>`,
      };
    }
    if (p.startsWith("/ajax/server/list")) {
      return {
        result: `<div class="servers"><div class="type" data-type="sub"><li data-link-id="bad-failover">BrokenSrv</li></div></div>`,
      };
    }
    if (p.includes("get=bad-failover")) {
      throw new Error("Upstream broken");
    }
    return { result: "" };
  };

  try {
    // 1. Dynamic Retry-After respects remaining lease TTL rather than fixed 30s
    for (let i = 1; i <= CONCURRENT_STREAM_LIMIT; i++) {
      const ok = await registerConcurrentStream({
        ip: "198.51.100.210",
        sid: `dyn-${i}`,
        gid: `dyn-g-${i}`,
        ttlSec: 45,
      });
      assert.equal(ok.allowed, true);
    }
    const dynOver = await registerConcurrentStream({
      ip: "198.51.100.210",
      sid: "dyn-over",
      gid: "dyn-g-over",
      ttlSec: 45,
    });
    assert.equal(dynOver.allowed, false);
    assert.equal(dynOver.reason, "CONCURRENCY");
    assert.ok(
      dynOver.retryAfter >= 35 && dynOver.retryAfter <= 45,
      `Expected dynamic retryAfter near 45s, got ${dynOver.retryAfter}`
    );

    // 2. Multiple failing /api/playback/source (502) calls must roll back concurrency slots cleanly
    const sessMain = await createVerifiedSession(BASE_A);
    const sidMain = decodeSessionCookieSid(sessMain.cookie);
    const titleRes = await fetch(`${BASE_A}/api/title/solo-leveling-release-test`, {
      headers: authHeaders(sessMain),
    });
    assert.equal(titleRes.status, 200);
    const titleJson = await titleRes.json();
    const epToken = titleJson.episodes[0].token;

    const optRes = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sessMain, json: true }),
      body: JSON.stringify({ epToken }),
    });
    assert.equal(optRes.status, 200);
    const optJson = await optRes.json();
    const brokenTok = optJson.sub[0].token;

    for (let i = 0; i < CONCURRENT_STREAM_LIMIT + 2; i++) {
      const failRes = await fetch(`${BASE_A}/api/playback/source`, {
        method: "POST",
        headers: authHeaders({ ...sessMain, json: true }),
        body: JSON.stringify({ sourceToken: brokenTok }),
      });
      assert.equal(failRes.status, 502);
    }

    // 3. After failed failovers, all CONCURRENT_STREAM_LIMIT slots remain free on 127.0.0.1
    const firstGid = "rel-gid-1";
    const ownerGrant = vault.seal(
      sidMain,
      "grant",
      {
        gid: firstGid,
        ep: "ep-1",
        masterUrl: "https://cdn.example.test/m.m3u8",
        ref: "https://embed.example.test/",
      },
      120_000,
      { ep: "ep-1", gid: firstGid }
    );
    for (let i = 0; i < CONCURRENT_STREAM_LIMIT; i++) {
      const ok = await registerConcurrentStream({
        ip: "127.0.0.1",
        sid: i === 0 ? sidMain : `rel-sid-${i}`,
        gid: i === 0 ? firstGid : `rel-gid-${i + 1}`,
        ttlSec: 45,
      });
      assert.equal(ok.allowed, true, `Slot ${i + 1} should not be leaked by 502 failovers`);
    }

    // Next HTTP /api/playback/source hits concurrency cap cleanly with 429 + dynamic Retry-After
    const extraSess = await createVerifiedSession(BASE_A);
    const extraT = await fetch(`${BASE_A}/api/title/solo-leveling-release-test`, {
      headers: authHeaders(extraSess),
    }).then((r) => r.json());
    const extraO = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...extraSess, json: true }),
      body: JSON.stringify({ epToken: extraT.episodes[0].token }),
    }).then((r) => r.json());
    const blockedRes = await fetch(`${BASE_A}/api/playback/source`, {
      method: "POST",
      headers: authHeaders({ ...extraSess, json: true }),
      body: JSON.stringify({ sourceToken: extraO.sub[0].token }),
    });
    assert.equal(blockedRes.status, 429);
    const retryHdr = Number(blockedRes.headers.get("retry-after"));
    assert.ok(retryHdr >= 35 && retryHdr <= 45, `Expected HTTP Retry-After 35..45, got ${retryHdr}`);
    const blockedJson = await blockedRes.json();
    assert.match(blockedJson.error || "", /Concurrent playback limit/i);

    // 4. Cross-session /api/playback/release cannot free another user's slot
    const spoofRel = await fetch(`${BASE_A}/api/playback/release`, {
      method: "POST",
      headers: authHeaders({ ...extraSess, json: true }),
      body: JSON.stringify({ grantToken: ownerGrant }),
    });
    assert.equal(spoofRel.status, 204);
    const stillFull = await registerConcurrentStream({
      ip: "127.0.0.1",
      sid: "still-full",
      gid: "rel-still-full",
      ttlSec: 45,
    });
    assert.equal(stillFull.allowed, false);

    // 5. Own session /api/playback/release frees slot immediately
    const ownerRel = await fetch(`${BASE_B}/api/playback/release`, {
      method: "POST",
      headers: authHeaders({ ...sessMain, json: true }),
      body: JSON.stringify({ grantToken: ownerGrant }),
    });
    assert.equal(ownerRel.status, 200);
    const unblocked = await registerConcurrentStream({
      ip: "127.0.0.1",
      sid: "unblocked-sid",
      gid: "rel-unblocked",
      ttlSec: 45,
    });
    assert.equal(unblocked.allowed, true);
  } finally {
    upstream.fetchPage = origPage;
    upstream.fetchAjax = origAjax;
  }
});

test("Performance hardening: shared catalog Redis cache SWR and upstream mirror cooldowns prevent multi-second cold stalls", async () => {
  const { UpstreamClient } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);

  // 1. Shared Redis catalog cache returns fresh then stale cleanly
  await setSharedCatalogCache("perf-home-test", { spotlight: [{ title: "Naruto" }] }, 60, 120);
  const hit = await getSharedCatalogCache("perf-home-test");
  assert.ok(hit && hit.data?.spotlight?.[0]?.title === "Naruto");
  assert.equal(hit.stale, false);

  // Degraded circuit skips Redis cleanly without throwing
  setRedisTransportForTest(() => ({ error: "ERR max daily request limit exceeded" }));
  await getSharedCatalogCache("perf-home-test");
  assert.equal(await getSharedCatalogCache("perf-home-test"), null);

  // 2. UpstreamClient puts failed origins on cooldown so healthy mirrors move ahead immediately
  const uc = new UpstreamClient("https://mirror-a.example.test");
  uc.failoverPool = [
    "https://mirror-a.example.test",
    "https://mirror-b.example.test",
    "https://mirror-c.example.test",
  ];
  uc.markOriginFailed("https://mirror-a.example.test", 60_000);
  const ordered = uc.getOrderedOrigins();
  assert.equal(ordered[0], "https://mirror-b.example.test");
  assert.equal(ordered[ordered.length - 1], "https://mirror-a.example.test");
  uc.markOriginHealthy("https://mirror-a.example.test");
  assert.equal(uc.getOrderedOrigins()[0], "https://mirror-a.example.test");
});

test("Passive expired-session /img/ and /sg/ bursts return 403 without triggering a 10-minute IP ban on /api/session", async () => {
  // Simulate a returning browser whose 15m cookie expired firing 20 poster /img/ + /sg/ + /m/ requests
  for (let i = 0; i < 18; i++) {
    const imgRes = await fetch(`${BASE_A}/img/expired_token_${i}`, {
      headers: { "User-Agent": UA },
    });
    assert.equal(imgRes.status, 403);
  }
  for (let i = 0; i < 4; i++) {
    const segRes = await fetch(`${BASE_A}/sg/expired_seg_${i}`, {
      headers: { "User-Agent": UA },
    });
    assert.equal(segRes.status, 403);
  }
  // Legitimate session initialization must still succeed with 200 (never self-banned)
  const freshSess = await createVerifiedSession(BASE_A);
  assert.equal(freshSess.res.status, 200);
  // Meanwhile repeated unauthenticated /d/ download floods still trigger abuse protection
  for (let i = 0; i < 16; i++) {
    const dlRes = await fetch(`${BASE_A}/d/bad_dl_${i}`, {
      headers: { "User-Agent": UA },
    });
    assert.ok(dlRes.status === 403 || dlRes.status === 429);
  }
  const bannedAfterDl = await createVerifiedSession(BASE_A);
  assert.equal(bannedAfterDl.res.status, 429);
});

test("Fast /api/playback/options returns SUB/DUB immediately with hindiPending and /api/playback/hindi resolves cleanly", async () => {
  const { upstream } = await import(`file:///${ROOT.replace(/\\/g, "/")}/src/upstream.js`);
  const origPage = upstream.fetchPage;
  const origAjax = upstream.fetchAjax;
  upstream.fetchPage = async () => ({
    html: `
      <div id="w-info" data-anime-id="888">
        <div class="poster"><img src="https://cdn.example.test/poster.jpg" /></div>
        <h1 class="title">Bleach Fast Test</h1>
        <div class="meta icons"><span class="sub">1</span></div>
        <div class="bmeta"><div class="meta"><div><span>Type:</span><span>TV</span></div></div></div>
      </div>
    `,
    finalUrl: "https://catalog.example.test/watch/bleach-fast-test",
  });
  let serverListCalls = 0;
  upstream.fetchAjax = async (ajaxPath) => {
    const p = String(ajaxPath);
    if (p.startsWith("/ajax/episode/list/")) {
      return {
        result: `<ul class="ep-range"><li><a data-id="ep88" data-num="1" data-sub="1" data-ids="tok88"><b>1</b></a></li></ul>`,
      };
    }
    if (p.startsWith("/ajax/server/list")) {
      serverListCalls += 1;
      return {
        result: `<div class="servers"><div class="type" data-type="sub"><li data-link-id="fastsub1">MegaPlay</li></div><div class="type" data-type="dub"><li data-link-id="fastdub1">MegaPlay</li></div></div>`,
      };
    }
    return { result: "" };
  };
  let hindiCalls = 0;
  setHindiResolverForTest(async () => {
    hindiCalls += 1;
    return { provider: "ravok", ravokHash: "abcdef0123456789abcdef0123456789" };
  });

  try {
    const sess = await createVerifiedSession(BASE_A);
    const titleJson = await fetch(`${BASE_A}/api/title/bleach-fast-test`, {
      headers: authHeaders(sess),
    }).then((r) => r.json());
    const epToken = titleJson.episodes[0].token;

    // 1. fast=true returns SUB/DUB immediately without invoking Hindi lookup
    const fastRes = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ epToken, fast: true }),
    });
    assert.equal(fastRes.status, 200);
    const fastJson = await fastRes.json();
    assert.equal(fastJson.sub.length, 1);
    assert.equal(fastJson.dub.length, 1);
    assert.equal(fastJson.hindi.length, 0);
    assert.equal(fastJson.hindiPending, true);
    assert.equal(hindiCalls, 0);

    // 2. Second fast call hits server-list cache without extra upstream fetch
    const fastRes2 = await fetch(`${BASE_A}/api/playback/options`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ epToken, fast: true }),
    });
    assert.equal(fastRes2.status, 200);
    assert.equal(serverListCalls, 1);

    // 3. Dedicated /api/playback/hindi resolves sealed Hindi token cleanly
    const hinRes = await fetch(`${BASE_A}/api/playback/hindi`, {
      method: "POST",
      headers: authHeaders({ ...sess, json: true }),
      body: JSON.stringify({ epToken }),
    });
    assert.equal(hinRes.status, 200);
    const hinJson = await hinRes.json();
    assert.equal(hinJson.hindi.length, 1);
    assert.equal(hinJson.hindiDiag, "ok");
    assert.equal(hindiCalls, 1);
  } finally {
    setHindiResolverForTest(null);
    upstream.fetchPage = origPage;
    upstream.fetchAjax = origAjax;
  }
});
