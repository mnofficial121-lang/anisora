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

This repository is configured with `api/index.js`, `vercel.json`, `views/index.html`, static CDN assets under `public/`, and stateless AES-256-GCM session cookies & media vault tokens so requests work seamlessly across Vercel Serverless instances without an external database.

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
   - `SESSION_SECRET` *(generate any random 64-character hex string)*
4. Deploy. `HTTPS` (`Secure` cookies + `HSTS`) and `trust proxy` activate automatically when running on Vercel.

> [!NOTE]
> Standard HLS video playback (`/m/*`, `/sg/*`, `/v/*`) runs cleanly within Vercel serverless streaming/function limits; however, full-episode `.ts` concatenation downloads (`/d/:id`, often 150–400 MB) may exceed Vercel Hobby execution duration limits on long episodes.
