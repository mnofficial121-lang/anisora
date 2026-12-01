# AniSora

Hardened anime streaming web application with a Backend-for-Frontend (BFF) media proxy, strict Content-Security-Policy (`style-src 'self'`), and custom cinema UI.

## Setup

1. Requires **Node.js `>= 22.0.0`**.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Copy `.env.example` to `.env` and fill in your upstream configuration & keys:
   ```bash
   cp .env.example .env
   ```
4. Start the server (binds `127.0.0.1:3456` by default):
   ```bash
   npm start
   ```
   Open http://localhost:3456/ in your browser.
