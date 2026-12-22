import { apiPost, escHtml, formatTime, getPrefs, SAFE_IMG_PATH_RE, savePrefs } from "./api.js?v=20261222a";

const ICON_PLAY = `<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`;
const ICON_PAUSE = `<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`;
const ICON_VOL = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path></svg>`;
const ICON_MUTED = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`;
const ICON_REWIND = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 19l-9-7 9-7v14z"></path><path d="M22 19l-9-7 9-7v14z"></path></svg>`;
const ICON_FORWARD = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5l9 7-9 7V5z"></path><path d="M2 5l9 7-9 7V5z"></path></svg>`;
const ICON_THEATER = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"></rect><line x1="15" y1="5" x2="15" y2="19"></line></svg>`;
const ICON_FULLSCREEN = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`;

function parseVttTime(ts) {
  const parts = String(ts).trim().split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

async function loadThumbnailCues(vttUrl) {
  try {
    const res = await fetch(vttUrl);
    if (!res.ok) return [];
    const text = await res.text();
    const lines = text.split(/\r?\n/);
    const cues = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.includes("-->")) continue;
      const [sStr, eStr] = line.split("-->").map((x) => x.trim());
      const refLine = (lines[i + 1] || "").trim();
      if (!refLine) continue;
      const [imgUrl, hash] = refLine.split("#");
      if (!SAFE_IMG_PATH_RE.test(imgUrl)) continue;
      const xywh = hash?.match(/xywh=(\d+),(\d+),(\d+),(\d+)/);
      cues.push({
        start: parseVttTime(sStr),
        end: parseVttTime(eStr),
        imgUrl,
        x: xywh ? Math.min(4096, Number(xywh[1])) : 0,
        y: xywh ? Math.min(4096, Number(xywh[2])) : 0,
        w: xywh ? Math.min(1024, Number(xywh[3])) : 160,
        h: xywh ? Math.min(1024, Number(xywh[4])) : 90,
      });
    }
    return cues;
  } catch {
    return [];
  }
}

function createRenewingLoader(player, BaseLoader) {
  return class RenewingHlsLoader extends BaseLoader {
    constructor(config) {
      super(config);
      this._anisoraAborted = false;
    }

    abort() {
      this._anisoraAborted = true;
      if (typeof super.abort === "function") {
        super.abort();
      }
    }

    async load(context, config, callbacks) {
      this._anisoraAborted = false;
      this.context = context;
      this.callbacks = callbacks;
      const capturedGrant = player.grantToken;
      const runLoad = async () => {
        let alreadyExpired = false;
        try {
          if (player.destroyed || this._anisoraAborted) return;
          const u = new URL(context.url, location.origin);
          if (u.origin === location.origin && (u.pathname.startsWith("/m/") || u.pathname.startsWith("/sg/"))) {
            const ttl = u.pathname.startsWith("/m/") ? player.manifestTtlMs : player.tokenTtlMs;
            const issuedAt = player.urlIssuedAt.get(u.pathname) ?? player.streamIssuedAt;
            const ageMs = Date.now() - issuedAt;
            alreadyExpired = ageMs >= Math.max(30_000, ttl - 5_000);
            if (
              capturedGrant &&
              player.grantToken === capturedGrant &&
              ageMs >= Math.max(30_000, ttl - 45_000)
            ) {
              const freshPath = await player.renewMediaPath(u.pathname);
              if (this._anisoraAborted || player.destroyed || player.grantToken !== capturedGrant) return;
              context.url = new URL(freshPath, location.origin).href;
            }
          }
        } catch (err) {
          if (this._anisoraAborted || player.destroyed || player.grantToken !== capturedGrant) {
            return;
          }
          if (err?.isRateLimit || err?.status === 429 || alreadyExpired) {
            context._anisoraNoRetry = true;
            callbacks.onError(
              { code: err?.status || 403, text: err?.message || "Playback renewal failed" },
              context,
              null,
              this.stats
            );
            return;
          }
        }

        if (this._anisoraAborted || player.destroyed) return;

        const wrappedCallbacks = {
          ...callbacks,
          onSuccess: (response, stats, ctx, networkDetails) => {
            try {
              const resPath = new URL(ctx.url, location.origin).pathname;
              if (resPath.startsWith("/m/") && typeof response?.data === "string") {
                const now = Date.now();
                for (const line of response.data.split(/\r?\n/)) {
                  const t = line.trim();
                  if (t.startsWith("/m/") || t.startsWith("/sg/")) {
                    if (player.urlIssuedAt.size > 1200) player.urlIssuedAt.clear();
                    player.urlIssuedAt.set(t, now);
                  }
                }
              }
            } catch {}
            callbacks.onSuccess(response, stats, ctx, networkDetails);
          },
          onError: async (response, ctx, networkDetails, stats) => {
            const code = response?.code;
            if (
              (code === 401 || code === 403) &&
              !ctx._anisoraRetried &&
              !ctx._anisoraNoRetry &&
              capturedGrant &&
              player.grantToken === capturedGrant &&
              !player.destroyed &&
              !this._anisoraAborted
            ) {
              ctx._anisoraRetried = true;
              try {
                const oldPath = new URL(ctx.url, location.origin).pathname;
                const freshPath = await player.renewMediaPath(oldPath);
                if (this._anisoraAborted || player.destroyed || player.grantToken !== capturedGrant) return;
                ctx.url = new URL(freshPath, location.origin).href;
                super.load(ctx, config, wrappedCallbacks);
                return;
              } catch {}
            }
            callbacks.onError(response, ctx, networkDetails, stats);
          },
        };

        super.load(context, config, wrappedCallbacks);
      };

      runLoad();
    }
  };
}

export class AnimePlayer {
  constructor(stageEl, callbacks = {}) {
    this.stage = stageEl;
    this.callbacks = callbacks;
    this.hls = null;
    this.thumbCues = [];
    this.skip = { intro: null, outro: null };
    this.autoSkippedIntro = false;
    this.autoSkippedOutro = false;
    this.upNextTimer = null;
    this.hideControlsTimer = null;
    this.touchTimer = null;
    this.keepAliveTimer = null;
    this.lastTapTime = 0;
    this.lastTapSide = "";
    this.destroyed = false;
    this.grantToken = null;
    this.tokenTtlMs = 180_000;
    this.manifestTtlMs = 300_000;
    this.streamIssuedAt = 0;
    this.urlIssuedAt = new Map();
    this.inflightRenews = new Map();

    this.renderShell();
    this.bindEvents();
  }

  async renewMediaPath(targetPath) {
    if (!this.grantToken || this.destroyed) {
      throw new Error("Playback session ended");
    }
    const existing = this.inflightRenews.get(targetPath);
    if (existing) return existing;

    const task = (async () => {
      const res = await apiPost("/api/playback/renew", {
        grantToken: this.grantToken,
        targetPath,
      });
      const freshPath = res?.freshPath || targetPath;
      this.urlIssuedAt.set(freshPath, Date.now());
      return freshPath;
    })();

    this.inflightRenews.set(targetPath, task);
    try {
      return await task;
    } finally {
      this.inflightRenews.delete(targetPath);
    }
  }

  renderShell() {
    this.stage.innerHTML = `
      <video playsinline crossorigin="anonymous"></video>
      <div class="subtitle-overlay" data-role="sub-overlay" aria-live="polite"></div>
      <div class="touch-seek-badge hidden" data-role="touch-badge"></div>
      <div class="player-overlay-top">
        <div class="player-now-title" data-role="title"></div>
      </div>
      <div class="player-spinner hidden" data-role="spinner"><div class="spinner-ring"></div></div>
      <div class="player-error-overlay hidden" data-role="error-box">
        <div>
          <div class="player-err-title" data-role="error-msg">Stream unavailable</div>
          <button class="btn btn-primary btn-sm" data-role="retry-btn">Retry Source</button>
        </div>
      </div>
      <button class="skip-pill hidden" data-role="skip-btn"></button>
      <div class="upnext-banner hidden" data-role="upnext">
        <div>
          <div class="muted upnext-kicker">Up Next</div>
          <div class="upnext-title" data-role="upnext-label"></div>
        </div>
        <button class="btn btn-primary btn-sm" data-role="upnext-go">Play Now</button>
        <button class="btn btn-ghost btn-sm" data-role="upnext-cancel">Cancel</button>
      </div>
      <div class="player-controls">
        <div class="seek-wrap" data-role="seek-wrap" role="slider" aria-label="Seek timeline" tabindex="0">
          <div class="seek-bar" data-role="seek-bar">
            <div class="seek-buffer" data-role="seek-buffer"></div>
            <div class="seek-marker hidden" data-role="marker-intro"></div>
            <div class="seek-marker hidden" data-role="marker-outro"></div>
            <div class="seek-fill" data-role="seek-fill"></div>
          </div>
          <div class="seek-thumb-preview hidden" data-role="thumb-preview">
            <div class="seek-thumb-img" data-role="thumb-img"></div>
            <div class="seek-thumb-time" data-role="thumb-time">0:00</div>
          </div>
        </div>
        <div class="ctrl-row">
          <div class="ctrl-left">
            <button class="ctrl-btn" data-role="play" title="Play/Pause (Space)" aria-label="Play">${ICON_PLAY}</button>
            <button class="ctrl-btn" data-role="rewind" title="-10s (J)" aria-label="Rewind 10 seconds">${ICON_REWIND}<span>10s</span></button>
            <button class="ctrl-btn" data-role="forward" title="+10s (L)" aria-label="Forward 10 seconds"><span>10s</span>${ICON_FORWARD}</button>
            <button class="ctrl-btn" data-role="mute" title="Mute (M)" aria-label="Toggle mute">${ICON_VOL}</button>
            <input type="range" min="0" max="1" step="0.05" class="vol-slider" data-role="vol" aria-label="Volume" />
            <span class="time-readout" data-role="time">0:00 / 0:00</span>
          </div>
          <div class="ctrl-right">
            <select class="ctrl-select hidden" data-role="audio" title="Audio Language" aria-label="Audio language"></select>
            <select class="ctrl-select" data-role="subs" title="Subtitles" aria-label="Subtitles"><option value="-1">CC Off</option></select>
            <select class="ctrl-select" data-role="quality" title="Quality" aria-label="Video quality"><option value="-1">Auto</option></select>
            <select class="ctrl-select" data-role="speed" title="Playback Speed" aria-label="Playback speed">
              <option value="0.5">0.5x</option>
              <option value="0.75">0.75x</option>
              <option value="1" selected>1x</option>
              <option value="1.25">1.25x</option>
              <option value="1.5">1.5x</option>
              <option value="2">2x</option>
            </select>
            <button class="ctrl-btn" data-role="theater" title="Theater Mode (T)" aria-label="Theater Mode">${ICON_THEATER}</button>
            <button class="ctrl-btn" data-role="fullscreen" title="Fullscreen / Rotate Landscape (F)" aria-label="Fullscreen and Rotate Landscape">${ICON_FULLSCREEN}</button>
          </div>
        </div>
      </div>
    `;

    const q = (role) => this.stage.querySelector(`[data-role="${role}"]`);
    this.video = this.stage.querySelector("video");
    this.el = {
      subOverlay: q("sub-overlay"),
      touchBadge: q("touch-badge"),
      title: q("title"),
      spinner: q("spinner"),
      errorBox: q("error-box"),
      errorMsg: q("error-msg"),
      retryBtn: q("retry-btn"),
      skipBtn: q("skip-btn"),
      upnext: q("upnext"),
      upnextLabel: q("upnext-label"),
      upnextGo: q("upnext-go"),
      upnextCancel: q("upnext-cancel"),
      seekWrap: q("seek-wrap"),
      seekBar: q("seek-bar"),
      seekBuffer: q("seek-buffer"),
      seekFill: q("seek-fill"),
      markerIntro: q("marker-intro"),
      markerOutro: q("marker-outro"),
      thumbPreview: q("thumb-preview"),
      thumbImg: q("thumb-img"),
      thumbTime: q("thumb-time"),
      play: q("play"),
      rewind: q("rewind"),
      forward: q("forward"),
      mute: q("mute"),
      vol: q("vol"),
      time: q("time"),
      audio: q("audio"),
      subs: q("subs"),
      quality: q("quality"),
      speed: q("speed"),
      theater: q("theater"),
      fullscreen: q("fullscreen"),
    };

    const prefs = getPrefs();
    this.video.volume = prefs.volume ?? 1;
    this.el.vol.value = String(this.video.volume);
    this.updateMuteLabel();
  }

  showTouchFeedback(side, text) {
    this.el.touchBadge.textContent = text;
    this.el.touchBadge.className = `touch-seek-badge ${side}`;
    clearTimeout(this.touchTimer);
    this.touchTimer = setTimeout(() => {
      this.el.touchBadge.classList.add("hidden");
    }, 650);
  }

  showError(msg) {
    this.el.spinner.classList.add("hidden");
    this.el.errorMsg.textContent = msg || "Stream unavailable";
    this.el.errorBox.classList.remove("hidden");
  }

  bindEvents() {
    const v = this.video;

    const syncPlayState = () => {
      const paused = v.paused;
      this.stage.classList.toggle("paused", paused);
      this.el.play.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
      this.el.play.setAttribute("aria-label", paused ? "Play" : "Pause");
    };

    v.addEventListener("play", syncPlayState);
    v.addEventListener("pause", syncPlayState);
    v.addEventListener("waiting", () => this.el.spinner.classList.remove("hidden"));
    v.addEventListener("playing", () => this.el.spinner.classList.add("hidden"));
    v.addEventListener("canplay", () => this.el.spinner.classList.add("hidden"));
    v.addEventListener("click", () => this.togglePlay());
    v.addEventListener("dblclick", () => this.toggleFullscreen());

    v.addEventListener(
      "touchend",
      (e) => {
        if (e.changedTouches.length !== 1) return;
        const now = Date.now();
        const rect = this.stage.getBoundingClientRect();
        const relX = (e.changedTouches[0].clientX - rect.left) / rect.width;
        const side = relX < 0.35 ? "left" : relX > 0.65 ? "right" : "center";

        if (side !== "center" && now - this.lastTapTime < 300 && this.lastTapSide === side) {
          e.preventDefault();
          const delta = side === "left" ? -10 : 10;
          this.seekBy(delta);
          this.showTouchFeedback(side, delta < 0 ? "-10s" : "+10s");
          this.lastTapTime = 0;
        } else {
          this.lastTapTime = now;
          this.lastTapSide = side;
        }
      },
      { passive: false }
    );

    v.addEventListener("timeupdate", () => {
      const dur = v.duration || 0;
      const cur = v.currentTime || 0;
      const pct = dur > 0 ? (cur / dur) * 100 : 0;
      this.el.seekFill.style.width = `${pct}%`;
      this.el.time.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
      this.updateMarkers(dur);
      this.checkSkipWindows(cur);
      this.callbacks.onProgress?.(cur, dur);
    });

    v.addEventListener("progress", () => {
      const dur = v.duration || 0;
      if (dur > 0 && v.buffered.length > 0) {
        const end = v.buffered.end(v.buffered.length - 1);
        this.el.seekBuffer.style.width = `${Math.min(100, (end / dur) * 100)}%`;
      }
    });

    v.addEventListener("ended", () => {
      this.handleEnded();
    });

    this.el.retryBtn.addEventListener("click", () => {
      this.el.errorBox.classList.add("hidden");
      this.callbacks.onRetry?.();
    });

    this.el.play.addEventListener("click", () => this.togglePlay());
    this.el.rewind.addEventListener("click", () => this.seekBy(-10));
    this.el.forward.addEventListener("click", () => this.seekBy(10));
    this.el.mute.addEventListener("click", () => {
      v.muted = !v.muted;
      this.updateMuteLabel();
    });
    this.el.vol.addEventListener("input", (e) => {
      v.volume = Number(e.target.value);
      v.muted = v.volume === 0;
      savePrefs({ volume: v.volume });
      this.updateMuteLabel();
    });

    this.el.speed.addEventListener("change", (e) => {
      v.playbackRate = Number(e.target.value);
    });

    this.el.quality.addEventListener("change", (e) => {
      if (this.hls) {
        this.hls.currentLevel = Number(e.target.value);
      }
    });

    this.el.audio.addEventListener("change", (e) => {
      if (this.hls) {
        this.hls.audioTrack = Number(e.target.value);
      }
    });

    this.el.subs.addEventListener("change", (e) => {
      const idx = Number(e.target.value);
      for (let i = 0; i < v.textTracks.length; i++) {
        v.textTracks[i].mode = i === idx ? "hidden" : "disabled";
      }
      this.renderActiveCues();
    });

    this.el.theater.addEventListener("click", () => this.callbacks.onToggleTheater?.());
    this.el.fullscreen.addEventListener("click", () => this.toggleFullscreen());

    this.el.skipBtn.addEventListener("click", () => this.performActiveSkip());
    this.el.upnextGo.addEventListener("click", () => {
      this.cancelUpNext();
      this.callbacks.onNextEpisode?.();
    });
    this.el.upnextCancel.addEventListener("click", () => this.cancelUpNext());

    const scrub = (clientX) => {
      const rect = this.el.seekBar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      if (v.duration) v.currentTime = ratio * v.duration;
    };
    let scrubbing = false;
    this.el.seekWrap.addEventListener("mousedown", (e) => {
      scrubbing = true;
      scrub(e.clientX);
    });
    this.onMouseMove = (e) => {
      if (scrubbing) scrub(e.clientX);
    };
    this.onMouseUp = () => {
      scrubbing = false;
    };
    window.addEventListener("mousemove", this.onMouseMove);
    window.addEventListener("mouseup", this.onMouseUp);

    this.el.seekWrap.addEventListener("mousemove", (e) => {
      const dur = v.duration || 0;
      if (!dur) return;
      const rect = this.el.seekBar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const hoverSec = ratio * dur;
      this.el.thumbTime.textContent = formatTime(hoverSec);
      this.el.thumbPreview.style.left = `${ratio * 100}%`;

      const cue = this.thumbCues.find((c) => hoverSec >= c.start && hoverSec <= c.end);
      if (cue && SAFE_IMG_PATH_RE.test(String(cue.imgUrl || ""))) {
        this.el.thumbImg.style.display = "block";
        this.el.thumbImg.style.width = `${cue.w}px`;
        this.el.thumbImg.style.height = `${cue.h}px`;
        this.el.thumbImg.style.backgroundImage = `url("${cue.imgUrl}")`;
        this.el.thumbImg.style.backgroundPosition = `-${cue.x}px -${cue.y}px`;
      } else {
        this.el.thumbImg.style.display = "none";
      }
      this.el.thumbPreview.classList.remove("hidden");
    });
    this.el.seekWrap.addEventListener("mouseleave", () => {
      this.el.thumbPreview.classList.add("hidden");
    });

    const pokeControls = () => {
      this.stage.classList.remove("controls-hidden");
      clearTimeout(this.hideControlsTimer);
      if (!v.paused) {
        this.hideControlsTimer = setTimeout(() => {
          this.stage.classList.add("controls-hidden");
        }, 2600);
      }
    };
    this.stage.addEventListener("mousemove", pokeControls);
    this.stage.addEventListener("touchstart", pokeControls, { passive: true });

    this.onKeyDown = (e) => {
      if (this.destroyed) return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      switch (e.key.toLowerCase()) {
        case " ":
        case "k":
          e.preventDefault();
          this.togglePlay();
          break;
        case "f":
          e.preventDefault();
          this.toggleFullscreen();
          break;
        case "m":
          v.muted = !v.muted;
          this.updateMuteLabel();
          break;
        case "arrowleft":
          e.preventDefault();
          this.seekBy(-5);
          break;
        case "arrowright":
          e.preventDefault();
          this.seekBy(5);
          break;
        case "j":
          this.seekBy(-10);
          break;
        case "l":
          this.seekBy(10);
          break;
        case "s":
          this.performActiveSkip();
          break;
        case "n":
          this.callbacks.onNextEpisode?.();
          break;
        case "t":
          this.callbacks.onToggleTheater?.();
          break;
      }
    };
    window.addEventListener("keydown", this.onKeyDown);

    this.onFsChange = () => {
      const activeFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      if (!activeFs) {
        try {
          screen.orientation?.unlock?.();
        } catch {}
      }
    };
    document.addEventListener("fullscreenchange", this.onFsChange);
    document.addEventListener("webkitfullscreenchange", this.onFsChange);
  }

  updateMuteLabel() {
    const muted = this.video.muted || this.video.volume === 0;
    this.el.mute.innerHTML = muted ? ICON_MUTED : ICON_VOL;
    this.el.mute.setAttribute("aria-label", muted ? "Unmute" : "Mute");
  }

  togglePlay() {
    if (this.video.paused) {
      this.video.play().catch(() => {});
    } else {
      this.video.pause();
    }
  }

  seekBy(delta) {
    if (!Number.isFinite(this.video.duration)) return;
    this.video.currentTime = Math.max(0, Math.min(this.video.duration, this.video.currentTime + delta));
  }

  async toggleFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      try {
        screen.orientation?.unlock?.();
      } catch {}
      if (document.exitFullscreen) {
        await document.exitFullscreen().catch(() => {});
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
      return;
    }

    if (this.stage.requestFullscreen) {
      await this.stage.requestFullscreen().catch(() => {});
    } else if (this.stage.webkitRequestFullscreen) {
      this.stage.webkitRequestFullscreen();
    } else if (this.video.webkitEnterFullscreen) {
      this.video.webkitEnterFullscreen();
    }

    if (window.innerWidth <= 1024) {
      try {
        await screen.orientation?.lock?.("landscape");
      } catch {}
    }
  }

  updateMarkers(dur) {
    if (!dur) return;
    const setMarker = (el, range) => {
      if (!range) {
        el.classList.add("hidden");
        return;
      }
      const left = Math.max(0, Math.min(100, (range[0] / dur) * 100));
      const width = Math.max(0.5, Math.min(100 - left, ((range[1] - range[0]) / dur) * 100));
      el.style.left = `${left}%`;
      el.style.width = `${width}%`;
      el.classList.remove("hidden");
    };
    setMarker(this.el.markerIntro, this.skip.intro);
    setMarker(this.el.markerOutro, this.skip.outro);
  }

  checkSkipWindows(cur) {
    const prefs = getPrefs();
    const inIntro =
      this.skip.intro && cur >= this.skip.intro[0] && cur < this.skip.intro[1] - 1;
    const inOutro =
      this.skip.outro && cur >= this.skip.outro[0] && cur < this.skip.outro[1] - 1;

    if (inIntro) {
      if (prefs.autoSkip && !this.autoSkippedIntro) {
        this.autoSkippedIntro = true;
        this.video.currentTime = this.skip.intro[1];
        this.callbacks.onToast?.("Auto-skipped intro");
        return;
      }
      this.el.skipBtn.textContent = "Skip Intro ->";
      this.el.skipBtn.dataset.target = String(this.skip.intro[1]);
      this.el.skipBtn.classList.remove("hidden");
    } else if (inOutro) {
      if (prefs.autoSkip && !this.autoSkippedOutro) {
        this.autoSkippedOutro = true;
        this.video.currentTime = this.skip.outro[1];
        this.callbacks.onToast?.("Auto-skipped outro");
        return;
      }
      this.el.skipBtn.textContent = "Skip Outro ->";
      this.el.skipBtn.dataset.target = String(this.skip.outro[1]);
      this.el.skipBtn.classList.remove("hidden");
    } else {
      this.el.skipBtn.classList.add("hidden");
    }
  }

  performActiveSkip() {
    const target = Number(this.el.skipBtn.dataset.target);
    if (Number.isFinite(target) && !this.el.skipBtn.classList.contains("hidden")) {
      this.video.currentTime = target;
      this.el.skipBtn.classList.add("hidden");
    }
  }

  handleEnded() {
    const prefs = getPrefs();
    if (!prefs.autoNext || !this.callbacks.hasNextEpisode?.()) return;
    let countdown = 5;
    this.el.upnext.classList.remove("hidden");
    this.el.upnextLabel.textContent = `Starting next episode in ${countdown}s...`;
    clearInterval(this.upNextTimer);
    this.upNextTimer = setInterval(() => {
      countdown -= 1;
      if (countdown <= 0) {
        this.cancelUpNext();
        this.callbacks.onNextEpisode?.();
      } else {
        this.el.upnextLabel.textContent = `Starting next episode in ${countdown}s...`;
      }
    }, 1000);
  }

  cancelUpNext() {
    clearInterval(this.upNextTimer);
    this.el.upnext.classList.add("hidden");
  }

  renderActiveCues() {
    if (!this.el.subOverlay) return;
    const idx = Number(this.el.subs.value);
    const track = idx >= 0 ? this.video.textTracks[idx] : null;
    const cues = track?.activeCues;
    if (!cues || !cues.length) {
      this.el.subOverlay.innerHTML = "";
      return;
    }
    const lines = [];
    for (let i = 0; i < cues.length; i++) {
      const raw = String(cues[i].text || "").replace(/<[^>]+>/g, "").trim();
      if (raw) {
        for (const part of raw.split(/\r?\n/)) {
          if (part.trim()) lines.push(`<span class="subtitle-line">${escHtml(part.trim())}</span>`);
        }
      }
    }
    this.el.subOverlay.innerHTML = lines.join("");
  }

  async loadStream({
    title,
    playlistUrl,
    grantToken = null,
    tokenTtlMs = 180_000,
    manifestTtlMs = 300_000,
    preferAudioLang = null,
    tracks = [],
    thumbnailsVtt = null,
    skip = {},
    resumeAt = 0,
  }) {
    this.cancelUpNext();
    clearInterval(this.keepAliveTimer);
    this.el.errorBox.classList.add("hidden");
    this.el.title.textContent = title || "";
    this.el.spinner.classList.remove("hidden");
    this.el.subOverlay.innerHTML = "";
    this.skip = skip || { intro: null, outro: null };
    this.autoSkippedIntro = false;
    this.autoSkippedOutro = false;
    this.thumbCues = [];
    this.grantToken = grantToken;
    this.tokenTtlMs = tokenTtlMs || 90_000;
    this.manifestTtlMs = manifestTtlMs || 120_000;
    this.streamIssuedAt = Date.now();
    this.urlIssuedAt.clear();
    this.urlIssuedAt.set(playlistUrl, this.streamIssuedAt);

    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }

    if (this.grantToken) {
      this.keepAliveTimer = setInterval(() => {
        if (this.destroyed || !this.grantToken || this.video.paused) return;
        apiPost("/api/playback/renew", { grantToken: this.grantToken }).catch(() => {});
      }, 40_000);
    }

    for (const tr of [...this.video.querySelectorAll("track")]) tr.remove();
    this.el.subs.innerHTML = `<option value="-1">CC Off</option>`;
    tracks.forEach((t, idx) => {
      const trackEl = document.createElement("track");
      trackEl.kind = "subtitles";
      trackEl.label = t.label;
      trackEl.srclang = t.label.slice(0, 2).toLowerCase();
      trackEl.src = t.url;
      if (t.isDefault) trackEl.default = true;
      this.video.appendChild(trackEl);

      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = t.label;
      if (t.isDefault) opt.selected = true;
      this.el.subs.appendChild(opt);
    });

    setTimeout(() => {
      const chosen = Number(this.el.subs.value);
      for (let i = 0; i < this.video.textTracks.length; i++) {
        const tt = this.video.textTracks[i];
        tt.mode = i === chosen ? "hidden" : "disabled";
        tt.oncuechange = () => this.renderActiveCues();
      }
      this.renderActiveCues();
    }, 150);

    if (thumbnailsVtt) {
      loadThumbnailCues(thumbnailsVtt).then((cues) => {
        if (!this.destroyed) this.thumbCues = cues;
      });
    }

    const prefs = getPrefs();
    this.el.quality.innerHTML = `<option value="-1">Auto</option>`;
    this.el.audio.innerHTML = "";
    this.el.audio.classList.add("hidden");

    const syncAudioSelector = () => {
      if (!this.hls || !this.el.audio) return;
      const aTracks = this.hls.audioTracks || [];
      if (aTracks.length <= 1) {
        this.el.audio.innerHTML = "";
        this.el.audio.classList.add("hidden");
        return;
      }
      this.el.audio.innerHTML = "";
      let chosen = this.hls.audioTrack;
      if (preferAudioLang) {
        const want = String(preferAudioLang).toLowerCase();
        const prefIdx = aTracks.findIndex(
          (t) =>
            String(t.lang || "").toLowerCase() === want ||
            (want === "hin" && /hindi/i.test(String(t.name || "")))
        );
        if (prefIdx >= 0) {
          chosen = prefIdx;
          if (this.hls.audioTrack !== prefIdx) {
            this.hls.audioTrack = prefIdx;
          }
        }
      }
      aTracks.forEach((t, idx) => {
        const opt = document.createElement("option");
        opt.value = String(idx);
        opt.textContent = t.name || t.lang || `Audio ${idx + 1}`;
        if (idx === chosen) opt.selected = true;
        this.el.audio.appendChild(opt);
      });
      this.el.audio.classList.remove("hidden");
    };

    if (window.Hls && window.Hls.isSupported()) {
      const RenewingLoader = createRenewingLoader(this, window.Hls.DefaultConfig.loader);
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 20,
        backBufferLength: 30,
        fLoader: RenewingLoader,
        pLoader: RenewingLoader,
        xhrSetup: (xhr) => {
          xhr.withCredentials = true;
        },
      });
      this.hls = hls;
      hls.loadSource(playlistUrl);
      hls.attachMedia(this.video);

      hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, syncAudioSelector);

      hls.on(window.Hls.Events.MANIFEST_PARSED, (_, data) => {
        this.el.quality.innerHTML = `<option value="-1">Auto</option>`;
        (data.levels || []).forEach((lvl, idx) => {
          const opt = document.createElement("option");
          opt.value = String(idx);
          opt.textContent = lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`;
          this.el.quality.appendChild(opt);
        });
        syncAudioSelector();
        if (resumeAt > 5) {
          this.video.currentTime = resumeAt;
        }
        if (prefs.autoPlay) {
          this.video.play().catch(() => {});
        }
        this.el.spinner.classList.add("hidden");
      });

      hls.on(window.Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          this.el.spinner.classList.add("hidden");
          this.callbacks.onFatalError?.(data);
        }
      });
    } else if (this.video.canPlayType("application/vnd.apple.mpegurl")) {
      this.video.src = playlistUrl;
      this.video.addEventListener(
        "loadedmetadata",
        () => {
          if (resumeAt > 5) this.video.currentTime = resumeAt;
          if (prefs.autoPlay) this.video.play().catch(() => {});
          this.el.spinner.classList.add("hidden");
        },
        { once: true }
      );
    } else {
      this.showError("HLS playback is not supported in this browser");
    }
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this.upNextTimer);
    clearInterval(this.keepAliveTimer);
    clearTimeout(this.hideControlsTimer);
    clearTimeout(this.touchTimer);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("mousemove", this.onMouseMove);
    window.removeEventListener("mouseup", this.onMouseUp);
    document.removeEventListener("fullscreenchange", this.onFsChange);
    document.removeEventListener("webkitfullscreenchange", this.onFsChange);
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
  }
}
