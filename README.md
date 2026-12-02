# AniSora

Hardened anime streaming web application with a stateless Backend-for-Frontend (BFF) media proxy, strict Content-Security-Policy (`style-src 'self'`), and custom cinema UI.

## Local Setup

1. Requires **Node.js `22.x`**.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Copy `.env.example` to `.env` and fill in your upstream configuration & secrets:
   ```bash
   cp .env.example .env
   ```
4. Start the local server (binds `127.0.0.1:3456` by default):
   ```bash
   npm start
   ```
   Open http://localhost:3456/ in your browser.

## Deploying on Vercel

This repository is configured with `api/index.js`, `vercel.json`, `src/html.js`, static CDN assets under `public/`, and stateless AES-256-GCM session cookies & media vault tokens so requests work seamlessly across Vercel Serverless instances without an external database.

1. Import this repository in **Vercel → Add New Project**.
2. Keep **Framework Preset** as **Other** (zero custom build command needed).
3. In **Settings → Environment Variables**, add the required variables from `.env.example`:
   - `PRIMARY_SITE`
   - `MIRROR_SITES`
   - `ALLOWED_EMBED_HOSTS`
   - `VRF_KEY`
   - `STREAM_AES_KEY`
   - `STREAM_AES_IV`
   - `CDN_TOKEN_SECRET`
   - `SESSION_SECRET` *(required independent 64-char random hex secret; generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Changing this value invalidates active user sessions and media tokens.)*
   - `TURNSTILE_SITE_KEY` & `TURNSTILE_SECRET_KEY` *(free Cloudflare Turnstile widget keys bound to your production domains; dummy test keys are rejected in Vercel production)*
   - `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` *(free-tier Upstash Redis REST database for cross-instance rate limits, atomic nonce replay protection, and bandwidth/concurrency tracking)*
   - `ALLOWED_APP_HOSTS` *(comma-separated allowed hostnames, e.g. `www.skyeverse.in,anisora-seven.vercel.app`)*
4. Deploy. `HTTPS` (`Secure` cookies + `HSTS`) and `trust proxy` activate automatically when running on Vercel.

> [!NOTE]
> Standard HLS video playback (`/m/*`, `/sg/*`, `/v/*`) uses zero per-segment Redis requests and renews short-lived tokens seamlessly during playback; however, full-episode `.ts` concatenation downloads (`/d/:id`, often 150–400 MB) remain constrained by Vercel Hobby 30s execution duration limits on long episodes unless disabled via `EMERGENCY_DISABLE_DOWNLOADS=1`.
