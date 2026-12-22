import { TURNSTILE_ENABLED, TURNSTILE_SITE_KEY } from "./config.js";

function escAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const INDEX_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="clckd" content="8895f4c7ca6b3268dbfecd910ea0ac27" />
  <title>AniSora — Cinema Streaming</title>
  <link rel="preload" as="image" href="/assets/cinema-stage.webp" type="image/webp" fetchpriority="high" />
  <link rel="preconnect" href="https://challenges.cloudflare.com" crossorigin />
  <link rel="dns-prefetch" href="https://challenges.cloudflare.com" />
  <link rel="stylesheet" href="/styles.css?v=20261222a" />
  <link rel="modulepreload" href="/js/app.js?v=20261222a" />
  <link rel="modulepreload" href="/js/api.js?v=20261222a" />
  <link rel="modulepreload" href="/js/player.js?v=20261222a" />
</head>
<body data-ts-sitekey="__ANISORA_TS_SITEKEY__">
  <!-- Extreme Anime Cinema Opening Entrance -->
  <div id="boot-splash" class="boot-splash" aria-hidden="true">
    <div class="splash-backdrop" aria-hidden="true">
      <img class="splash-keyart" src="/assets/cinema-stage.webp" alt="" decoding="async" fetchpriority="high" />
      <div class="splash-aurora"></div>
      <div class="splash-speedlines"></div>
      <div class="splash-kanji-bg">アニソラ <span>異世界劇場</span></div>
      <div class="splash-slash"></div>
      <div class="splash-petals">
        <span class="petal p1"></span>
        <span class="petal p2"></span>
        <span class="petal p3"></span>
        <span class="petal p4"></span>
        <span class="petal p5"></span>
        <span class="petal p6"></span>
      </div>
      <div class="splash-manga-strip">
        <div class="manga-panel mp-1"><img src="/assets/faces/face-2.png" alt="" decoding="async" /></div>
        <div class="manga-panel mp-2"><img src="/assets/faces/face-3.png" alt="" decoding="async" /></div>
        <div class="manga-panel mp-3"><img src="/assets/faces/face-5.png" alt="" decoding="async" /></div>
        <div class="manga-panel mp-4"><img src="/assets/faces/face-6.png" alt="" decoding="async" /></div>
        <div class="manga-panel mp-5"><img src="/assets/faces/face-8.png" alt="" decoding="async" /></div>
      </div>
      <div class="splash-vignette"></div>
      <div class="splash-letterbox-top"></div>
      <div class="splash-letterbox-bot"></div>
    </div>
    <div class="splash-inner">
      <div class="splash-kicker">&#31532;&#19968;&#24149; &middot; ANIME PREMIERE</div>
      <div class="splash-mark">
        <svg class="splash-sigil-svg" viewBox="0 0 160 160" aria-hidden="true">
          <circle cx="80" cy="80" r="74" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="6 6" />
          <circle cx="80" cy="80" r="62" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="22 8 4 8" />
          <polygon points="80,10 140,45 140,115 80,150 20,115 20,45" fill="none" stroke="currentColor" stroke-width="0.9" opacity="0.55" />
          <polygon points="80,150 140,45 20,45" fill="none" stroke="currentColor" stroke-width="0.8" opacity="0.35" />
          <polygon points="80,10 140,115 20,115" fill="none" stroke="currentColor" stroke-width="0.8" opacity="0.35" />
        </svg>
        <span class="splash-orbit splash-orbit-outer"></span>
        <span class="splash-orbit splash-orbit-inner"></span>
        <div class="splash-face-reel">
          <img class="splash-face-img" src="/assets/faces/face-1.png" alt="" decoding="async" />
        </div>
      </div>
      <div class="splash-wordmark">ANI<span>SORA</span></div>
      <div class="splash-sub">&#30064;&#19990;&#30028;&#12450;&#12491;&#12513;&#12471;&#12450;&#12479;&#12540; &middot; STREAM VAULT</div>
      <div class="splash-track"><div id="splash-progress" class="splash-fill"></div></div>
      <div class="splash-status">Opening theater projection &amp; HD vault...</div>
    </div>
    <button type="button" id="splash-skip" class="splash-skip" aria-label="Skip intro">Skip Intro &#9656;</button>
  </div>

  <div id="lights-overlay" class="lights-overlay hidden"></div>

  <div class="app-frame">
    <!-- Desktop Left Cinema Rail -->
    <aside class="side-rail" aria-label="Primary navigation">
      <a href="/" class="rail-brand" data-link title="AniSora Home">
        <span class="brand-monogram">A<span>S</span></span>
      </a>

      <nav class="rail-nav" id="nav-links" aria-label="Main menu">
        <a href="/" class="nav-link rail-item" data-link data-nav="home">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 10.5L12 3l9 7.5"></path>
            <path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-5.5h3V21H18a1 1 0 0 0 1-1V9.5"></path>
          </svg>
          <span>Discover</span>
        </a>
        <a href="/browse" class="nav-link rail-item" data-link data-nav="browse">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1.5"></rect>
            <rect x="14" y="3" width="7" height="7" rx="1.5"></rect>
            <rect x="3" y="14" width="7" height="7" rx="1.5"></rect>
            <rect x="14" y="14" width="7" height="7" rx="1.5"></rect>
          </svg>
          <span>Catalog</span>
        </a>
        <a href="/schedule" class="nav-link rail-item" data-link data-nav="schedule">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4.5" width="18" height="16.5" rx="2.5"></rect>
            <line x1="16" y1="2.5" x2="16" y2="6.5"></line>
            <line x1="8" y1="2.5" x2="8" y2="6.5"></line>
            <line x1="3" y1="10" x2="21" y2="10"></line>
          </svg>
          <span>Schedule</span>
        </a>
        <a href="/watchlist" class="nav-link rail-item" data-link data-nav="watchlist">
          <span class="rail-icon-wrap">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21l-7-4.5L5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
            </svg>
            <span id="watchlist-count" class="badge-pill hidden">0</span>
          </span>
          <span>My List</span>
        </a>
      </nav>

      <div class="rail-bottom">
        <button id="btn-random" class="rail-item rail-btn" title="Jump to a random anime" aria-label="Random anime">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="16 3 21 3 21 8"></polyline>
            <line x1="4" y1="20" x2="21" y2="3"></line>
            <polyline points="21 16 21 21 16 21"></polyline>
            <line x1="15" y1="15" x2="21" y2="21"></line>
            <line x1="4" y1="4" x2="9" y2="9"></line>
          </svg>
          <span>Surprise</span>
        </button>
      </div>
    </aside>

    <!-- Content Workspace -->
    <div class="workspace-col">
      <header class="topbar">
        <div class="topbar-inner">
          <a href="/" class="brand-header" data-link aria-label="AniSora Home">
            <span class="face-reel" id="brand-face-reel" aria-hidden="true">
              <img class="face-img active" id="brand-face-a" src="/assets/faces/face-1.png" alt="" decoding="async" />
              <img class="face-img" id="brand-face-b" alt="" decoding="async" />
            </span>
            <span class="brand-lockup">
              <span class="brand-text">ANI<span>SORA</span></span>
              <span class="brand-now-title" id="brand-face-label">Levi Ackerman</span>
            </span>
          </a>

          <div class="nav-search-wrap">
            <div class="search-box">
              <svg class="search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="7.5"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input
                id="global-search"
                type="search"
                placeholder="Search anime, movies, studios..."
                autocomplete="off"
                aria-label="Search anime"
              />
              <kbd class="search-kbd">/</kbd>
            </div>
            <div id="search-dropdown" class="search-dropdown hidden" role="listbox" aria-label="Search suggestions"></div>
          </div>

          <div class="topbar-actions">
            <a href="/browse?mode=feed&slug=most-viewed" class="top-pill-link" data-link>Trending</a>
            <button id="btn-random-top" class="btn-top-surprise" title="Surprise Me" aria-label="Surprise anime">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="16 3 21 3 21 8"></polyline>
                <line x1="4" y1="20" x2="21" y2="3"></line>
                <polyline points="21 16 21 21 16 21"></polyline>
                <line x1="15" y1="15" x2="21" y2="21"></line>
              </svg>
              <span>Random</span>
            </button>
          </div>
        </div>
      </header>

      <main id="app" class="app-main" tabindex="-1"></main>

      <footer class="footer">
        <div class="footer-inner">
          <div class="footer-brand">
            <strong>ANI<span>SORA</span></strong>
            <span>Curated HD Anime Cinema &amp; Weekly Simulcast Guide</span>
          </div>
          <div class="footer-links">
            <a href="/browse?mode=feed&slug=latest-updated" data-link>Latest Updated</a>
            <a href="/browse?mode=feed&slug=most-viewed" data-link>Most Viewed</a>
            <a href="/browse?mode=az&letter=A" data-link>A–Z Index</a>
            <a href="/schedule" data-link>Airing Schedule</a>
          </div>
        </div>
      </footer>
    </div>
  </div>

  <!-- Mobile Bottom Navigation Dock -->
  <nav class="mobile-dock" aria-label="Mobile navigation">
    <a href="/" class="nav-link dock-btn" data-link data-nav="home">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 10.5L12 3l9 7.5"></path>
        <path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-5.5h3V21H18a1 1 0 0 0 1-1V9.5"></path>
      </svg>
      <span>Home</span>
    </a>
    <a href="/browse" class="nav-link dock-btn" data-link data-nav="browse">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="3" width="7" height="7" rx="1.5"></rect>
        <rect x="14" y="3" width="7" height="7" rx="1.5"></rect>
        <rect x="3" y="14" width="7" height="7" rx="1.5"></rect>
        <rect x="14" y="14" width="7" height="7" rx="1.5"></rect>
      </svg>
      <span>Catalog</span>
    </a>
    <a href="/schedule" class="nav-link dock-btn" data-link data-nav="schedule">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4.5" width="18" height="16.5" rx="2.5"></rect>
        <line x1="16" y1="2.5" x2="16" y2="6.5"></line>
        <line x1="8" y1="2.5" x2="8" y2="6.5"></line>
        <line x1="3" y1="10" x2="21" y2="10"></line>
      </svg>
      <span>Schedule</span>
    </a>
    <a href="/watchlist" class="nav-link dock-btn" data-link data-nav="watchlist">
      <span class="rail-icon-wrap">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21l-7-4.5L5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
        </svg>
        <span id="mobile-watchlist-count" class="badge-pill hidden">0</span>
      </span>
      <span>My List</span>
    </a>
    <button type="button" id="btn-random-mobile" class="dock-btn dock-action" aria-label="Random anime">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="16 3 21 3 21 8"></polyline>
        <line x1="4" y1="20" x2="21" y2="3"></line>
        <polyline points="21 16 21 21 16 21"></polyline>
        <line x1="15" y1="15" x2="21" y2="21"></line>
      </svg>
      <span>Random</span>
    </button>
  </nav>

  <div id="turnstile-gate" class="turnstile-gate hidden" role="dialog" aria-modal="true" aria-labelledby="ts-gate-title">
    <img class="ts-gate-bg" src="/assets/cinema-stage.webp" alt="" decoding="async" />
    <div class="ts-gate-glow" aria-hidden="true"></div>
    <div class="ts-gate-card">
      <div class="ts-gate-badge">Security Shield</div>
      <div class="ts-gate-brand">ANI<span>SORA</span></div>
      <h2 id="ts-gate-title" class="ts-gate-title">Browser Verification</h2>
      <p class="ts-gate-desc">Quick automated check to keep streams fast and ad-free.</p>
      <div id="ts-widget-host" class="ts-widget-host"></div>
      <button type="button" id="ts-retry-btn" class="btn btn-secondary btn-sm hidden">Retry Verification</button>
    </div>
  </div>

  <div id="toast-stack" class="toast-stack" aria-live="polite"></div>

  <script src="/vendor/hls.min.js" integrity="sha384-kqf4ZKI5AM+fvZuyj7nbPDG0LXdRgqKLKIynahoa2IKnJg+AriNxVQ8TouE6iYau" crossorigin="anonymous"></script>
  <script type="module" src="/js/app.js?v=20261222a"></script>
</body>
</html>
`;

export function renderIndexHtml(siteKey = TURNSTILE_ENABLED ? TURNSTILE_SITE_KEY : "") {
  return INDEX_TEMPLATE.replace("__ANISORA_TS_SITEKEY__", escAttr(siteKey));
}

export const INDEX_HTML = renderIndexHtml();
