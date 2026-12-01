import dns from "node:dns/promises";
import net from "node:net";

function expandIpv6(ip) {
  let clean = ip.toLowerCase().split("%")[0];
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
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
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
  if ((w0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((w0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((w0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // 100::/64 discard
  if (w0 === 0x2001 && w1 === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

export async function assertSafeHttpsTarget(rawUrl, allowedHosts = null) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Malformed remote URL");
  }
  if (u.protocol !== "https:") {
    throw new Error("HTTPS required");
  }
  const rawHost = u.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local hostnames blocked");
  }
  if (allowedHosts && allowedHosts.size > 0 && !allowedHosts.has(host)) {
    throw new Error("Host not allowlisted");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Private IP blocked");
    return u;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error("Resolved private IP blocked");
  }
  return u;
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

export async function safeFetch(
  rawUrl,
  options = {},
  { allowedHosts = null, maxRedirectHops = 0, redirectAllowedHosts = null } = {}
) {
  let currentUrl = rawUrl;
  let hops = 0;

  while (true) {
    await assertSafeHttpsTarget(currentUrl, hops === 0 ? allowedHosts : redirectAllowedHosts);
    const res = await fetch(currentUrl, {
      ...options,
      redirect: "manual",
    });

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
