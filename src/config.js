import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "..", ".env");

if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(ENV_PATH);
}

export const IS_VERCEL =
  process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
export const VERCEL_ENV = String(process.env.VERCEL_ENV || "").toLowerCase();
export const IS_PRODUCTION =
  IS_VERCEL || process.env.NODE_ENV === "production";
export const IS_TEST_ENV = process.env.NODE_ENV === "test";
export const MISSING_ENV = [];
export const INVALID_ENV = [];

function requireEnv(name) {
  const val = process.env[name];
  if (!val) {
    MISSING_ENV.push(name);
    if (!IS_VERCEL) {
      throw new Error(`Missing required environment variable: ${name}`);
    }
    return "";
  }
  return val;
}

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const PRIMARY_SITE = requireEnv("PRIMARY_SITE");

export const MIRROR_SITES = String(process.env.MIRROR_SITES || PRIMARY_SITE || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const ALLOWED_EMBED_HOSTS = new Set(
  String(process.env.ALLOWED_EMBED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

export const VRF_KEY = requireEnv("VRF_KEY");
export const MEGAPLAY_AES_KEY = requireEnv("STREAM_AES_KEY");
export const MEGAPLAY_AES_IV = requireEnv("STREAM_AES_IV");
export const CDN_TOKEN_SECRET = requireEnv("CDN_TOKEN_SECRET");

function requireIndependentSessionSecret() {
  const val = String(process.env.SESSION_SECRET || "").trim();
  const forbidden = new Set(
    [VRF_KEY, MEGAPLAY_AES_KEY, MEGAPLAY_AES_IV, CDN_TOKEN_SECRET].filter(Boolean)
  );
  const looksPlaceholder = /^(replace_with|changeme|example|your[_-])/i.test(val);

  if (!val) {
    MISSING_ENV.push("SESSION_SECRET");
    if (!IS_VERCEL) {
      throw new Error(
        "Missing required environment variable: SESSION_SECRET (set a dedicated random 32+ character secret)"
      );
    }
    return "";
  }
  if (val.length < 32 || looksPlaceholder || forbidden.has(val)) {
    INVALID_ENV.push("SESSION_SECRET");
    if (!IS_VERCEL) {
      throw new Error(
        "Invalid environment variable: SESSION_SECRET (must be an independent non-placeholder secret of at least 32 characters)"
      );
    }
    return "";
  }
  return val;
}

export const SESSION_SECRET = requireIndependentSessionSecret();

// Cloudflare Turnstile dummy test keys explicitly forbidden on Vercel production
const CLOUDFLARE_DUMMY_KEYS = new Set([
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "3x00000000000000000000FF",
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);

export const TURNSTILE_ENABLED = process.env.DISABLE_TURNSTILE !== "1";

function readTurnstileConfig() {
  const siteKey = String(process.env.TURNSTILE_SITE_KEY || "").trim();
  const secretKey = String(process.env.TURNSTILE_SECRET_KEY || "").trim();
  const requireTurnstile =
    TURNSTILE_ENABLED && (IS_PRODUCTION || process.env.REQUIRE_TURNSTILE === "1");

  if (requireTurnstile) {
    if (!siteKey) MISSING_ENV.push("TURNSTILE_SITE_KEY");
    if (!secretKey) MISSING_ENV.push("TURNSTILE_SECRET_KEY");
    const disallowDummy =
      VERCEL_ENV === "production" ||
      (IS_PRODUCTION && VERCEL_ENV !== "preview" && process.env.ALLOW_DUMMY_TURNSTILE !== "1");
    if (disallowDummy) {
      if (CLOUDFLARE_DUMMY_KEYS.has(siteKey) || /^(replace_with|changeme)/i.test(siteKey)) {
        INVALID_ENV.push("TURNSTILE_SITE_KEY");
      }
      if (CLOUDFLARE_DUMMY_KEYS.has(secretKey) || /^(replace_with|changeme)/i.test(secretKey)) {
        INVALID_ENV.push("TURNSTILE_SECRET_KEY");
      }
    }
    if (!IS_VERCEL && (!siteKey || !secretKey)) {
      throw new Error(
        "Missing required Turnstile configuration: TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY"
      );
    }
  }
  return { siteKey: TURNSTILE_ENABLED ? siteKey : "", secretKey: TURNSTILE_ENABLED ? secretKey : "" };
}

const tsCfg = readTurnstileConfig();
export const TURNSTILE_SITE_KEY = tsCfg.siteKey;
export const TURNSTILE_SECRET_KEY = tsCfg.secretKey;

export const REDIS_FAIL_MODE =
  String(process.env.REDIS_FAIL_MODE || "degraded").toLowerCase() === "closed"
    ? "closed"
    : "degraded";

function readUpstashConfig() {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/+$/, "");
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const requireRedis =
    (IS_PRODUCTION && process.env.REQUIRE_REDIS !== "0") || REDIS_FAIL_MODE === "closed";

  if (!url && (token || requireRedis)) {
    MISSING_ENV.push("UPSTASH_REDIS_REST_URL");
  }
  if (!token && (url || requireRedis)) {
    MISSING_ENV.push("UPSTASH_REDIS_REST_TOKEN");
  }
  if (requireRedis && !IS_VERCEL && (!url || !token)) {
    throw new Error(
      "Missing required Upstash Redis configuration: UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN"
    );
  }
  if (url) {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && !(IS_TEST_ENV && u.hostname === "127.0.0.1")) {
        INVALID_ENV.push("UPSTASH_REDIS_REST_URL");
      }
    } catch {
      INVALID_ENV.push("UPSTASH_REDIS_REST_URL");
    }
  }
  return { url, token };
}

const redisCfg = readUpstashConfig();
export const UPSTASH_REDIS_REST_URL = redisCfg.url;
export const UPSTASH_REDIS_REST_TOKEN = redisCfg.token;

function buildAllowedAppHosts() {
  const raw = String(process.env.ALLOWED_APP_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const hosts = new Set(raw);

  if (IS_VERCEL && hosts.size === 0) {
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
      hosts.add(String(process.env.VERCEL_PROJECT_PRODUCTION_URL).toLowerCase());
    }
    if (VERCEL_ENV === "preview" && process.env.VERCEL_URL) {
      hosts.add(String(process.env.VERCEL_URL).toLowerCase());
    }
    if (VERCEL_ENV === "preview" && process.env.VERCEL_BRANCH_URL) {
      hosts.add(String(process.env.VERCEL_BRANCH_URL).toLowerCase());
    }
  }
  if (!IS_PRODUCTION) {
    const port = String(process.env.PORT || "3456");
    hosts.add("127.0.0.1");
    hosts.add("localhost");
    hosts.add(`127.0.0.1:${port}`);
    hosts.add(`localhost:${port}`);
    hosts.add("127.0.0.1:3457");
    hosts.add("localhost:3457");
  }
  if (IS_PRODUCTION && hosts.size === 0) {
    MISSING_ENV.push("ALLOWED_APP_HOSTS");
    if (!IS_VERCEL) {
      throw new Error(
        "Missing required production host allowlist: ALLOWED_APP_HOSTS"
      );
    }
  }
  return hosts;
}

export const ALLOWED_APP_HOSTS = buildAllowedAppHosts();
export const CANONICAL_APP_ORIGIN = String(process.env.CANONICAL_APP_ORIGIN || "").trim();

function positiveInt(envVal, fallback) {
  const n = Number.parseInt(String(envVal || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const CONCURRENT_STREAM_LIMIT = positiveInt(process.env.CONCURRENT_STREAM_LIMIT, 2);
export const BANDWIDTH_QUOTA_BYTES = positiveInt(process.env.BANDWIDTH_QUOTA_MB, 4096) * 1024 * 1024;
export const SCRAPE_TITLES_LIMIT = positiveInt(process.env.SCRAPE_TITLES_LIMIT, 25);
export const SCRAPE_PAGES_LIMIT = positiveInt(process.env.SCRAPE_PAGES_LIMIT, 60);
export const ABUSE_FAIL_LIMIT = positiveInt(process.env.ABUSE_FAIL_LIMIT, 15);
export const TEMP_BLOCK_SECONDS = positiveInt(process.env.TEMP_BLOCK_SECONDS, 600);
export const EMERGENCY_BLOCK_MEDIA = process.env.EMERGENCY_BLOCK_MEDIA === "1";
export const EMERGENCY_DISABLE_DOWNLOADS = process.env.EMERGENCY_DISABLE_DOWNLOADS === "1";
export const EMERGENCY_CHALLENGE_ALL = process.env.EMERGENCY_CHALLENGE_ALL === "1";

export const GENRES = [
  { name: "Action", value: "1", slug: "action" },
  { name: "Action & Adventure", value: "2344", slug: "action-adventure" },
  { name: "Adventure", value: "2", slug: "adventure" },
  { name: "Animation", value: "2345", slug: "animation" },
  { name: "Avant Garde", value: "2433", slug: "avant-garde" },
  { name: "Award Winning", value: "2357", slug: "award-winning" },
  { name: "Boys Love", value: "2330", slug: "boys-love" },
  { name: "Cars", value: "538", slug: "cars" },
  { name: "Comedy", value: "8", slug: "comedy" },
  { name: "Dementia", value: "453", slug: "dementia" },
  { name: "Demons", value: "119", slug: "demons" },
  { name: "Drama", value: "62", slug: "drama" },
  { name: "Ecchi", value: "214", slug: "ecchi" },
  { name: "Fantasy", value: "3", slug: "fantasy" },
  { name: "Game", value: "180", slug: "game" },
  { name: "Girls Love", value: "2328", slug: "girls-love" },
  { name: "Gourmet", value: "2326", slug: "gourmet" },
  { name: "Harem", value: "215", slug: "harem" },
  { name: "Historical", value: "70", slug: "historical" },
  { name: "Horror", value: "222", slug: "horror" },
  { name: "Isekai", value: "74", slug: "isekai" },
  { name: "Josei", value: "404", slug: "josei" },
  { name: "Kids", value: "46", slug: "kids" },
  { name: "Magic", value: "203", slug: "magic" },
  { name: "Mahou Shoujo", value: "2310", slug: "mahou-shoujo" },
  { name: "Martial Arts", value: "114", slug: "martial-arts" },
  { name: "Mecha", value: "123", slug: "mecha" },
  { name: "Military", value: "125", slug: "military" },
  { name: "Music", value: "242", slug: "music" },
  { name: "Mystery", value: "57", slug: "mystery" },
  { name: "Parody", value: "162", slug: "parody" },
  { name: "Police", value: "136", slug: "police" },
  { name: "Psychological", value: "73", slug: "psychological" },
  { name: "Romance", value: "28", slug: "romance" },
  { name: "Samurai", value: "163", slug: "samurai" },
  { name: "School", value: "14", slug: "school" },
  { name: "Sci-Fi", value: "12", slug: "sci-fi" },
  { name: "Sci-Fi & Fantasy", value: "2352", slug: "sci-fi-fantasy" },
  { name: "Seinen", value: "50", slug: "seinen" },
  { name: "Shoujo", value: "252", slug: "shoujo" },
  { name: "Shoujo Ai", value: "235", slug: "shoujo-ai" },
  { name: "Shounen", value: "15", slug: "shounen" },
  { name: "Shounen Ai", value: "233", slug: "shounen-ai" },
  { name: "Slice of Life", value: "35", slug: "slice-of-life" },
  { name: "Space", value: "124", slug: "space" },
  { name: "Sports", value: "29", slug: "sports" },
  { name: "Super Power", value: "16", slug: "super-power" },
  { name: "Supernatural", value: "9", slug: "supernatural" },
  { name: "Suspense", value: "2316", slug: "suspense" },
  { name: "Thriller", value: "54", slug: "thriller" },
  { name: "Vampire", value: "58", slug: "vampire" },
];

export const FILTER_OPTIONS = {
  types: ["TV", "Movie", "OVA", "ONA", "Special", "Music", "TV_SHORT", "PV"],
  statuses: [
    { label: "Currently Airing", value: "currently-airing" },
    { label: "Finished Airing", value: "finished-airing" },
    { label: "Not Yet Aired", value: "not-yet-aired" },
  ],
  seasons: ["winter", "spring", "summer", "fall"],
  languages: [
    { label: "SUB", value: "sub" },
    { label: "DUB", value: "dub" },
  ],
  ratings: ["G", "PG", "PG-13", "R", "R+", "Rx"],
  sorts: [
    { label: "Default", value: "default" },
    { label: "Most Viewed", value: "most-viewed" },
    { label: "Highest Score", value: "score" },
    { label: "Latest Updated", value: "latest-updated" },
    { label: "Latest Added", value: "latest-added" },
    { label: "Release Date", value: "release-date" },
    { label: "Name A-Z", value: "name-az" },
    { label: "Episode Count", value: "number_of_episodes" },
  ],
};
