import crypto from "node:crypto";
import {
  CDN_TOKEN_SECRET,
  MEGAPLAY_AES_IV,
  MEGAPLAY_AES_KEY,
  VRF_KEY,
} from "./config.js";

export function b64url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Internal RC4 stream cipher for upstream episode list token.
 */
export function rc4(key, str) {
  const a = new Array(256);
  for (let x = 0; x < 256; x++) a[x] = x;
  let n = 0;
  for (let x = 0; x < 256; x++) {
    n = (n + a[x] + key.charCodeAt(x % key.length)) % 256;
    const tmp = a[x];
    a[x] = a[n];
    a[n] = tmp;
  }
  let x = 0;
  n = 0;
  let out = "";
  for (let r = 0; r < str.length; r++) {
    x = (x + 1) % 256;
    n = (n + a[x]) % 256;
    const tmp = a[x];
    a[x] = a[n];
    a[n] = tmp;
    out += String.fromCharCode(str.charCodeAt(r) ^ a[(a[x] + a[n]) % 256]);
  }
  return out;
}

export function computeVrf(animeId) {
  return Buffer.from(rc4(VRF_KEY, String(animeId)), "latin1").toString("base64");
}

/**
 * Decrypt upstream player payload (AES-256-CBC, zero-padded key/iv).
 */
export function decryptMegaplayEnc(enc) {
  const keyBuf = Buffer.alloc(32);
  const ivBuf = Buffer.alloc(16);
  Buffer.from(MEGAPLAY_AES_KEY, "utf8").copy(keyBuf);
  Buffer.from(MEGAPLAY_AES_IV, "utf8").copy(ivBuf);

  const normalized = String(enc).replace(/-/g, "+").replace(/_/g, "/");
  const cipherBytes = Buffer.from(normalized, "base64");

  const decipher = crypto.createDecipheriv("aes-256-cbc", keyBuf, ivBuf);
  decipher.setAutoPadding(false);
  let out = Buffer.concat([decipher.update(cipherBytes), decipher.final()]);

  const pad = out[out.length - 1];
  if (pad > 0 && pad <= 16) {
    out = out.subarray(0, out.length - pad);
  }
  return JSON.parse(out.toString("utf8"));
}

export function extractCdnPathKey(rawUrl) {
  const m = String(rawUrl).match(/\/([a-f0-9]{32})\/([a-f0-9]{32})\//i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function signCdnUrl(rawUrl, ttlSeconds = 90) {
  const pk = extractCdnPathKey(rawUrl);
  if (!pk) return rawUrl;
  const u = new URL(rawUrl);
  u.searchParams.delete("token");
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${exp}|${pk}`;
  const sig = crypto
    .createHmac("sha256", CDN_TOKEN_SECRET)
    .update(payload)
    .digest();
  const token = `${b64url(Buffer.from(payload, "utf8"))}.${b64url(sig)}`;
  u.searchParams.set("token", token);
  return u.toString();
}
