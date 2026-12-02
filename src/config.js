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
export const MISSING_ENV = [];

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

export const SESSION_SECRET = process.env.SESSION_SECRET || "";

export const VRF_KEY = requireEnv("VRF_KEY");
export const MEGAPLAY_AES_KEY = requireEnv("STREAM_AES_KEY");
export const MEGAPLAY_AES_IV = requireEnv("STREAM_AES_IV");
export const CDN_TOKEN_SECRET = requireEnv("CDN_TOKEN_SECRET");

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
