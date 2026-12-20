import { DEFAULT_USER_AGENT, MIRROR_SITES, PRIMARY_SITE } from "./config.js";
import { readBodyLimited, safeFetch } from "./net.js";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

class CookieJar {
  constructor() {
    this.cookies = new Map();
    this.warmed = false;
    this.warmPromise = null;
  }

  ingest(response) {
    const raw =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie")].filter(Boolean);
    for (const entry of raw) {
      const first = entry.split(";")[0];
      const eq = first.indexOf("=");
      if (eq > 0) {
        this.cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
      }
    }
  }

  toHeader() {
    if (this.cookies.size === 0) return "";
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

export class UpstreamClient {
  constructor(baseUrl = PRIMARY_SITE) {
    this.baseUrl = baseUrl ? new URL(baseUrl).origin : "";
    this.jars = new Map();
    this.cooldowns = new Map();
    this.failoverPool = this.baseUrl
      ? [
          this.baseUrl,
          ...MIRROR_SITES.filter((s) => s && s !== this.baseUrl).slice(0, 5),
        ]
      : [];
    this.allowedCatalogHosts = new Set(
      MIRROR_SITES.map((s) => {
        try {
          return new URL(s).hostname.toLowerCase();
        } catch {
          return "";
        }
      }).filter(Boolean)
    );
  }

  getOrderedOrigins() {
    const now = Date.now();
    const all = [
      this.baseUrl,
      ...this.failoverPool.filter((o) => o && o !== this.baseUrl),
    ].filter(Boolean);
    const healthy = [];
    const cooled = [];
    for (const o of all) {
      const until = this.cooldowns.get(o) || 0;
      if (until > now) cooled.push(o);
      else healthy.push(o);
    }
    return [...healthy, ...cooled];
  }

  markOriginFailed(origin, ms = 60_000) {
    if (!origin) return;
    this.cooldowns.set(origin, Date.now() + ms);
  }

  markOriginHealthy(origin) {
    if (!origin) return;
    this.cooldowns.delete(origin);
    this.baseUrl = origin;
  }

  getJar(origin = this.baseUrl) {
    if (!this.jars.has(origin)) {
      this.jars.set(origin, new CookieJar());
    }
    return this.jars.get(origin);
  }

  async ensureWarm(origin = this.baseUrl) {
    const jar = this.getJar(origin);
    if (jar.warmed) return;
    if (jar.warmPromise) return jar.warmPromise;
    jar.warmPromise = (async () => {
      try {
        const { res } = await safeFetch(
          `${origin}/home`,
          {
            headers: {
              "User-Agent": DEFAULT_USER_AGENT,
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9",
            },
            signal: AbortSignal.timeout(4500),
          },
          { allowedHosts: this.allowedCatalogHosts, maxRedirectHops: 0 }
        );
        jar.ingest(res);
        jar.warmed = true;
        await res.body?.cancel().catch(() => {});
      } finally {
        jar.warmPromise = null;
      }
    })();
    return jar.warmPromise;
  }

  async fetchPageOnce(path, origin) {
    const jar = this.getJar(origin);
    const target = `${origin}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = {
      "User-Agent": DEFAULT_USER_AGENT,
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${origin}/home`,
    };
    const cookie = jar.toHeader();
    if (cookie) headers.Cookie = cookie;

    const { res, finalUrl } = await safeFetch(
      target,
      {
        headers,
        signal: AbortSignal.timeout(5000),
      },
      {
        allowedHosts: this.allowedCatalogHosts,
        maxRedirectHops: 3,
        redirectAllowedHosts: this.allowedCatalogHosts,
      }
    );
    jar.ingest(res);
    jar.warmed = true;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error("UPSTREAM_PAGE_ERR");
    }
    const buf = await readBodyLimited(res, MAX_HTML_BYTES);
    return { html: buf.toString("utf8"), finalUrl };
  }

  async fetchPage(path) {
    for (const origin of this.getOrderedOrigins()) {
      try {
        const result = await this.fetchPageOnce(path, origin);
        this.markOriginHealthy(origin);
        return result;
      } catch {
        this.markOriginFailed(origin);
      }
    }
    throw new Error("Catalog unavailable");
  }

  async fetchAjaxOnce(path, refererPath, origin) {
    const jar = this.getJar(origin);
    if (!jar.warmed) {
      await this.ensureWarm(origin);
    }

    const doRequest = async () => {
      const target = `${origin}${path.startsWith("/") ? path : `/${path}`}`;
      const referer = `${origin}${refererPath.startsWith("/") ? refererPath : "/home"}`;
      const headers = {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "Accept-Language": "en-US,en;q=0.9",
        "X-Requested-With": "XMLHttpRequest",
        Referer: referer,
      };
      const cookie = jar.toHeader();
      if (cookie) headers.Cookie = cookie;

      const { res } = await safeFetch(
        target,
        {
          headers,
          signal: AbortSignal.timeout(5000),
        },
        { allowedHosts: this.allowedCatalogHosts, maxRedirectHops: 0 }
      );
      jar.ingest(res);
      return res;
    };

    let res = await doRequest();
    if (res.status === 500 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      jar.warmed = false;
      await this.ensureWarm(origin);
      res = await doRequest();
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error("UPSTREAM_AJAX_ERR");
    }

    const buf = await readBodyLimited(res, MAX_JSON_BYTES);
    const text = buf.toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async fetchAjax(path, refererPath = "/home") {
    for (const origin of this.getOrderedOrigins()) {
      try {
        const result = await this.fetchAjaxOnce(path, refererPath, origin);
        this.markOriginHealthy(origin);
        return result;
      } catch {
        this.markOriginFailed(origin);
      }
    }
    throw new Error("Service unavailable");
  }
}

export const upstream = new UpstreamClient();
