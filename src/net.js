import dns from "node:dns/promises";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Readable } from "node:stream";
import { recordSecurityEvent } from "./monitor.js";

let isCustomDnsForTest = false;
let dnsLookupFn = (hostname, opts) => dns.lookup(hostname, opts);
const DNS_CACHE_TTL_MS = 60_000;
const dnsCache = new Map(); // hostname -> { records, exp }
const keepAliveAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  keepAliveMsecs: 15_000,
});

export function setDnsLookupForTest(fn) {
  if (process.env.NODE_ENV === "test") {
    isCustomDnsForTest = typeof fn === "function";
    dnsLookupFn = isCustomDnsForTest ? fn : (h, o) => dns.lookup(h, o);
    dnsCache.clear();
  }
}

function expandIpv6(ip) {
  let clean = String(ip || "").toLowerCase().split("%")[0];
  const lastColon = clean.lastIndexOf(":");
  if (lastColon !== -1 && clean.includes(".")) {
    const v4Part = clean.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const [a, b, c, d] = v4Part.split(".").map(Number);
    const w6 = ((a << 8) | b).toString(16);
    const w7 = ((c << 8) | d).toString(16);
    clean = `${clean.slice(0, lastColon)}:${w6}:${w7}`;
  }
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const words = groups.map((g) => parseInt(g, 16));
  return words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff) ? null : words;
}

export function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      (a === 169 && b === 254) || // Link-local / cloud metadata 169.254.0.0/16
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF / TEST-NET-1
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || // Benchmarking 198.18.0.0/15
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3
      a >= 224 // Multicast & reserved
    );
  }

  const words = expandIpv6(ip);
  if (!words) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;

  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0 || w5 === 0xffff)) {
    if (w5 === 0 && w6 === 0 && (w7 === 0 || w7 === 1)) return true; // :: and ::1
    const ipv4 = `${w6 >> 8}.${w6 & 0xff}.${w7 >> 8}.${w7 & 0xff}`;
    return isPrivateIp(ipv4);
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    const ipv4 = `${w6 >> 8}.${w6 & 0xff}.${w7 >> 8}.${w7 & 0xff}`;
    return isPrivateIp(ipv4);
  }
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    const ipv4 = `${w6 >> 8}.${w6 & 0xff}.${w7 >> 8}.${w7 & 0xff}`;
    return isPrivateIp(ipv4);
  }
  if (w0 === 0x2002) {
    // 6to4 embeds IPv4 in w1:w2
    const ipv4 = `${w1 >> 8}.${w1 & 0xff}.${w2 >> 8}.${w2 & 0xff}`;
    return isPrivateIp(ipv4);
  }
  if (w0 === 0x2001 && w1 === 0x0000) return true; // Teredo 2001::/32
  if (w0 === 0x2001 && w1 === 0x0db8) return true; // Documentation 2001:db8::/32
  if ((w0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((w0 & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((w0 & 0xffc0) === 0xfec0) return true; // Deprecated site-local fec0::/10
  if ((w0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // Discard 100::/64
  return false;
}

export async function assertSafeHttpsTarget(rawUrl, allowedHosts = null) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    recordSecurityEvent("ssrf_blocked", { reason: "malformed_url" });
    throw new Error("Malformed remote URL");
  }
  if (u.protocol !== "https:") {
    recordSecurityEvent("ssrf_blocked", { reason: "non_https" });
    throw new Error("HTTPS required");
  }
  if (u.username || u.password) {
    recordSecurityEvent("ssrf_blocked", { reason: "embedded_credentials" });
    throw new Error("URL credentials blocked");
  }
  if (u.port && u.port !== "443") {
    recordSecurityEvent("ssrf_blocked", { reason: "non_443_port" });
    throw new Error("Non-standard port blocked");
  }

  const rawHost = u.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    recordSecurityEvent("ssrf_blocked", { reason: "local_hostname" });
    throw new Error("Local hostnames blocked");
  }
  if (allowedHosts && allowedHosts.size > 0 && !allowedHosts.has(host)) {
    recordSecurityEvent("ssrf_blocked", { reason: "host_not_allowlisted" });
    throw new Error("Host not allowlisted");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      recordSecurityEvent("ssrf_blocked", { reason: "private_ip_literal" });
      throw new Error("Private IP blocked");
    }
    return {
      url: u,
      origin: u.origin,
      resolvedIps: [{ address: host, family: net.isIPv6(host) ? 6 : 4 }],
    };
  }

  const now = Date.now();
  let sorted;
  const cachedDns = !isCustomDnsForTest ? dnsCache.get(host) : null;
  if (cachedDns && cachedDns.exp > now) {
    sorted = cachedDns.records;
  } else {
    const records = await dnsLookupFn(host, { all: true });
    if (!Array.isArray(records) || !records.length || records.some((r) => isPrivateIp(r.address))) {
      recordSecurityEvent("ssrf_blocked", { reason: "resolved_private_ip" });
      throw new Error("Resolved private IP blocked");
    }
    // Prefer IPv4 records first for broad compatibility, strictly pinning ONLY verified IPs
    sorted = [...records].sort((a, b) => (a.family || 4) - (b.family || 4));
    if (!isCustomDnsForTest) {
      if (dnsCache.size >= 250) {
        const oldest = dnsCache.keys().next().value;
        if (oldest) dnsCache.delete(oldest);
      }
      dnsCache.set(host, { records: sorted, exp: now + DNS_CACHE_TTL_MS });
    }
  }
  return { url: u, origin: u.origin, resolvedIps: sorted };
}

/**
 * Executes an HTTPS request strictly pinned to the pre-verified IP addresses from
 * assertSafeHttpsTarget, eliminating DNS rebinding TOCTOU between validation and TCP connect.
 */
function pinnedHttpsRequest(parsedUrl, resolvedIps, options = {}) {
  return new Promise((resolve, reject) => {
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    const rawHost = parsedUrl.hostname.toLowerCase();
    const sniHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

    const req = https.request(
      {
        protocol: "https:",
        hostname: sniHost,
        port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: options.method || "GET",
        headers: options.headers || {},
        agent: isCustomDnsForTest ? undefined : keepAliveAgent,
        servername: sniHost,
        signal: options.signal,
        lookup(_hostname, lookupOpts, cb) {
          if (typeof lookupOpts === "function") {
            const first = resolvedIps[0];
            return lookupOpts(null, first.address, first.family || 4);
          }
          if (lookupOpts && lookupOpts.all) {
            return cb(
              null,
              resolvedIps.map((r) => ({ address: r.address, family: r.family || 4 }))
            );
          }
          const wantFamily = lookupOpts?.family;
          const match =
            (wantFamily ? resolvedIps.find((r) => r.family === wantFamily) : null) ||
            resolvedIps[0];
          return cb(null, match.address, match.family || 4);
        },
      },
      (res) => {
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) hdrs.append(k, item);
          } else {
            hdrs.append(k, String(v));
          }
        }
        const status = res.statusCode || 502;
        const body = status === 204 || status === 304 ? null : Readable.toWeb(res);
        resolve(
          new Response(body, {
            status,
            statusText: res.statusMessage || "",
            headers: hdrs,
          })
        );
      }
    );

    req.on("error", (err) => reject(err));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

export async function readBodyLimited(res, maxBytes) {
  const cl = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error("Upstream response exceeded size limit");
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("Upstream response exceeded size limit");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Executes an HTTP/2 request pinned strictly to pre-verified resolvedIps.
 */
function pinnedHttp2Request(parsedUrl, resolvedIps, options = {}) {
  return new Promise((resolve, reject) => {
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    const rawHost = parsedUrl.hostname.toLowerCase();
    const sniHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    const target = resolvedIps.find((r) => r.family === 4) || resolvedIps[0];
    let settled = false;
    let client;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        client?.close();
      } catch {}
      reject(err);
    };

    try {
      client = http2.connect(parsedUrl.origin, {
        createConnection: () =>
          tls.connect({
            host: target.address,
            port,
            servername: sniHost,
            ALPNProtocols: ["h2", "http/1.1"],
          }),
      });
    } catch (err) {
      return reject(err);
    }

    client.on("error", fail);

    const h2Headers = {
      ":method": String(options.method || "GET").toUpperCase(),
      ":path": `${parsedUrl.pathname}${parsedUrl.search}`,
    };
    for (const [k, v] of Object.entries(options.headers || {})) {
      if (v === undefined || k.startsWith(":")) continue;
      const lk = k.toLowerCase();
      if (lk === "connection" || lk === "host" || lk === "keep-alive" || lk === "transfer-encoding") continue;
      h2Headers[lk] = String(v);
    }

    const req = client.request(h2Headers);
    const sig = options.signal;
    const onAbort = () => {
      if (settled) {
        try {
          req.destroy(sig?.reason || new DOMException("The operation was aborted", "AbortError"));
        } catch {}
        try {
          client.close();
        } catch {}
        return;
      }
      try {
        req.close(http2.constants.NGHTTP2_CANCEL);
      } catch {}
      fail(sig?.reason || new DOMException("The operation was aborted", "AbortError"));
    };
    if (sig) {
      if (sig.aborted) return onAbort();
      sig.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => {
      sig?.removeEventListener("abort", onAbort);
      fail(err);
    });

    req.on("close", () => {
      sig?.removeEventListener("abort", onAbort);
      try {
        client.close();
      } catch {}
    });

    req.on("response", (resHeaders) => {
      if (settled) return;
      settled = true;
      const hdrs = new Headers();
      for (const [k, v] of Object.entries(resHeaders)) {
        if (v === undefined || k.startsWith(":")) continue;
        if (Array.isArray(v)) {
          for (const item of v) hdrs.append(k, item);
        } else {
          hdrs.append(k, String(v));
        }
      }
      const status = Number(resHeaders[":status"] || 502);
      const body = status === 204 || status === 304 ? null : Readable.toWeb(req);
      if (body === null) {
        try {
          req.close();
        } catch {}
        sig?.removeEventListener("abort", onAbort);
        try {
          client.close();
        } catch {}
      }
      resolve(new Response(body, { status, headers: hdrs }));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

export async function safeFetch(
  rawUrl,
  options = {},
  { allowedHosts = null, maxRedirectHops = 0, redirectAllowedHosts = null, preferHttp2 = false } = {}
) {
  let currentUrl = rawUrl;
  let hops = 0;

  while (true) {
    const { url: parsedUrl, resolvedIps } = await assertSafeHttpsTarget(
      currentUrl,
      hops === 0 ? allowedHosts : redirectAllowedHosts
    );
    let res;
    if (preferHttp2 && !isCustomDnsForTest) {
      try {
        res = await pinnedHttp2Request(parsedUrl, resolvedIps, options);
      } catch (err) {
        if (err?.name === "AbortError" || options.signal?.aborted) throw err;
        res = await pinnedHttpsRequest(parsedUrl, resolvedIps, options);
      }
    } else {
      res = await pinnedHttpsRequest(parsedUrl, resolvedIps, options);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hops >= maxRedirectHops) {
        throw new Error("Redirect rejected");
      }
      currentUrl = new URL(loc, currentUrl).toString();
      hops += 1;
      continue;
    }

    return { res, finalUrl: currentUrl };
  }
}
