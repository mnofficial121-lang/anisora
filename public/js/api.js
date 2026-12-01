// Session signing secret lives strictly inside this module closure (never stored globally or in storage)
let signingKeyPromise = null;

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text || "")
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function initSession(force = false) {
  if (!force && signingKeyPromise) return signingKeyPromise;
  signingKeyPromise = (async () => {
    let res = await fetch("/api/session", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 401) {
      await fetch("/", { credentials: "same-origin", cache: "no-store" });
      res = await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      });
    }
    if (!res.ok) throw new Error("Session unavailable");
    const data = await res.json();
    return crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(data.token),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
  })();
  try {
    return await signingKeyPromise;
  } catch (err) {
    signingKeyPromise = null;
    throw err;
  }
}

async function signedFetch(method, url, bodyStr = "", signal = undefined, retried = false) {
  const key = await initSession();
  const ts = String(Date.now());
  const nonce = randomNonce();
  const bodyHash = await sha256Hex(method === "POST" ? bodyStr : "");
  const canonical = `${method}\n${url}\n${ts}\n${nonce}\n${bodyHash}`;
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(canonical)
  );
  const sig = toBase64Url(new Uint8Array(sigBuf));

  const headers = {
    "X-Api-Ts": ts,
    "X-Api-Nonce": nonce,
    "X-Api-Sig": sig,
  };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers,
    signal,
    body: method === "POST" ? bodyStr : undefined,
  });

  if ((res.status === 401 || res.status === 403) && !retried) {
    await initSession(true);
    return signedFetch(method, url, bodyStr, signal, true);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

export function apiGet(url, signal = undefined) {
  return signedFetch("GET", url, "", signal);
}

export function apiPost(url, body, signal = undefined) {
  return signedFetch("POST", url, JSON.stringify(body || {}), signal);
}

const HISTORY_KEY = "anisora_history_v1";
const WATCHLIST_KEY = "anisora_watchlist_v1";
const PREFS_KEY = "anisora_prefs_v1";
const SEARCH_HIST_KEY = "anisora_search_history_v1";

export const FALLBACK_POSTER =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 420"><rect width="300" height="420" fill="#10131c"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#667085" font-family="sans-serif" font-size="18" font-weight="700">ANISORA</text></svg>'
  );

export function safeLocalPoster(url) {
  const s = String(url || "");
  return s.startsWith("/img/") ? s : FALLBACK_POSTER;
}

export function getSearchHistory() {
  try {
    const arr = JSON.parse(localStorage.getItem(SEARCH_HIST_KEY) || "[]");
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function pushSearchHistory(q) {
  const clean = String(q || "").trim().slice(0, 80);
  if (clean.length < 2) return;
  const next = [clean, ...getSearchHistory().filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 8);
  localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(next));
}

export function removeSearchHistory(q) {
  const next = getSearchHistory().filter((x) => x !== q);
  localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(next));
}

export function clearSearchHistory() {
  localStorage.removeItem(SEARCH_HIST_KEY);
}

export function getPrefs() {
  try {
    return {
      autoPlay: true,
      autoNext: true,
      autoSkip: false,
      preferLang: "sub",
      volume: 1,
      ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"),
    };
  } catch {
    return { autoPlay: true, autoNext: true, autoSkip: false, preferLang: "sub", volume: 1 };
  }
}

export function savePrefs(patch) {
  const next = { ...getPrefs(), ...patch };
  localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  return next;
}

export function getHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]").map((x) => ({
      ...x,
      poster: safeLocalPoster(x.poster),
    }));
  } catch {
    return [];
  }
}

export function upsertHistory(entry) {
  const list = getHistory().filter((x) => x.slug !== entry.slug);
  list.unshift({ ...entry, poster: safeLocalPoster(entry.poster), updatedAt: Date.now() });
  localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 40)));
}

export function removeHistory(slug) {
  const list = getHistory().filter((x) => x.slug !== slug);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
}

export function clearHistory() {
  localStorage.removeItem(HISTORY_KEY);
}

export function getEpisodeProgress(slug, epNum) {
  const item = getHistory().find((x) => x.slug === slug);
  if (!item || String(item.epNum) !== String(epNum)) return 0;
  return Number(item.currentTime || 0);
}

export function getWatchedSet(slug) {
  const item = getHistory().find((x) => x.slug === slug);
  return new Set((item?.watchedEps || []).map(String));
}

export function getWatchlist() {
  try {
    return JSON.parse(localStorage.getItem(WATCHLIST_KEY) || "[]").map((x) => ({
      ...x,
      poster: safeLocalPoster(x.poster),
    }));
  } catch {
    return [];
  }
}

export function isInWatchlist(slug) {
  return getWatchlist().some((x) => x.slug === slug);
}

export function toggleWatchlist(item) {
  const list = getWatchlist();
  const exists = list.some((x) => x.slug === item.slug);
  const next = exists
    ? list.filter((x) => x.slug !== item.slug)
    : [{ ...item, poster: safeLocalPoster(item.poster), status: "watching", addedAt: Date.now() }, ...list];
  localStorage.setItem(WATCHLIST_KEY, JSON.stringify(next));
  return !exists;
}

export function updateWatchlistStatus(slug, status) {
  const next = getWatchlist().map((x) => (x.slug === slug ? { ...x, status } : x));
  localStorage.setItem(WATCHLIST_KEY, JSON.stringify(next));
}

export function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }
  return `${m}:${String(r).padStart(2, "0")}`;
}

export function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
