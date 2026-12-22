import crypto from "node:crypto";
import {
  ALLOWED_APP_HOSTS,
  IS_PRODUCTION,
  TURNSTILE_ENABLED,
  TURNSTILE_SECRET_KEY,
} from "./config.js";
import { recordSecurityEvent } from "./monitor.js";
import { readBodyLimited, safeFetch } from "./net.js";
import { consumeTurnstileTokenOnce } from "./redis.js";

const TURNSTILE_VERIFY_ENDPOINT =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

let customTurnstileVerifierForTest = null;

export function setTurnstileVerifierForTest(fn) {
  if (process.env.NODE_ENV === "test") {
    customTurnstileVerifierForTest = typeof fn === "function" ? fn : null;
  }
}

async function callTurnstileSiteVerify(payloadBody) {
  if (customTurnstileVerifierForTest) {
    return customTurnstileVerifierForTest(payloadBody);
  }
  const body = new URLSearchParams(payloadBody).toString();
  const { res } = await safeFetch(
    TURNSTILE_VERIFY_ENDPOINT,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": String(Buffer.byteLength(body)),
      },
      body,
      signal: AbortSignal.timeout(8000),
    },
    {
      allowedHosts: new Set(["challenges.cloudflare.com"]),
      maxRedirectHops: 0,
    }
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Turnstile HTTP ${res.status}`);
  }
  const buf = await readBodyLimited(res, 64 * 1024);
  return JSON.parse(buf.toString("utf8"));
}

/**
 * Mandatory server-side Cloudflare Turnstile check before issuing verified sessions.
 * Validates outcome, expected hostname allowlist, action, and one-time replay use.
 */
export async function verifyTurnstileToken({
  token,
  remoteIp,
  requestHost,
  expectedAction = "session_init",
}) {
  if (!TURNSTILE_ENABLED && !customTurnstileVerifierForTest) {
    return { ok: true, mode: "disabled-by-config" };
  }

  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken || cleanToken.length < 10 || cleanToken.length > 2048) {
    recordSecurityEvent("turnstile_rejected", { ip: remoteIp, reason: "missing_or_malformed" });
    return { ok: false, status: 400, reason: "Verification required" };
  }

  if (!TURNSTILE_SECRET_KEY) {
    if (!IS_PRODUCTION && !customTurnstileVerifierForTest) {
      // Allow local dev without external Turnstile secret ONLY when IS_PRODUCTION=false
      return { ok: true, mode: "local-dev-unconfigured" };
    }
    if (!customTurnstileVerifierForTest) {
      return { ok: false, status: 503, reason: "Verification service unavailable" };
    }
  }

  // Run atomic one-time replay check and Turnstile siteverify in parallel to cut cross-region latency
  const tokenHash = crypto.createHash("sha256").update(cleanToken).digest("hex");
  const [once, verifyOutcome] = await Promise.all([
    consumeTurnstileTokenOnce(tokenHash),
    callTurnstileSiteVerify({
      secret: TURNSTILE_SECRET_KEY || "test-secret",
      response: cleanToken,
      remoteip: remoteIp || "",
    })
      .then((value) => ({ ok: true, value }))
      .catch((err) => ({ ok: false, err })),
  ]);

  if (once.unavailable) {
    return { ok: false, status: 503, reason: "Verification temporarily unavailable" };
  }
  if (!once.fresh) {
    recordSecurityEvent("turnstile_replay", { ip: remoteIp });
    return { ok: false, status: 403, reason: "Verification token already used" };
  }

  if (!verifyOutcome.ok) {
    recordSecurityEvent("turnstile_verify_error", {
      ip: remoteIp,
      reason: verifyOutcome.err?.message || "verify_error",
    });
    return { ok: false, status: 502, reason: "Verification failed" };
  }
  const data = verifyOutcome.value;

  if (!data || data.success !== true) {
    recordSecurityEvent("turnstile_rejected", {
      ip: remoteIp,
      reason: Array.isArray(data?.["error-codes"]) ? data["error-codes"].join(",") : "failed",
    });
    return { ok: false, status: 403, reason: "Challenge verification failed" };
  }

  const tsHost = String(data.hostname || "").toLowerCase();
  const normalizedReqHost = String(requestHost || "").split(":")[0].toLowerCase();

  if (IS_PRODUCTION && !tsHost) {
    recordSecurityEvent("turnstile_hostname_mismatch", { ip: remoteIp, tsHost: "", reqHost: normalizedReqHost });
    return { ok: false, status: 403, reason: "Verification domain missing" };
  }

  // Official Cloudflare dummy keys return "example.com" — permitted ONLY in non-production
  const isCloudflareDummyHost = !IS_PRODUCTION && tsHost === "example.com";
  if (tsHost && !isCloudflareDummyHost) {
    const allowedMatch =
      (!IS_PRODUCTION && ALLOWED_APP_HOSTS.size === 0) ||
      ALLOWED_APP_HOSTS.has(tsHost) ||
      tsHost === normalizedReqHost;
    if (!allowedMatch || (normalizedReqHost && tsHost !== normalizedReqHost)) {
      recordSecurityEvent("turnstile_hostname_mismatch", {
        ip: remoteIp,
        tsHost,
        reqHost: normalizedReqHost,
      });
      return { ok: false, status: 403, reason: "Verification domain mismatch" };
    }
  }

  if (data.action && expectedAction && data.action !== expectedAction) {
    recordSecurityEvent("turnstile_action_mismatch", { ip: remoteIp, action: data.action });
    return { ok: false, status: 403, reason: "Invalid verification action" };
  }

  return { ok: true, hostname: tsHost, mode: "turnstile" };
}
