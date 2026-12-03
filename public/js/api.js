// Ephemeral scoped session metadata (CSRF proof + short expiry window only; never a private secret)
const SESSION_META_KEY = "anisora_sess_v2";
let sessionState = loadSessionCache();
let sessionPromise = null;
let turnstileScriptPromise = null;

function loadSessionCache() {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(SESSION_META_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p && typeof p.csrfToken === "string" && Number.isFinite(p.maxExpiresAt) && p.maxExpiresAt > Date.now() + 30_000) {
      return p;
    }
    sessionStorage.removeItem(SESSION_META_KEY);
  } catch {}
  return null;
}

function saveSessionCache(state) {
  sessionState = state || null;
  try {
    if (typeof sessionStorage === "undefined") return;
    if (!state) {
      sessionStorage.removeItem(SESSION_META_KEY);
    } else {
      sessionStorage.setItem(SESSION_META_KEY, JSON.stringify(state));
    }
  } catch {}
}

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomReqId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function loadTurnstileScript() {
  if (window.turnstile && typeof window.turnstile.render === "function") {
    return Promise.resolve(window.turnstile);
  }
  if (turnstileScriptPromise) return turnstileScriptPromise;
  turnstileScriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => {
      if (window.turnstile && typeof window.turnstile.render === "function") {
        resolve(window.turnstile);
      } else {
        turnstileScriptPromise = null;
        reject(new Error("Verification script failed to initialize"));
      }
    };
    s.onerror = () => {
      turnstileScriptPromise = null;
      reject(new Error("Unable to load browser verification"));
    };
    document.head.appendChild(s);
  });
  return turnstileScriptPromise;
}

if (!sessionState && typeof document !== "undefined" && document.body?.dataset?.tsSitekey) {
  loadTurnstileScript().catch(() => {});
}

async function acquireTurnstileToken() {
  const siteKey = document.body?.dataset?.tsSitekey || "";
  if (!siteKey) {
    return "local-dev-session-token";
  }

  const tsApi = await loadTurnstileScript();
  const gate = document.getElementById("turnstile-gate");
  const host = document.getElementById("ts-widget-host");
  const retryBtn = document.getElementById("ts-retry-btn");

  return new Promise((resolve, reject) => {
    let widgetId = null;
    let settled = false;

    const cleanup = () => {
      gate?.classList.add("hidden");
      retryBtn?.classList.add("hidden");
      if (widgetId !== null) {
        try {
          tsApi.remove(widgetId);
        } catch {}
      }
    };

    const renderWidget = () => {
      if (!host) {
        reject(new Error("Verification UI missing"));
        return;
      }
      host.innerHTML = "";
      retryBtn?.classList.add("hidden");
      widgetId = tsApi.render(host, {
        sitekey: siteKey,
        action: "session_init",
        theme: "dark",
        appearance: "interaction-only",
        "before-interactive-callback": () => {
          gate?.classList.remove("hidden");
        },
        "after-interactive-callback": () => {
          gate?.classList.add("hidden");
        },
        callback: (token) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(token);
        },
        "expired-callback": () => {
          if (widgetId !== null) {
            try {
              tsApi.reset(widgetId);
            } catch {}
          }
        },
        "error-callback": () => {
          gate?.classList.remove("hidden");
          retryBtn?.classList.remove("hidden");
        },
      });
    };

    if (retryBtn) {
      retryBtn.onclick = () => {
        if (settled) return;
        renderWidget();
      };
    }

    renderWidget();
  });
}

export async function initSession(force = false) {
  if (!force && sessionState && Date.now() < sessionState.expiresAt - 60_000) {
    return sessionState;
  }
  if (!force && sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    // Try silent short-lived session renewal if we already hold a verified session under max ceiling
    if (
      !force &&
      sessionState &&
      sessionState.csrfToken &&
      Date.now() < (sessionState.maxExpiresAt || 0) - 90_000
    ) {
      const ts = String(Date.now());
      const reqId = randomReqId();
      const renewRes = await fetch("/api/session/renew", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "X-Session-Csrf": sessionState.csrfToken,
          "X-Req-Ts": ts,
          "X-Req-Id": reqId,
        },
      });
      if (renewRes.ok) {
        saveSessionCache(await renewRes.json());
        return sessionState;
      }
    }

    const turnstileToken = await acquireTurnstileToken();
    const res = await fetch("/api/session", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      saveSessionCache(null);
      throw new Error(data.error || "Verification unavailable");
    }
    saveSessionCache(data);
    return sessionState;
  })();

  try {
    return await sessionPromise;
  } finally {
    sessionPromise = null;
  }
}

export function getActiveSessionHeaders() {
  if (!sessionState?.csrfToken) return {};
  return {
    "X-Session-Csrf": sessionState.csrfToken,
    "X-Req-Ts": String(Date.now()),
    "X-Req-Id": randomReqId(),
  };
}

async function signedFetch(method, url, bodyStr = "", signal = undefined, retried = false) {
  const sess = await initSession(false);
  const ts = String(Date.now());
  const reqId = randomReqId();

  const headers = {
    "X-Session-Csrf": sess.csrfToken,
    "X-Req-Ts": ts,
    "X-Req-Id": reqId,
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

  const data = await res.json().catch(() => ({}));
  if ((res.status === 401 || data?.requireTurnstile) && !retried) {
    saveSessionCache(null);
    await initSession(true);
    return signedFetch(method, url, bodyStr, signal, true);
  }

  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after");
    throw new Error(
      retryAfter
        ? `Too many requests. Please wait ${retryAfter}s.`
        : data.error || "Too many requests"
    );
  }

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

export const SAFE_IMG_PATH_RE = /^\/img\/[A-Za-z0-9_-]+$/;

export const FALLBACK_POSTER =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 420"><rect width="300" height="420" fill="#10131c"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#667085" font-family="sans-serif" font-size="18" font-weight="700">ANISORA</text></svg>'
  );

export function safeLocalPoster(url) {
  const s = String(url || "");
  return SAFE_IMG_PATH_RE.test(s) ? s : FALLBACK_POSTER;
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
