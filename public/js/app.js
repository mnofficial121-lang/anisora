import {
  apiGet,
  apiPost,
  clearHistory,
  clearSearchHistory,
  escHtml,
  FALLBACK_POSTER,
  formatTime,
  getEpisodeProgress,
  getHistory,
  getPrefs,
  getSearchHistory,
  getWatchedSet,
  getWatchlist,
  initSession,
  isInWatchlist,
  pushSearchHistory,
  removeHistory,
  removeSearchHistory,
  SAFE_IMG_PATH_RE,
  savePrefs,
  toggleWatchlist,
  releasePlaybackGrant,
  updateSavedPosters,
  updateWatchlistStatus,
  upsertHistory,
} from "./api.js?v=20261222a";
import { AnimePlayer } from "./player.js?v=20261222a";

const appEl = document.getElementById("app");
const searchInput = document.getElementById("global-search");
const searchDropdown = document.getElementById("search-dropdown");
const watchlistBadge = document.getElementById("watchlist-count");
const mobileWatchlistBadge = document.getElementById("mobile-watchlist-count");
const lightsOverlay = document.getElementById("lights-overlay");
const toastStack = document.getElementById("toast-stack");
const bootSplash = document.getElementById("boot-splash");
const splashProgress = document.getElementById("splash-progress");
const brandFaceA = document.getElementById("brand-face-a");
const brandFaceB = document.getElementById("brand-face-b");
const brandFaceLabel = document.getElementById("brand-face-label");

const META_CACHE_KEY = "anisora_meta_v1";
const DEFAULT_MOOD_GENRES = [
  { name: "Action", slug: "action" },
  { name: "Adventure", slug: "adventure" },
  { name: "Comedy", slug: "comedy" },
  { name: "Drama", slug: "drama" },
  { name: "Fantasy", slug: "fantasy" },
  { name: "Horror", slug: "horror" },
  { name: "Isekai", slug: "isekai" },
  { name: "Romance", slug: "romance" },
  { name: "Sci-Fi", slug: "sci-fi" },
  { name: "Shounen", slug: "shounen" },
  { name: "Slice of Life", slug: "slice-of-life" },
  { name: "Supernatural", slug: "supernatural" },
];
function loadMetaCache() {
  try {
    const raw = localStorage.getItem(META_CACHE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p?.exp > Date.now() && p.data?.genres?.length && p.data?.filters?.sorts?.length) {
      return p.data;
    }
  } catch {}
  return null;
}
function saveMetaCache(m) {
  try {
    localStorage.setItem(META_CACHE_KEY, JSON.stringify({ data: m, exp: Date.now() + 24 * 60 * 60 * 1000 }));
  } catch {}
}
let appMeta = loadMetaCache() || { genres: DEFAULT_MOOD_GENRES, filters: {} };
let appMetaPromise = null;

function ensureAppMeta() {
  if (appMeta.genres?.length && appMeta.filters?.sorts?.length) {
    return Promise.resolve(appMeta);
  }
  if (appMetaPromise) return appMetaPromise;
  appMetaPromise = apiGet("/api/meta")
    .then((m) => {
      if (m && typeof m === "object") {
        appMeta = m;
        saveMetaCache(m);
      }
      return appMeta;
    })
    .catch(() => appMeta)
    .finally(() => {
      appMetaPromise = null;
    });
  return appMetaPromise;
}
let activePlayer = null;
const TAB_GRANT_KEY = "anisora_tab_grant_v1";
const RETIRED_GRANT_KEY = "anisora_retired_grant_v1";
function readTabGrant() {
  try {
    return sessionStorage.getItem(TAB_GRANT_KEY) || null;
  } catch {
    return null;
  }
}
function saveTabGrant(tok) {
  try {
    if (tok) sessionStorage.setItem(TAB_GRANT_KEY, tok);
    else sessionStorage.removeItem(TAB_GRANT_KEY);
  } catch {}
}
function saveRetiredGrant(tok) {
  if (!tok) return;
  try {
    localStorage.setItem(RETIRED_GRANT_KEY, JSON.stringify({ tok, ts: Date.now() }));
  } catch {}
}
function popRetiredGrant() {
  try {
    const raw = localStorage.getItem(RETIRED_GRANT_KEY);
    if (!raw) return null;
    localStorage.removeItem(RETIRED_GRANT_KEY);
    const parsed = JSON.parse(raw);
    if (parsed?.tok && Number.isFinite(parsed.ts) && Date.now() - parsed.ts < 120_000) {
      return parsed.tok;
    }
  } catch {}
  return null;
}
let lastStreamGrantToken = readTabGrant();
let heroTimer = null;
let faceTimer = null;
let headerFaceIdx = 0;
let faceUseA = false;
let searchDebounce = null;
let searchAbort = null;
let routeAbort = null;
let watchState = null;
const refreshedPosterSlugs = new Set();

async function refreshSavedPosters(root, items, signal) {
  const slugs = [
    ...new Set(
      (items || [])
        .map((x) => x?.slug)
        .filter((s) => s && !refreshedPosterSlugs.has(s))
    ),
  ].slice(0, 16);
  if (!slugs.length) return;
  for (const s of slugs) refreshedPosterSlugs.add(s);

  try {
    const r = await apiPost("/api/catalog/posters", { slugs }, signal);
    const posters = r?.posters;
    if (!posters || typeof posters !== "object") return;
    updateSavedPosters(posters);
    if (signal?.aborted) return;
    root?.querySelectorAll("[data-poster-slug]").forEach((img) => {
      const p = posters[img.dataset.posterSlug];
      if (p && SAFE_IMG_PATH_RE.test(p) && img.getAttribute("src") !== p) {
        img.src = p;
      }
    });
  } catch {
    for (const s of slugs) refreshedPosterSlugs.delete(s);
  }
}

const HEADER_CHARACTER_FACES = [
  { url: "/assets/faces/face-1.png", title: "Levi Ackerman" },
  { url: "/assets/faces/face-2.png", title: "Killua Zoldyck" },
  { url: "/assets/faces/face-3.png", title: "Monkey D. Luffy" },
  { url: "/assets/faces/face-4.png", title: "Lelouch Lamperouge" },
  { url: "/assets/faces/face-5.png", title: "Roronoa Zoro" },
  { url: "/assets/faces/face-6.png", title: "Eren Yeager" },
  { url: "/assets/faces/face-7.png", title: "Emilia" },
  { url: "/assets/faces/face-8.png", title: "L Lawliet" },
  { url: "/assets/faces/face-9.png", title: "Ken Kaneki" },
];

function paintHeaderFace(face) {
  if (!face || !brandFaceA || !brandFaceB) return;
  const incoming = faceUseA ? brandFaceA : brandFaceB;
  const outgoing = faceUseA ? brandFaceB : brandFaceA;
  faceUseA = !faceUseA;

  const swap = () => {
    incoming.classList.add("active");
    outgoing.classList.remove("active");
    if (brandFaceLabel && face.title) {
      brandFaceLabel.textContent = face.title;
    }
  };
  incoming.onload = swap;
  incoming.src = face.url;
  if (incoming.complete) swap();
}

function startHeaderFaceReel() {
  if (faceTimer || HEADER_CHARACTER_FACES.length < 2) return;
  faceTimer = setInterval(() => {
    if (document.hidden) return;
    headerFaceIdx = (headerFaceIdx + 1) % HEADER_CHARACTER_FACES.length;
    paintHeaderFace(HEADER_CHARACTER_FACES[headerFaceIdx]);
  }, 2800);
}

function applyDynamicStyles(root = appEl) {
  if (!root) return;
  root.querySelectorAll("[data-bg]").forEach((el) => {
    const bg = el.dataset.bg || "";
    if (SAFE_IMG_PATH_RE.test(bg) || bg === FALLBACK_POSTER) {
      el.style.backgroundImage = `url("${bg}")`;
    }
  });
  root.querySelectorAll("[data-pct]").forEach((el) => {
    const pct = Math.min(100, Math.max(0, Number(el.dataset.pct) || 0));
    el.style.width = `${pct}%`;
  });
}

function setSplashProgress(pct) {
  if (splashProgress) splashProgress.style.width = `${pct}%`;
}

let splashDone = false;
function dismissSplash() {
  try {
    sessionStorage.setItem("anisora_intro_seen", "1");
  } catch {}
  if (!bootSplash || splashDone) return;
  splashDone = true;
  setSplashProgress(100);
  bootSplash.classList.add("done");
  setTimeout(() => bootSplash.remove(), 520);
}
document.getElementById("splash-skip")?.addEventListener("click", dismissSplash);

document.addEventListener(
  "error",
  (e) => {
    const target = e.target;
    if (target && target.tagName === "IMG" && target.src !== FALLBACK_POSTER) {
      target.src = FALLBACK_POSTER;
    }
  },
  true
);

function showToast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  toastStack.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function updateWatchlistBadge() {
  const count = getWatchlist().length;
  for (const el of [watchlistBadge, mobileWatchlistBadge]) {
    if (!el) continue;
    el.textContent = String(count);
    el.classList.toggle("hidden", count === 0);
  }
}

function navigate(url, replace = false) {
  if (replace) {
    history.replaceState(null, "", url);
  } else {
    history.pushState(null, "", url);
  }
  route();
}

function cleanupView() {
  clearInterval(heroTimer);
  heroTimer = null;
  if (routeAbort) {
    routeAbort.abort();
    routeAbort = null;
  }
  lightsOverlay.classList.add("hidden");
  if (activePlayer) {
    if (activePlayer.grantToken) {
      lastStreamGrantToken = activePlayer.grantToken;
      saveTabGrant(lastStreamGrantToken);
      saveRetiredGrant(lastStreamGrantToken);
      releasePlaybackGrant(lastStreamGrantToken);
    }
    activePlayer.destroy();
    activePlayer = null;
  }
  watchState = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    const tok = activePlayer?.grantToken || lastStreamGrantToken;
    if (!tok) return;
    saveTabGrant(tok);
    saveRetiredGrant(tok);
    releasePlaybackGrant(tok);
  });
}

function renderCard(item) {
  const href = item.latestEp
    ? `/watch/${escHtml(item.slug)}/ep-${escHtml(item.latestEp)}`
    : `/watch/${escHtml(item.slug)}`;
  return `
    <a class="anime-card" href="${href}" data-link>
      <div class="card-poster">
        <img src="${escHtml(item.poster || FALLBACK_POSTER)}" alt="${escHtml(item.title)}" loading="lazy" decoding="async" />
        <div class="card-hover-play">
          <span class="play-orb">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><polygon points="7 5 19 12 7 19 7 5"></polygon></svg>
          </span>
        </div>
        ${item.score ? `<span class="score-badge">&#9733; ${escHtml(item.score)}</span>` : ""}
        <div class="card-badges">
          <div class="ep-pills">
            ${item.sub ? `<span class="ep-pill sub">CC ${escHtml(item.sub)}</span>` : ""}
            ${item.dub ? `<span class="ep-pill dub">MIC ${escHtml(item.dub)}</span>` : ""}
            ${!item.sub && !item.dub && item.total ? `<span class="ep-pill total">${escHtml(item.total)} EP</span>` : ""}
          </div>
          ${item.type ? `<span class="type-pill">${escHtml(item.type)}</span>` : ""}
        </div>
      </div>
      <div class="card-body">
        <div class="card-title">${escHtml(item.title)}</div>
        <div class="card-sub">${escHtml(item.jpTitle || item.type || "")}</div>
      </div>
    </a>
  `;
}

function renderHomeSkeleton() {
  return `
    <div class="skeleton skel-hero"></div>
    <div class="anime-grid">
      ${Array.from({ length: 12 })
        .map(() => `<div class="skeleton skel-card"></div>`)
        .join("")}
    </div>
  `;
}

let homeViewCache = null;

function readSessionEpoch() {
  try {
    return JSON.parse(localStorage.getItem("anisora_sess_v2") || "null")?.maxExpiresAt || 0;
  } catch {
    return 0;
  }
}

async function renderHome(signal) {
  document.title = "AniSora — Cinema Streaming";
  const now = Date.now();
  const sessEpoch = readSessionEpoch();
  const hasFreshCache =
    homeViewCache &&
    sessEpoch > 0 &&
    homeViewCache.sessEpoch === sessEpoch &&
    now - homeViewCache.ts < 60_000;
  if (!hasFreshCache) {
    appEl.innerHTML = renderHomeSkeleton();
  }

  try {
    const data = hasFreshCache
      ? homeViewCache.data
      : await apiGet("/api/catalog/home", signal);
    if (!hasFreshCache && data?.spotlight) {
      homeViewCache = { data, ts: Date.now(), sessEpoch: readSessionEpoch() };
    }
    if (signal.aborted) return;
    const history = getHistory();

    let heroIdx = 0;
    const slides = data.spotlight || [];

    const buildHeroHtml = (idx) => {
      const s = slides[idx];
      if (!s) return "";
      const saved = isInWatchlist(s.slug);
      return `
        <div class="hero-backdrop" data-bg="${escHtml(s.banner || FALLBACK_POSTER)}"></div>
        <div class="hero-content">
          <span class="hero-rank">${escHtml(s.rankLabel || `#${idx + 1} Spotlight`)}</span>
          <h1 class="hero-title">${escHtml(s.title)}</h1>
          ${s.jpTitle ? `<div class="hero-jp">${escHtml(s.jpTitle)}</div>` : ""}
          <div class="hero-meta">
            ${s.type ? `<span>${escHtml(s.type)}</span>` : ""}
            ${s.aired ? `<span>${escHtml(s.aired)}</span>` : ""}
            ${s.score ? `<span>&#9733; ${escHtml(s.score)}</span>` : ""}
            ${s.episodes ? `<span>${escHtml(s.episodes)}</span>` : ""}
          </div>
          <p class="hero-desc">${escHtml(s.synopsis)}</p>
          <div class="hero-actions">
            <a href="/watch/${escHtml(s.slug)}" class="btn btn-primary" data-link>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
              <span>Watch Now</span>
            </a>
            <button class="btn btn-secondary" id="hero-save-btn">${saved ? "In My List" : "+ My List"}</button>
          </div>
        </div>
        <div class="hero-filmstrip">
          <div class="filmstrip-head">
            <span>Featured Deck</span>
            <div class="filmstrip-arrows">
              <button class="icon-btn" id="hero-prev" aria-label="Previous spotlight">&#8249;</button>
              <button class="icon-btn" id="hero-next" aria-label="Next spotlight">&#8250;</button>
            </div>
          </div>
          ${slides
            .slice(0, 5)
            .map(
              (slide, i) => `
            <button class="filmstrip-item ${i === idx ? "active" : ""}" data-hero-dot="${i}" aria-label="Spotlight ${i + 1}: ${escHtml(slide.title)}">
              <div class="filmstrip-thumb" data-bg="${escHtml(slide.banner || FALLBACK_POSTER)}"></div>
              <div class="filmstrip-meta">
                <div class="filmstrip-name">${escHtml(slide.title)}</div>
                <div class="filmstrip-sub">${escHtml(slide.type || "Spotlight")}${slide.score ? ` · ★ ${escHtml(slide.score)}` : ""}</div>
              </div>
            </button>
          `
            )
            .join("")}
        </div>
      `;
    };

    const renderContinueRow = () => {
      if (!history.length) return "";
      return `
        <section>
          <div class="section-head">
            <h2 class="section-title">Continue Watching</h2>
            <a href="/watchlist" class="btn btn-ghost btn-sm" data-link>View All</a>
          </div>
          <div class="continue-grid">
            ${history
              .slice(0, 6)
              .map((h) => {
                const pct =
                  h.duration > 0 ? Math.min(100, Math.round((h.currentTime / h.duration) * 100)) : 0;
                return `
                  <div class="continue-card">
                    <a href="/watch/${escHtml(h.slug)}/ep-${escHtml(h.epNum)}" class="continue-link" data-link>
                      <img src="${escHtml(h.poster || FALLBACK_POSTER)}" data-poster-slug="${escHtml(h.slug)}" alt="${escHtml(h.title)}" loading="lazy" />
                      <div class="continue-info">
                        <div class="continue-title">${escHtml(h.title)}</div>
                        <div class="continue-ep">Ep ${escHtml(h.epNum)} &middot; ${formatTime(h.currentTime)}${h.duration ? ` / ${formatTime(h.duration)}` : ""}</div>
                        <div class="progress-track"><div class="progress-fill" data-pct="${pct}"></div></div>
                      </div>
                    </a>
                    <button class="continue-remove" data-rm-history="${escHtml(h.slug)}" title="Remove from Continue Watching">&times;</button>
                  </div>
                `;
              })
              .join("")}
          </div>
        </section>
      `;
    };

    const renderTopList = (period) => {
      const list = data.topAnime?.[period] || [];
      return list
        .slice(0, 10)
        .map(
          (item) => `
          <a href="/watch/${escHtml(item.slug)}" class="rank-item ${item.rank <= 3 ? `top-${item.rank}` : ""}" data-link>
            <span class="rank-num">${escHtml(item.rank)}</span>
            <img src="${escHtml(item.poster || FALLBACK_POSTER)}" alt="${escHtml(item.title)}" loading="lazy" />
            <div class="rank-tx">
              <div class="rank-name">${escHtml(item.title)}</div>
              <div class="rank-meta">
                ${item.sub ? `<span class="ep-pill sub">CC ${escHtml(item.sub)}</span>` : ""}
                ${item.dub ? `<span class="ep-pill dub">MIC ${escHtml(item.dub)}</span>` : ""}
                <span>${escHtml(item.type)}</span>
              </div>
            </div>
          </a>
        `
        )
        .join("");
    };

    const renderShowcaseCol = (title, href, list) => `
      <div class="showcase-col">
        <div class="showcase-head">
          <h3 class="section-title h3-side">${title}</h3>
          <a href="${href}" class="btn btn-ghost btn-sm" data-link>More</a>
        </div>
        ${(list || [])
          .slice(0, 5)
          .map(
            (item) => `
          <a href="/watch/${escHtml(item.slug)}" class="showcase-item" data-link>
            <img src="${escHtml(item.poster || FALLBACK_POSTER)}" alt="${escHtml(item.title)}" loading="lazy" />
            <div class="rank-tx">
              <div class="rank-name">${escHtml(item.title)}</div>
              <div class="rank-meta">
                ${item.sub ? `<span class="ep-pill sub">CC ${escHtml(item.sub)}</span>` : ""}
                ${item.dub ? `<span class="ep-pill dub">MIC ${escHtml(item.dub)}</span>` : ""}
                <span>${escHtml(item.type)}</span>
                ${item.date ? `<span>&middot; ${escHtml(item.date)}</span>` : ""}
              </div>
            </div>
          </a>
        `
          )
          .join("")}
      </div>
    `;

    const moodGenres = (appMeta.genres || []).slice(0, 12);
    if (!appMeta.filters?.sorts?.length) {
      ensureAppMeta().then((m) => {
        const strip = document.querySelector(".genre-strip");
        if (strip && m?.genres?.length) {
          strip.innerHTML =
            m.genres
              .slice(0, 28)
              .map((g) => `<a href="/browse?mode=genre&slug=${escHtml(g.slug)}" class="genre-chip" data-link>${escHtml(g.name)}</a>`)
              .join("") +
            `<a href="/browse" class="genre-chip active" data-link>All Genres &rarr;</a>`;
        }
      });
    }

    appEl.innerHTML = `
      ${slides.length ? `<section class="hero" id="hero-carousel">${buildHeroHtml(0)}</section>` : ""}
      ${
        moodGenres.length
          ? `
        <div class="mood-strip" aria-label="Quick genres">
          ${moodGenres
            .map(
              (g) =>
                `<a href="/browse?mode=genre&slug=${escHtml(g.slug)}" class="mood-pill" data-link>${escHtml(g.name)}</a>`
            )
            .join("")}
          <a href="/browse" class="mood-pill accent" data-link>All Genres &rarr;</a>
        </div>
      `
          : ""
      }
      ${renderContinueRow()}
      <div class="home-layout">
        <div>
          <section>
            <div class="section-head">
              <h2 class="section-title">Trending Now</h2>
              <a href="/browse?mode=feed&slug=most-viewed" class="btn btn-ghost btn-sm" data-link>Explore All</a>
            </div>
            <div class="anime-grid">
              ${(data.trending || []).slice(0, 12).map(renderCard).join("")}
            </div>
          </section>

          <section>
            <div class="section-head">
              <h2 class="section-title">Recently Updated</h2>
              <div class="tabs" id="updated-tabs">
                <button class="tab-btn active" data-tab="all">All</button>
                <button class="tab-btn" data-tab="sub">SUB</button>
                <button class="tab-btn" data-tab="dub">DUB</button>
              </div>
            </div>
            <div class="anime-grid" id="updated-grid">
              ${(data.updatedAll || []).slice(0, 12).map(renderCard).join("")}
            </div>
          </section>

          <section class="showcase-grid">
            ${renderShowcaseCol("New Releases", "/browse?mode=feed&slug=new-release", data.newRelease)}
            ${renderShowcaseCol("Newly Added", "/browse?mode=filter&sort=latest-added", data.newAdded)}
            ${renderShowcaseCol("Just Completed", "/browse?mode=status&slug=finished-airing", data.completed)}
          </section>
        </div>

        <aside class="side-stack">
          <div class="sidebar-box">
            <div class="head-between">
              <h3 class="section-title h3-side">Top Anime</h3>
              <div class="tabs" id="top-tabs">
                <button class="tab-btn active" data-period="day">Day</button>
                <button class="tab-btn" data-period="week">Week</button>
                <button class="tab-btn" data-period="month">Month</button>
              </div>
            </div>
            <div class="rank-list" id="top-rank-list">
              ${renderTopList("day")}
            </div>
          </div>

          <div class="sidebar-box">
            <h3 class="section-title h3-side">Genres</h3>
            <div class="genre-strip">
              ${(appMeta.genres || [])
                .slice(0, 28)
                .map(
                  (g) =>
                    `<a href="/browse?mode=genre&slug=${escHtml(g.slug)}" class="genre-chip" data-link>${escHtml(g.name)}</a>`
                )
                .join("")}
              <a href="/browse" class="genre-chip active" data-link>All Genres &rarr;</a>
            </div>
          </div>
        </aside>
      </div>
    `;
    applyDynamicStyles(appEl);
    if (history.length) {
      refreshSavedPosters(appEl, history.slice(0, 6), signal);
    }

    const heroEl = document.getElementById("hero-carousel");
    const setHero = (nextIdx) => {
      if (!slides.length || !heroEl) return;
      heroIdx = (nextIdx + slides.length) % slides.length;
      heroEl.innerHTML = buildHeroHtml(heroIdx);
      applyDynamicStyles(heroEl);
      bindHeroControls();
    };
    const bindHeroControls = () => {
      document.getElementById("hero-prev")?.addEventListener("click", () => setHero(heroIdx - 1));
      document.getElementById("hero-next")?.addEventListener("click", () => setHero(heroIdx + 1));
      heroEl?.querySelectorAll("[data-hero-dot]").forEach((btn) => {
        btn.addEventListener("click", () => setHero(Number(btn.dataset.heroDot)));
      });
      document.getElementById("hero-save-btn")?.addEventListener("click", (e) => {
        const s = slides[heroIdx];
        if (!s) return;
        const added = toggleWatchlist({
          slug: s.slug,
          title: s.title,
          poster: s.banner,
          type: s.type,
        });
        e.currentTarget.textContent = added ? "In My List" : "+ My List";
        updateWatchlistBadge();
        showToast(added ? `Saved "${s.title}" to My List` : `Removed "${s.title}"`);
      });
    };
    bindHeroControls();
    if (slides.length > 1) {
      heroTimer = setInterval(() => setHero(heroIdx + 1), 7000);
    }

    appEl.querySelectorAll("[data-rm-history]").forEach((btn) => {
      btn.addEventListener("click", () => {
        removeHistory(btn.dataset.rmHistory);
        btn.closest(".continue-card")?.remove();
      });
    });

    document.querySelectorAll("#updated-tabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        document.querySelectorAll("#updated-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const grid = document.getElementById("updated-grid");
        grid.innerHTML = `<div class="skeleton skel-row"></div>`;
        try {
          const w = await apiGet(`/api/catalog/row/${encodeURIComponent(btn.dataset.tab)}?page=1`, signal);
          if (!signal.aborted) {
            grid.innerHTML = (w.items || []).slice(0, 12).map(renderCard).join("");
          }
        } catch (err) {
          if (err.name !== "AbortError") {
            grid.innerHTML = `<div class="empty-box empty-row-full">${escHtml(err.message)}</div>`;
          }
        }
      });
    });

    document.querySelectorAll("#top-tabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#top-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        document.getElementById("top-rank-list").innerHTML = renderTopList(btn.dataset.period);
      });
    });
  } catch (err) {
    if (err.name === "AbortError") return;
    appEl.innerHTML = `<div class="empty-box"><h3>Failed to load catalog</h3><p>${escHtml(err.message)}</p></div>`;
  }
}

async function renderBrowse(searchParams, signal) {
  document.title = "Browse Catalog — AniSora";
  const mode = searchParams.get("mode") || "filter";
  const page = Math.max(1, Number(searchParams.get("page") || 1));
  const keyword = searchParams.get("keyword") || "";
  const sort = searchParams.get("sort") || "most-viewed";
  const type = searchParams.get("type") || "";
  const status = searchParams.get("status") || "";
  const language = searchParams.get("language") || "";
  const season = searchParams.get("season") || "";
  const year = searchParams.get("year") || "";
  const genre = searchParams.get("genre") || "";
  const letter = searchParams.get("letter") || "";
  const slug = searchParams.get("slug") || "";

  if (keyword) pushSearchHistory(keyword);

  await ensureAppMeta();
  const azChars = ["all", "0-9", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""), "other"];
  const years = Array.from({ length: 2026 - 1985 + 1 }, (_, i) => String(2026 - i));

  appEl.innerHTML = `
    <div class="section-head mt-0">
      <h1 class="section-title h1-page">Browse Anime Catalog</h1>
      <div class="tabs">
        <a href="/browse?mode=feed&slug=latest-updated" class="tab-btn ${mode === "feed" && slug === "latest-updated" ? "active" : ""}" data-link>Latest Updated</a>
        <a href="/browse?mode=feed&slug=most-viewed" class="tab-btn ${mode === "feed" && slug === "most-viewed" ? "active" : ""}" data-link>Most Viewed</a>
        <a href="/browse?mode=feed&slug=new-release" class="tab-btn ${mode === "feed" && slug === "new-release" ? "active" : ""}" data-link>New Release</a>
      </div>
    </div>

    <div class="az-bar">
      ${azChars
        .map(
          (ch) =>
            `<a href="/browse?mode=az&letter=${encodeURIComponent(ch)}" class="az-btn ${
              mode === "az" && letter.toLowerCase() === ch.toLowerCase() ? "active" : ""
            }" data-link>${escHtml(ch.toUpperCase())}</a>`
        )
        .join("")}
    </div>

    <form class="filter-panel" id="filter-form">
      <div class="filter-row">
        <div class="field-group">
          <label>Keyword</label>
          <input class="input-ctrl" name="keyword" value="${escHtml(keyword)}" placeholder="Title..." />
        </div>
        <div class="field-group">
          <label>Sort By</label>
          <select class="select-ctrl" name="sort">
            ${(appMeta.filters?.sorts || [])
              .map(
                (s) =>
                  `<option value="${escHtml(s.value)}" ${sort === s.value ? "selected" : ""}>${escHtml(s.label)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field-group">
          <label>Type</label>
          <select class="select-ctrl" name="type">
            <option value="">All Types</option>
            ${(appMeta.filters?.types || [])
              .map((t) => `<option value="${escHtml(t)}" ${type === t ? "selected" : ""}>${escHtml(t)}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field-group">
          <label>Status</label>
          <select class="select-ctrl" name="status">
            <option value="">All Statuses</option>
            ${(appMeta.filters?.statuses || [])
              .map(
                (s) =>
                  `<option value="${escHtml(s.value)}" ${status === s.value ? "selected" : ""}>${escHtml(s.label)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field-group">
          <label>Language</label>
          <select class="select-ctrl" name="language">
            <option value="">SUB &amp; DUB</option>
            <option value="sub" ${language === "sub" ? "selected" : ""}>SUB</option>
            <option value="dub" ${language === "dub" ? "selected" : ""}>DUB</option>
          </select>
        </div>
        <div class="field-group">
          <label>Season</label>
          <select class="select-ctrl" name="season">
            <option value="">Any Season</option>
            ${(appMeta.filters?.seasons || [])
              .map(
                (s) =>
                  `<option value="${escHtml(s)}" ${season === s ? "selected" : ""}>${escHtml(
                    s[0].toUpperCase() + s.slice(1)
                  )}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field-group">
          <label>Year</label>
          <select class="select-ctrl" name="year">
            <option value="">Any Year</option>
            ${years.map((y) => `<option value="${y}" ${year === y ? "selected" : ""}>${y}</option>`).join("")}
          </select>
        </div>
        <div class="field-group">
          <label>Genre</label>
          <select class="select-ctrl" name="genre">
            <option value="">All Genres</option>
            ${(appMeta.genres || [])
              .map(
                (g) =>
                  `<option value="${escHtml(g.value)}" ${genre === g.value ? "selected" : ""}>${escHtml(g.name)}</option>`
              )
              .join("")}
          </select>
        </div>
      </div>
      <div class="head-end">
        <a href="/browse" class="btn btn-ghost btn-sm" data-link>Reset</a>
        <button type="submit" class="btn btn-primary btn-sm">Apply Filters</button>
      </div>
    </form>

    <div id="browse-results">
      <div class="anime-grid">
        ${Array.from({ length: 18 }).map(() => `<div class="skeleton skel-card"></div>`).join("")}
      </div>
    </div>
  `;

  document.getElementById("filter-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const qs = new URLSearchParams({ mode: "filter", page: "1" });
    for (const [k, v] of fd.entries()) {
      if (String(v).trim()) qs.set(k, String(v).trim());
    }
    navigate(`/browse?${qs.toString()}`);
  });

  try {
    const apiQs = new URLSearchParams(searchParams);
    if (!apiQs.get("mode")) apiQs.set("mode", "filter");
    if (!apiQs.get("sort") && apiQs.get("mode") === "filter") apiQs.set("sort", sort);
    const data = await apiGet(`/api/catalog/browse?${apiQs.toString()}`, signal);
    if (signal.aborted) return;
    const resEl = document.getElementById("browse-results");

    if (!data.items?.length) {
      resEl.innerHTML = `<div class="empty-box"><h3>No anime matched those filters</h3><p>Try clearing a filter or searching a broader keyword.</p></div>`;
      return;
    }

    const totalPages = data.pagination?.totalPages || 1;
    const curPage = data.pagination?.currentPage || page;
    const buildPageUrl = (p) => {
      const next = new URLSearchParams(searchParams);
      next.set("page", String(p));
      return `/browse?${next.toString()}`;
    };

    const pageBtns = [];
    const startP = Math.max(1, curPage - 2);
    const endP = Math.min(totalPages, curPage + 2);
    for (let p = startP; p <= endP; p++) pageBtns.push(p);

    resEl.innerHTML = `
      <div class="muted mono-sm mb-sm">Page ${curPage} of ${totalPages}</div>
      <div class="anime-grid">${data.items.map(renderCard).join("")}</div>
      ${
        totalPages > 1
          ? `
        <div class="pagination">
          <button class="page-btn" ${curPage <= 1 ? "disabled" : ""} data-page-url="${escHtml(buildPageUrl(curPage - 1))}">&lsaquo; Prev</button>
          ${startP > 1 ? `<button class="page-btn" data-page-url="${escHtml(buildPageUrl(1))}">1</button><span class="muted">...</span>` : ""}
          ${pageBtns
            .map(
              (p) =>
                `<button class="page-btn ${p === curPage ? "active" : ""}" data-page-url="${escHtml(buildPageUrl(p))}">${p}</button>`
            )
            .join("")}
          ${endP < totalPages ? `<span class="muted">...</span><button class="page-btn" data-page-url="${escHtml(buildPageUrl(totalPages))}">${totalPages}</button>` : ""}
          <button class="page-btn" ${curPage >= totalPages ? "disabled" : ""} data-page-url="${escHtml(buildPageUrl(curPage + 1))}">Next &rsaquo;</button>
        </div>
      `
          : ""
      }
    `;
    resEl.querySelectorAll("[data-page-url]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.pageUrl));
    });
  } catch (err) {
    if (err.name === "AbortError") return;
    document.getElementById("browse-results").innerHTML = `<div class="empty-box">${escHtml(err.message)}</div>`;
  }
}

async function renderSchedule(signal) {
  document.title = "Weekly Airing Schedule — AniSora";
  const tzOffset = new Date().getTimezoneOffset();
  const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";

  appEl.innerHTML = `
    <div class="section-head mt-0">
      <h1 class="section-title h1-page">Weekly Airing Schedule</h1>
      <span class="mono-sm muted">Timezone: ${escHtml(tzName)}</span>
    </div>
    <div id="schedule-root"><div class="skeleton skel-sched"></div></div>
  `;

  try {
    const data = await apiGet(`/api/catalog/schedule?tz=${tzOffset}`, signal);
    if (signal.aborted) return;
    const days = data.days || [];
    const root = document.getElementById("schedule-root");

    const renderEntries = (entries) => {
      if (!entries?.length) {
        return `<div class="empty-box">No scheduled releases found for this day.</div>`;
      }
      return `
        <div class="schedule-list">
          ${entries
            .map((e) => {
              const localStr = e.airingTs
                ? new Date(e.airingTs * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                : e.timeLabel;
              return `
                <a href="/watch/${escHtml(e.slug)}${e.ep ? `/ep-${escHtml(e.ep)}` : ""}" class="schedule-card" data-link>
                  <div class="schedule-time">${escHtml(localStr)}</div>
                  <img src="${escHtml(e.poster || FALLBACK_POSTER)}" alt="${escHtml(e.title)}" loading="lazy" />
                  <div class="min-w-0">
                    <div class="sched-title">${escHtml(e.title)}</div>
                    <div class="muted sched-meta">
                      <span class="ep-pill ${e.type === "dub" ? "dub" : "sub"}">${escHtml(e.type.toUpperCase())}</span>
                      &nbsp;${escHtml(e.episodeLabel)}
                      ${e.genres?.length ? ` &middot; ${escHtml(e.genres.join(", "))}` : ""}
                    </div>
                    ${e.synopsis ? `<div class="muted sched-syn">${escHtml(e.synopsis)}</div>` : ""}
                  </div>
                  <span class="btn btn-secondary btn-sm">Watch</span>
                </a>
              `;
            })
            .join("")}
        </div>
      `;
    };

    root.innerHTML = `
      <div class="schedule-days">
        ${days
          .map(
            (d, i) => `
          <button class="day-tab ${d.today || i === 0 ? "active" : ""}" data-time="${escHtml(d.time)}">
            <div class="day-tab-wd">${escHtml(d.weekday)}</div>
            <div class="day-tab-date">${escHtml(d.date)}</div>
            <div class="day-tab-cnt">${escHtml(d.count)}</div>
          </button>
        `
          )
          .join("")}
      </div>
      <div id="schedule-entries">${renderEntries(data.entries)}</div>
    `;

    root.querySelectorAll(".day-tab").forEach((tab) => {
      tab.addEventListener("click", async () => {
        root.querySelectorAll(".day-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        const box = document.getElementById("schedule-entries");
        box.innerHTML = `<div class="skeleton skel-sched-day"></div>`;
        try {
          const dayData = await apiGet(
            `/api/catalog/schedule?tz=${tzOffset}&day=${encodeURIComponent(tab.dataset.time)}`,
            signal
          );
          if (!signal.aborted) {
            box.innerHTML = renderEntries(dayData.entries);
          }
        } catch (err) {
          if (err.name !== "AbortError") {
            box.innerHTML = `<div class="empty-box">${escHtml(err.message)}</div>`;
          }
        }
      });
    });
  } catch (err) {
    if (err.name === "AbortError") return;
    document.getElementById("schedule-root").innerHTML = `<div class="empty-box">${escHtml(err.message)}</div>`;
  }
}

function renderWatchlistPage() {
  document.title = "My List & History — AniSora";
  const history = getHistory();
  const list = getWatchlist();

  appEl.innerHTML = `
    <div class="section-head mt-0">
      <h1 class="section-title h1-page">My Library</h1>
      <button id="btn-clear-history" class="btn btn-ghost btn-sm">Clear Watch History</button>
    </div>

    <h2 class="section-title mb-md">Continue Watching (${history.length})</h2>
    ${
      history.length
        ? `<div class="continue-grid mb-lg">
            ${history
              .map((h) => {
                const pct =
                  h.duration > 0 ? Math.min(100, Math.round((h.currentTime / h.duration) * 100)) : 0;
                return `
                  <div class="continue-card">
                    <a href="/watch/${escHtml(h.slug)}/ep-${escHtml(h.epNum)}" class="continue-link" data-link>
                      <img src="${escHtml(h.poster || FALLBACK_POSTER)}" data-poster-slug="${escHtml(h.slug)}" alt="${escHtml(h.title)}" />
                      <div class="continue-info">
                        <div class="continue-title">${escHtml(h.title)}</div>
                        <div class="continue-ep">Ep ${escHtml(h.epNum)} &middot; ${formatTime(h.currentTime)}</div>
                        <div class="progress-track"><div class="progress-fill" data-pct="${pct}"></div></div>
                      </div>
                    </a>
                    <button class="continue-remove" data-rm="${escHtml(h.slug)}">&times;</button>
                  </div>
                `;
              })
              .join("")}
          </div>`
        : `<div class="empty-box mb-lg">No watch history yet. Start watching any anime to track episode progress locally.</div>`
    }

    <h2 class="section-title mb-md">Saved Watchlist (${list.length})</h2>
    ${
      list.length
        ? `<div class="anime-grid">
            ${list
              .map(
                (item) => `
              <div class="anime-card">
                <a href="/watch/${escHtml(item.slug)}" class="card-poster" data-link>
                  <img src="${escHtml(item.poster || FALLBACK_POSTER)}" data-poster-slug="${escHtml(item.slug)}" alt="${escHtml(item.title)}" />
                  <div class="card-badges">
                    <span class="type-pill">${escHtml(item.type || "ANIME")}</span>
                  </div>
                </a>
                <div class="card-body">
                  <a href="/watch/${escHtml(item.slug)}" class="card-title" data-link>${escHtml(item.title)}</a>
                  <select class="select-ctrl status-select-sm" data-status-slug="${escHtml(item.slug)}">
                    <option value="watching" ${item.status === "watching" ? "selected" : ""}>Watching</option>
                    <option value="plan" ${item.status === "plan" ? "selected" : ""}>Plan to Watch</option>
                    <option value="completed" ${item.status === "completed" ? "selected" : ""}>Completed</option>
                  </select>
                </div>
              </div>
            `
              )
              .join("")}
          </div>`
        : `<div class="empty-box">Your watchlist is empty. Click "+ My List" on any anime to bookmark it.</div>`
    }
  `;
  applyDynamicStyles(appEl);
  refreshSavedPosters(appEl, [...history, ...list]);

  document.getElementById("btn-clear-history")?.addEventListener("click", () => {
    clearHistory();
    renderWatchlistPage();
    showToast("Cleared watch history");
  });
  appEl.querySelectorAll("[data-rm]").forEach((b) => {
    b.addEventListener("click", () => {
      removeHistory(b.dataset.rm);
      renderWatchlistPage();
    });
  });
  appEl.querySelectorAll("[data-status-slug]").forEach((sel) => {
    sel.addEventListener("change", () => {
      updateWatchlistStatus(sel.dataset.statusSlug, sel.value);
      showToast("Updated watchlist status");
    });
  });
}

async function renderWatch(slug, epParam, signal) {
  appEl.innerHTML = `
    <div class="watch-shell">
      <div class="skeleton skel-player"></div>
      <div class="skeleton skel-detail"></div>
    </div>
  `;

  try {
    const data = await apiGet(`/api/title/${encodeURIComponent(slug)}`, signal);
    if (signal.aborted) return;
    const { detail, episodes, seasons, related } = data;
    document.title = `${detail.title} — AniSora`;

    const requestedNum = epParam ? epParam.replace(/^ep-/i, "") : null;
    const savedEntry = getHistory().find((x) => x.slug === slug);
    const initialEp =
      episodes.find((e) => String(e.num) === String(requestedNum)) ||
      (savedEntry && episodes.find((e) => String(e.num) === String(savedEntry.epNum))) ||
      episodes[0];

    const prefs = getPrefs();
    watchState = {
      slug,
      detail,
      episodes,
      currentEp: initialEp || null,
      servers: { sub: [], dub: [], hindi: [] },
      activeLang: prefs.preferLang || "sub",
      activeSourceToken: null,
      failedTokens: new Set(),
      downloadUrl: null,
      epRangeIdx: 0,
      epFilter: "",
      epListMode: episodes.length > 48 ? "grid" : "list",
      theater: false,
      lightsOut: false,
    };

    const chunkSize = 50;
    const ranges = [];
    for (let i = 0; i < episodes.length; i += chunkSize) {
      const slice = episodes.slice(i, i + chunkSize);
      ranges.push({
        label: `${String(slice[0].num).padStart(3, "0")} - ${String(slice[slice.length - 1].num).padStart(3, "0")}`,
        start: i,
        end: i + chunkSize,
      });
    }
    if (initialEp) {
      const idx = episodes.findIndex((e) => e.num === initialEp.num);
      watchState.epRangeIdx = Math.max(0, Math.floor(idx / chunkSize));
    }

    const inList = isInWatchlist(slug);

    appEl.innerHTML = `
      <div class="watch-shell">
        <div class="watch-crumb">
          <div class="crumb-left">
            <a href="/" class="crumb-link" data-link>Home</a>
            <span class="crumb-sep">/</span>
            <a href="/browse" class="crumb-link" data-link>Catalog</a>
            <span class="crumb-sep">/</span>
            <span class="crumb-title">${escHtml(detail.title)}</span>
          </div>
          <span class="crumb-ep-badge" id="crumb-ep-badge">${initialEp ? `EP ${escHtml(initialEp.num)}` : "PREVIEW"}</span>
        </div>

        <div class="watch-grid" id="watch-grid">
          <div class="player-column">
            <div class="player-stage" id="player-stage"></div>

            <div class="player-bar">
              <div class="player-toggles">
                <div class="toggle-group">
                  <button class="chip-toggle ${prefs.autoPlay ? "on" : ""}" id="tgl-autoplay" aria-pressed="${prefs.autoPlay}">Auto Play</button>
                  <button class="chip-toggle ${prefs.autoNext ? "on" : ""}" id="tgl-autonext" aria-pressed="${prefs.autoNext}">Auto Next</button>
                  <button class="chip-toggle ${prefs.autoSkip ? "on" : ""}" id="tgl-autoskip" aria-pressed="${prefs.autoSkip}">Auto Skip</button>
                  <button class="chip-toggle" id="tgl-lights" aria-pressed="false">Lights Off</button>
                </div>
                <div class="toggle-group">
                  <button class="btn btn-secondary btn-sm" id="btn-prev-ep">&lsaquo; Prev Ep</button>
                  <button class="btn btn-secondary btn-sm" id="btn-next-ep">Next Ep &rsaquo;</button>
                  <button class="btn btn-secondary btn-sm mobile-only-inline" id="btn-landscape">Landscape</button>
                  <button class="btn btn-secondary btn-sm" id="btn-save-anime">${inList ? "In My List" : "+ My List"}</button>
                  <a class="btn btn-primary btn-sm hidden" id="btn-downloads" download>Download</a>
                </div>
              </div>

              <div class="server-groups" id="server-groups">
                <div class="muted mono-sm">Loading streaming sources...</div>
              </div>
            </div>
          </div>

          <aside class="episodes-panel">
            <div class="head-between">
              <strong class="ep-panel-heading">Episodes (${episodes.length})</strong>
              <button class="btn btn-ghost btn-sm" id="btn-ep-view">${watchState.epListMode === "grid" ? "List" : "Grid"}</button>
            </div>
            <div class="ep-toolbar">
              ${
                ranges.length > 1
                  ? `<select class="select-ctrl flex-1" id="ep-range-sel" aria-label="Episode range">
                      ${ranges.map((r, i) => `<option value="${i}" ${i === watchState.epRangeIdx ? "selected" : ""}>${escHtml(r.label)}</option>`).join("")}
                    </select>`
                  : ""
              }
              <input class="input-ctrl flex-1" id="ep-search-input" placeholder="Find ep #" aria-label="Filter episodes" />
            </div>
            <div id="ep-container" class="${watchState.epListMode === "grid" ? "ep-grid" : "ep-list"}"></div>
          </aside>
        </div>

        ${
          seasons?.length > 1
            ? `
          <section>
            <h2 class="section-title mb-sm">Seasons</h2>
            <div class="seasons-strip">
              ${seasons
                .map(
                  (s) => `
                <a href="/watch/${escHtml(s.slug)}" class="season-pill ${s.active ? "active" : ""}" data-bg="${escHtml(s.banner || FALLBACK_POSTER)}" data-link>
                  <span>${escHtml(s.name)}</span>
                </a>
              `
                )
                .join("")}
            </div>
          </section>
        `
            : ""
        }

        <section class="detail-card">
          <div class="detail-backdrop-blur" data-bg="${escHtml(detail.poster || FALLBACK_POSTER)}"></div>
          <div class="detail-poster">
            <img src="${escHtml(detail.poster || FALLBACK_POSTER)}" alt="${escHtml(detail.title)}" />
          </div>
          <div>
            <h1 class="detail-title">${escHtml(detail.title)}</h1>
            ${detail.jpTitle ? `<div class="muted detail-jp">${escHtml(detail.jpTitle)}</div>` : ""}
            <div class="detail-meta-pills">
              ${detail.rating ? `<span class="meta-tag">${escHtml(detail.rating)}</span>` : ""}
              ${detail.quality ? `<span class="meta-tag">${escHtml(detail.quality)}</span>` : ""}
              ${detail.hasSub ? `<span class="meta-tag tag-sub">SUB</span>` : ""}
              ${detail.hasDub ? `<span class="meta-tag tag-dub">DUB</span>` : ""}
              ${detail.score ? `<span class="meta-tag tag-gold">&#9733; ${escHtml(detail.score)}</span>` : ""}
            </div>
            <p class="detail-synopsis">${escHtml(detail.synopsis || "No synopsis available.")}</p>
            <div class="genre-strip">
              ${(detail.genres || [])
                .map((g) => `<a href="/browse?mode=genre&slug=${escHtml(g.slug)}" class="genre-chip" data-link>${escHtml(g.name)}</a>`)
                .join("")}
            </div>
            <div class="detail-specs">
              ${detail.type ? `<div class="spec-item"><span>Type:</span>${escHtml(detail.type)}</div>` : ""}
              ${detail.status ? `<div class="spec-item"><span>Status:</span>${escHtml(detail.status)}</div>` : ""}
              ${detail.premiered ? `<div class="spec-item"><span>Premiered:</span>${escHtml(detail.premiered)}</div>` : ""}
              ${detail.aired ? `<div class="spec-item"><span>Aired:</span>${escHtml(detail.aired)}</div>` : ""}
              ${detail.duration ? `<div class="spec-item"><span>Duration:</span>${escHtml(detail.duration)}</div>` : ""}
              ${detail.episodesTotal ? `<div class="spec-item"><span>Episodes:</span>${escHtml(detail.episodesTotal)}</div>` : ""}
              ${detail.studios?.length ? `<div class="spec-item"><span>Studios:</span>${escHtml(detail.studios.join(", "))}</div>` : ""}
              ${detail.producers?.length ? `<div class="spec-item"><span>Producers:</span>${escHtml(detail.producers.join(", "))}</div>` : ""}
            </div>
          </div>
        </section>

        ${
          related?.length
            ? `
          <section>
            <h2 class="section-title mb-sm">Related Anime</h2>
            <div class="anime-grid">
              ${related
                .map((r) => {
                  const href = r.slug
                    ? `/watch/${escHtml(r.slug)}`
                    : `/browse?mode=filter&keyword=${encodeURIComponent(r.searchKeyword)}`;
                  return `
                    <a class="anime-card" href="${href}" data-link>
                      <div class="card-poster">
                        <img src="${escHtml(r.poster || FALLBACK_POSTER)}" alt="${escHtml(r.title)}" loading="lazy" />
                        ${r.relation ? `<div class="card-badges"><span class="type-pill">${escHtml(r.relation)}</span></div>` : ""}
                      </div>
                      <div class="card-body">
                        <div class="card-title">${escHtml(r.title)}</div>
                        <div class="card-sub">${escHtml((r.meta || []).join(" · "))}</div>
                      </div>
                    </a>
                  `;
                })
                .join("")}
            </div>
          </section>
        `
            : ""
        }

        ${
          detail.recommendations?.length
            ? `
          <section>
            <h2 class="section-title mb-sm">Recommended For You</h2>
            <div class="anime-grid">
              ${detail.recommendations
                .map((r) =>
                  renderCard({
                    ...r,
                    type: r.meta?.[0] || "TV",
                  })
                )
                .join("")}
            </div>
          </section>
        `
            : ""
        }
      </div>
    `;
    applyDynamicStyles(appEl);

    let lastSavedTick = 0;
    const playerStage = document.getElementById("player-stage");
    activePlayer = new AnimePlayer(playerStage, {
      onToast: showToast,
      hasNextEpisode: () => {
        if (!watchState?.currentEp) return false;
        const idx = watchState.episodes.findIndex((e) => e.num === watchState.currentEp.num);
        return idx >= 0 && idx < watchState.episodes.length - 1;
      },
      onNextEpisode: () => stepEpisode(1),
      onRetry: () => {
        if (watchState?.activeSourceToken) {
          watchState.failedTokens.clear();
          playSource(watchState.activeSourceToken);
        }
      },
      onToggleTheater: () => {
        watchState.theater = !watchState.theater;
        document.getElementById("watch-grid")?.classList.toggle("theater", watchState.theater);
      },
      onProgress: (cur, dur) => {
        if (!watchState?.currentEp || !dur) return;
        const now = Date.now();
        if (now - lastSavedTick < 4000) return;
        lastSavedTick = now;
        const watched = getWatchedSet(slug);
        watched.add(String(watchState.currentEp.num));
        upsertHistory({
          slug,
          title: detail.title,
          poster: detail.poster,
          epNum: watchState.currentEp.num,
          currentTime: cur,
          duration: dur,
          watchedEps: [...watched],
        });
      },
      onFatalError: (err) => {
        tryNextFailoverServer(err?.details || "Stream error");
      },
    });

    function renderEpisodesList() {
      const box = document.getElementById("ep-container");
      if (!box) return;
      box.className = watchState.epListMode === "grid" ? "ep-grid" : "ep-list";
      const watchedSet = getWatchedSet(slug);
      const q = watchState.epFilter.trim().toLowerCase();
      let list = episodes;
      if (q) {
        list = episodes.filter(
          (e) =>
            String(e.num).toLowerCase().includes(q) ||
            String(e.title).toLowerCase().includes(q)
        );
      } else if (ranges[watchState.epRangeIdx]) {
        const r = ranges[watchState.epRangeIdx];
        list = episodes.slice(r.start, r.end);
      }

      box.innerHTML = list
        .map((ep) => {
          const isAct = watchState.currentEp && ep.token === watchState.currentEp.token;
          const isWatched = watchedSet.has(String(ep.num));
          if (watchState.epListMode === "grid") {
            return `<button class="ep-btn ${isAct ? "active" : ""} ${isWatched ? "watched" : ""}" data-ep-tok="${escHtml(ep.token)}" title="${escHtml(ep.title)}">${escHtml(ep.num)}</button>`;
          }
          return `
            <button class="ep-btn ep-row-btn ${isAct ? "active" : ""} ${isWatched ? "watched" : ""}" data-ep-tok="${escHtml(ep.token)}">
              <span class="ep-row-num">${escHtml(ep.num)}</span>
              <span class="ep-row-title">${escHtml(ep.title)}</span>
            </button>
          `;
        })
        .join("");

      box.querySelectorAll("[data-ep-tok]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const ep = episodes.find((e) => e.token === btn.dataset.epTok);
          if (ep) selectEpisode(ep);
        });
      });
    }

    function renderServerButtons() {
      const wrap = document.getElementById("server-groups");
      if (!wrap) return;
      const { sub = [], dub = [], hindi = [] } = watchState.servers;
      const row = (label, cls, list) =>
        list.length
          ? `
        <div class="server-row">
          <span class="server-label ${cls}">${label}</span>
          ${list
            .map(
              (sv) =>
                `<button class="server-btn ${sv.token === watchState.activeSourceToken ? "active" : ""}" data-src-tok="${escHtml(sv.token)}" data-lang="${cls}">${escHtml(sv.label)}</button>`
            )
            .join("")}
        </div>
      `
          : "";

      const diag = watchState.servers.hindiDiag || "";
      const diagText =
        watchState.servers.hindiPending
          ? "Checking Hindi..."
          : diag === "no_search_match" || diag === "no_ep_page" || diag === "no_hindi_track" || diag === "no_embed"
          ? `Not available for this episode (${diag})`
          : diag
          ? `Unavailable (${diag})`
          : "Not available for this episode";
      const hindiNote =
        !hindi.length && diag !== "disabled"
          ? `<div class="server-row"><span class="server-label hindi">HIN</span><span class="muted mono-sm">${escHtml(diagText)}</span></div>`
          : "";

      wrap.innerHTML =
        row("SUB", "sub", sub) + row("DUB", "dub", dub) + (row("HIN", "hindi", hindi) || hindiNote) ||
        `<div class="muted mono-sm">No sources available for this episode.</div>`;

      wrap.querySelectorAll(".server-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          watchState.userOverrodeSource = true;
          watchState.activeLang = btn.dataset.lang;
          savePrefs({ preferLang: watchState.activeLang });
          watchState.failedTokens.clear();
          playSource(btn.dataset.srcTok);
        });
      });
    }

    async function playSource(sourceToken) {
      if (!watchState || !sourceToken || signal.aborted) return;
      watchState.activeSourceToken = sourceToken;
      renderServerButtons();

      const dlBtn = document.getElementById("btn-downloads");
      dlBtn?.classList.add("hidden");

      try {
        const ep = watchState.currentEp;
        const liveVideoTime =
          watchState.loadedEpToken === ep?.token &&
          activePlayer?.video &&
          Number.isFinite(activePlayer.video.currentTime) &&
          activePlayer.video.currentTime > 1
            ? activePlayer.video.currentTime
            : 0;

        const stream = await apiPost(
          "/api/playback/source",
          {
            sourceToken,
            prevGrantToken:
              activePlayer?.grantToken || lastStreamGrantToken || popRetiredGrant() || undefined,
          },
          signal
        );
        if (!watchState || signal.aborted) {
          if (stream?.grantToken) releasePlaybackGrant(stream.grantToken);
          return;
        }
        lastStreamGrantToken = stream.grantToken || lastStreamGrantToken;
        saveTabGrant(lastStreamGrantToken);
        const resumeAt = liveVideoTime > 1 ? liveVideoTime : getEpisodeProgress(slug, ep?.num);
        watchState.loadedEpToken = ep?.token || null;

        if (dlBtn && stream.downloadUrl) {
          const dlIssuedAt = Date.now();
          let currentDlPath = stream.downloadUrl;
          dlBtn.href = currentDlPath;
          dlBtn.classList.remove("hidden");
          dlBtn.onclick = async (e) => {
            if (Date.now() - dlIssuedAt < 120_000 || !stream.grantToken) return;
            e.preventDefault();
            try {
              const r = await apiPost("/api/playback/renew", {
                grantToken: stream.grantToken,
                targetPath: currentDlPath,
              });
              if (r?.freshPath) {
                currentDlPath = r.freshPath;
                dlBtn.href = currentDlPath;
                window.location.assign(currentDlPath);
              }
            } catch (err) {
              showToast(err.message || "Download unavailable");
            }
          };
        }

        await activePlayer.loadStream({
          title: `${detail.title} — Episode ${ep?.num || ""}`,
          playlistUrl: stream.streamUrl,
          grantToken: stream.grantToken,
          tokenTtlMs: stream.tokenTtlMs,
          manifestTtlMs: stream.manifestTtlMs,
          preferAudioLang: stream.preferAudioLang || null,
          tracks: stream.tracks,
          thumbnailsVtt: stream.thumbsUrl,
          skip: stream.skip,
          resumeAt,
        });
      } catch (err) {
        if (err.name === "AbortError") return;
        if (err.status === 429 || err.isRateLimit) {
          activePlayer?.showError(err.message);
          showToast(err.message);
          return;
        }
        tryNextFailoverServer(err.message);
      }
    }

    function tryNextFailoverServer(reason) {
      if (!watchState) return;
      watchState.failedTokens.add(watchState.activeSourceToken);
      const langs = ["sub", "dub", "hindi"];
      const order = [watchState.activeLang, ...langs.filter((l) => l !== watchState.activeLang)];
      const pool = order.flatMap((l) =>
        (watchState.servers[l] || []).map((s) => ({ ...s, lang: l }))
      );
      const next = pool.find((s) => !watchState.failedTokens.has(s.token));
      if (next) {
        showToast(`Switching to ${next.label} (${next.lang.toUpperCase()})...`);
        watchState.activeLang = next.lang;
        playSource(next.token);
      } else {
        activePlayer?.showError(`Stream unavailable (${reason})`);
        showToast(`Stream unavailable: ${reason}`);
      }
    }

    async function selectEpisode(ep) {
      watchState.currentEp = ep;
      watchState.userOverrodeSource = false;
      watchState.failedTokens.clear();
      history.replaceState(null, "", `/watch/${slug}/ep-${ep.num}`);
      const epBadge = document.getElementById("crumb-ep-badge");
      if (epBadge) epBadge.textContent = `EP ${ep.num}`;
      renderEpisodesList();

      const watched = getWatchedSet(slug);
      watched.add(String(ep.num));
      upsertHistory({
        slug,
        title: detail.title,
        poster: detail.poster,
        epNum: ep.num,
        currentTime: getEpisodeProgress(slug, ep.num),
        duration: 0,
        watchedEps: [...watched],
      });

      try {
        const servers = await apiPost(
          "/api/playback/options",
          { epToken: ep.token, fast: true },
          signal
        );
        if (!watchState || signal.aborted || watchState.currentEp?.token !== ep.token) return;
        watchState.servers = servers;
        renderServerButtons();

        const loadHindiAsync = () =>
          apiPost("/api/playback/hindi", { epToken: ep.token }, signal)
            .then((hinRes) => {
              if (!watchState || signal.aborted || watchState.currentEp?.token !== ep.token) return;
              watchState.servers.hindi = hinRes?.hindi || [];
              watchState.servers.hindiDiag = hinRes?.hindiDiag || "no_search_match";
              watchState.servers.hindiPending = false;
              renderServerButtons();
              if (!watchState.userOverrodeSource && watchState.activeLang === "hindi") {
                const chosen =
                  watchState.servers.hindi?.[0] ||
                  watchState.servers.sub?.[0] ||
                  watchState.servers.dub?.[0];
                if (chosen) {
                  if (!watchState.servers.hindi?.length) {
                    watchState.activeLang = watchState.servers.sub?.length ? "sub" : "dub";
                  }
                  playSource(chosen.token);
                }
              }
            })
            .catch(() => {
              if (!watchState || signal.aborted || watchState.currentEp?.token !== ep.token) return;
              watchState.servers.hindi = [];
              watchState.servers.hindiDiag = "upstream_error";
              watchState.servers.hindiPending = false;
              renderServerButtons();
              if (!watchState.userOverrodeSource && watchState.activeLang === "hindi") {
                const fallback = watchState.servers.sub?.[0] || watchState.servers.dub?.[0];
                if (fallback) {
                  watchState.activeLang = watchState.servers.sub?.length ? "sub" : "dub";
                  playSource(fallback.token);
                }
              }
            });

        if (servers.hindiPending) {
          loadHindiAsync();
        }

        if (servers.hindiPending && watchState.activeLang === "hindi" && !servers.hindi?.length) {
          // Wait briefly for Hindi probe while keeping SUB/DUB buttons clickable immediately
          return;
        }

        const preferred =
          servers[watchState.activeLang]?.[0] ||
          servers.sub?.[0] ||
          servers.dub?.[0] ||
          servers.hindi?.[0];
        if (preferred) {
          await playSource(preferred.token);
        }
      } catch (err) {
        if (err.name !== "AbortError") {
          showToast(`Playback error: ${err.message}`);
        }
      }
    }

    function stepEpisode(delta) {
      if (!watchState?.currentEp) return;
      const idx = episodes.findIndex((e) => e.token === watchState.currentEp.token);
      const next = episodes[idx + delta];
      if (next) selectEpisode(next);
    }

    document.getElementById("ep-range-sel")?.addEventListener("change", (e) => {
      watchState.epRangeIdx = Number(e.target.value);
      renderEpisodesList();
    });
    document.getElementById("ep-search-input")?.addEventListener("input", (e) => {
      watchState.epFilter = e.target.value;
      renderEpisodesList();
    });
    document.getElementById("btn-ep-view")?.addEventListener("click", (e) => {
      watchState.epListMode = watchState.epListMode === "grid" ? "list" : "grid";
      e.currentTarget.textContent = watchState.epListMode === "grid" ? "List" : "Grid";
      renderEpisodesList();
    });
    document.getElementById("btn-prev-ep")?.addEventListener("click", () => stepEpisode(-1));
    document.getElementById("btn-next-ep")?.addEventListener("click", () => stepEpisode(1));
    document.getElementById("btn-landscape")?.addEventListener("click", () => activePlayer?.toggleFullscreen());

    const bindPrefToggle = (id, key) => {
      document.getElementById(id)?.addEventListener("click", (e) => {
        const cur = getPrefs()[key];
        const next = savePrefs({ [key]: !cur });
        e.currentTarget.classList.toggle("on", next[key]);
        e.currentTarget.setAttribute("aria-pressed", String(next[key]));
      });
    };
    bindPrefToggle("tgl-autoplay", "autoPlay");
    bindPrefToggle("tgl-autonext", "autoNext");
    bindPrefToggle("tgl-autoskip", "autoSkip");

    document.getElementById("tgl-lights")?.addEventListener("click", (e) => {
      watchState.lightsOut = !watchState.lightsOut;
      lightsOverlay.classList.toggle("hidden", !watchState.lightsOut);
      e.currentTarget.classList.toggle("on", watchState.lightsOut);
      e.currentTarget.setAttribute("aria-pressed", String(watchState.lightsOut));
    });
    lightsOverlay.onclick = () => {
      if (!watchState) return;
      watchState.lightsOut = false;
      lightsOverlay.classList.add("hidden");
      const btn = document.getElementById("tgl-lights");
      btn?.classList.remove("on");
      btn?.setAttribute("aria-pressed", "false");
    };

    document.getElementById("btn-save-anime")?.addEventListener("click", (e) => {
      const added = toggleWatchlist({
        slug,
        title: detail.title,
        poster: detail.poster,
        type: detail.type,
      });
      e.currentTarget.textContent = added ? "In My List" : "+ My List";
      updateWatchlistBadge();
      showToast(added ? `Added "${detail.title}" to My List` : `Removed "${detail.title}"`);
    });

    renderEpisodesList();
    if (initialEp) {
      await selectEpisode(initialEp);
    } else {
      document.getElementById("server-groups").innerHTML = `<div class="muted">No episodes released yet.</div>`;
    }
  } catch (err) {
    if (err.name === "AbortError") return;
    appEl.innerHTML = `<div class="empty-box"><h3>Could not load title</h3><p>${escHtml(err.message)}</p><a href="/" class="btn btn-primary btn-sm" data-link>Back Home</a></div>`;
  }
}

function updateActiveNav(pathname) {
  document.querySelectorAll(".nav-link").forEach((a) => {
    const key = a.dataset.nav;
    const isAct =
      (key === "home" && pathname === "/") ||
      (key === "browse" && pathname.startsWith("/browse")) ||
      (key === "schedule" && pathname.startsWith("/schedule")) ||
      (key === "watchlist" && pathname.startsWith("/watchlist"));
    a.classList.toggle("active", isAct);
  });
}

async function route() {
  cleanupView();
  routeAbort = new AbortController();
  const { signal } = routeAbort;
  window.scrollTo({ top: 0, behavior: "instant" });

  const u = new URL(location.href);
  const path = u.pathname;
  updateActiveNav(path);

  if (path === "/" || path === "/home") {
    await renderHome(signal);
  } else if (path === "/browse") {
    await renderBrowse(u.searchParams, signal);
  } else if (path === "/schedule") {
    await renderSchedule(signal);
  } else if (path === "/watchlist") {
    renderWatchlistPage();
  } else if (path.startsWith("/watch/")) {
    const parts = path.replace(/^\/watch\//, "").split("/").filter(Boolean);
    if (parts[0]) {
      await renderWatch(parts[0], parts[1] || null, signal);
    } else {
      navigate("/", true);
    }
  } else {
    navigate("/", true);
  }
}

function showSearchHistoryDropdown() {
  const hist = getSearchHistory();
  if (!hist.length) {
    searchDropdown.classList.add("hidden");
    return;
  }
  searchDropdown.innerHTML = `
    <div class="search-hist-head">
      <span>Recent Searches</span>
      <button type="button" class="search-hist-clear" id="btn-clear-search-hist">Clear</button>
    </div>
    ${hist
      .map(
        (q) => `
      <div class="search-hist-item">
        <button type="button" class="search-hist-query" data-hist-q="${escHtml(q)}">${escHtml(q)}</button>
        <button type="button" class="search-hist-rm" data-hist-rm="${escHtml(q)}" aria-label="Remove search">&times;</button>
      </div>
    `
      )
      .join("")}
  `;
  searchDropdown.classList.remove("hidden");

  document.getElementById("btn-clear-search-hist")?.addEventListener("click", (e) => {
    e.stopPropagation();
    clearSearchHistory();
    searchDropdown.classList.add("hidden");
  });
  searchDropdown.querySelectorAll("[data-hist-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = btn.dataset.histQ;
      searchInput.value = q;
      searchDropdown.classList.add("hidden");
      navigate(`/browse?mode=filter&keyword=${encodeURIComponent(q)}`);
    });
  });
  searchDropdown.querySelectorAll("[data-hist-rm]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      removeSearchHistory(btn.dataset.histRm);
      showSearchHistoryDropdown();
    });
  });
}

document.addEventListener("click", (e) => {
  const link = e.target.closest("a[data-link]");
  if (!link) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = link.getAttribute("href");
  if (!href || href.startsWith("http")) return;
  e.preventDefault();
  searchDropdown.classList.add("hidden");
  navigate(href);
});

searchInput.addEventListener("focus", () => {
  if (searchInput.value.trim().length < 2) {
    showSearchHistoryDropdown();
  }
});

searchInput.addEventListener("input", () => {
  const q = searchInput.value.trim();
  clearTimeout(searchDebounce);
  if (searchAbort) {
    searchAbort.abort();
    searchAbort = null;
  }
  if (q.length < 2) {
    showSearchHistoryDropdown();
    return;
  }
  searchDebounce = setTimeout(async () => {
    searchAbort = new AbortController();
    try {
      const data = await apiGet(`/api/catalog/search?q=${encodeURIComponent(q)}`, searchAbort.signal);
      if (!data.items?.length) {
        searchDropdown.innerHTML = `<div class="muted search-empty">No matches for "${escHtml(q)}"</div>`;
      } else {
        searchDropdown.innerHTML =
          data.items
            .slice(0, 6)
            .map(
              (it) => `
            <a href="/watch/${escHtml(it.slug)}" class="search-hit" data-link data-save-search="${escHtml(q)}">
              <img src="${escHtml(it.poster || FALLBACK_POSTER)}" alt="${escHtml(it.title)}" />
              <div>
                <div class="search-hit-title">${escHtml(it.title)}</div>
                <div class="search-hit-meta">
                  ${it.rating ? `<span>${escHtml(it.rating)}</span>` : ""}
                  ${it.score ? `<span class="tag-gold">&#9733; ${escHtml(it.score)}</span>` : ""}
                  <span>${escHtml(it.type)}</span>
                  ${it.year ? `<span>${escHtml(it.year)}</span>` : ""}
                </div>
              </div>
            </a>
          `
            )
            .join("") +
          `<a href="/browse?mode=filter&keyword=${encodeURIComponent(q)}" class="search-all-link" data-link data-save-search="${escHtml(q)}">View all results for "${escHtml(q)}" &rarr;</a>`;

        searchDropdown.querySelectorAll("[data-save-search]").forEach((a) => {
          a.addEventListener("click", () => {
            pushSearchHistory(a.dataset.saveSearch);
            if (!String(a.getAttribute("href") || "").startsWith("/browse")) {
              searchInput.value = "";
            }
          });
        });
      }
      searchDropdown.classList.remove("hidden");
    } catch (err) {
      if (err.name !== "AbortError") {
        searchDropdown.classList.add("hidden");
      }
    }
  }, 240);
});

searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const q = searchInput.value.trim();
    if (q) {
      pushSearchHistory(q);
      searchDropdown.classList.add("hidden");
      navigate(`/browse?mode=filter&keyword=${encodeURIComponent(q)}`);
    }
  } else if (e.key === "Escape") {
    searchDropdown.classList.add("hidden");
    searchInput.blur();
  }
});

document.addEventListener("click", (e) => {
  if (!e.target.closest(".nav-search-wrap")) {
    searchDropdown.classList.add("hidden");
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
    e.preventDefault();
    searchInput.focus();
  }
});

async function jumpRandomAnime() {
  try {
    const r = await apiGet("/api/catalog/surprise");
    navigate(`/watch/${r.slug}`);
  } catch (err) {
    showToast(err.message);
  }
}

document.getElementById("btn-random")?.addEventListener("click", jumpRandomAnime);
document.getElementById("btn-random-top")?.addEventListener("click", jumpRandomAnime);
document.getElementById("btn-random-mobile")?.addEventListener("click", jumpRandomAnime);

window.addEventListener("popstate", route);

(async function init() {
  const syncSearchPlaceholder = () => {
    if (!searchInput) return;
    searchInput.placeholder =
      window.innerWidth <= 640 ? "Search anime..." : "Search anime, movies, studios...";
  };
  syncSearchPlaceholder();
  window.matchMedia?.("(max-width: 640px)")?.addEventListener?.("change", syncSearchPlaceholder);
  let hadSeenIntro = false;
  try {
    hadSeenIntro = Boolean(sessionStorage.getItem("anisora_intro_seen"));
  } catch {}
  const minIntroPromise = hadSeenIntro ? Promise.resolve() : new Promise((r) => setTimeout(r, 450));
  setSplashProgress(35);
  updateWatchlistBadge();
  startHeaderFaceReel();
  let sessionErr = null;
  try {
    await initSession();
    setSplashProgress(85);
  } catch (err) {
    sessionErr = err;
  }
  if (sessionErr && (sessionErr.status === 429 || sessionErr.isRateLimit)) {
    dismissSplash();
    appEl.innerHTML = `<div class="empty-box"><h3>Please wait a moment</h3><p>${escHtml(sessionErr.message)}</p><button type="button" class="btn btn-primary btn-sm" id="btn-retry-boot">Retry</button></div>`;
    document.getElementById("btn-retry-boot")?.addEventListener("click", () => location.reload());
    return;
  }
  const routeTask = route();
  await minIntroPromise;
  dismissSplash();
  await routeTask;
})();
