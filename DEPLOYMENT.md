# Cloud Deployment Guide (Vercel Frontend + Node Backend)

FATE-AI requires both the Vite/React frontend **and** a persistent Node.js 24+ backend (`dist/server.js`) that manages `/api/auth/*` sessions, SQLite persistence (`node:sqlite`), encrypted Provider Vault keys, and LLM routing.

If you deploy **only** the Vite static build to Vercel without connecting `/api/*` to a hosted Node server, auth registration and sign-in receive a `404` HTML page from Vercel and the UI displays:

> `Backend API is not connected on this deployment. Deploy the Node backend or configure /api rewrites.`

---

## Recommended Architecture: Vercel Frontend + Hosted Node Container

1. **Host the Node backend (`Dockerfile` or `node dist/server.js`)** on a platform supporting Node.js 24+ and a persistent disk volume (Render, Railway, Fly.io, or a VPS):
   - Attach a persistent disk volume at `/app/data`.
   - Start command: `npm run build && npm start` (or build with the included `Dockerfile`).
   - Health check path: `GET /api/health` (or `GET /api/readiness` to also verify SQLite migrations).

2. **Connect the Vercel frontend to the Node backend** (recommended via same-origin `/api/*` rewrites so `HttpOnly` + `SameSite=Strict` cookies stay first-party):
   Add a `vercel.json` at the root of your Vercel deployment (replace `<your-backend-host>` with your Render/Railway/Fly URL):

   ```json
   {
     "rewrites": [
       { "source": "/api/(.*)", "destination": "https://<your-backend-host>/api/$1" },
       { "source": "/(.*)", "destination": "/index.html" }
     ]
   }
   ```

   Alternatively, to host the frontend on a different origin without Vercel rewrites, set `VITE_API_BASE_URL=https://<your-backend-host>` during the frontend build, set `ALLOWED_ORIGINS=https://<your-vercel-app>.vercel.app` (or `FATE_CORS_ORIGIN`) on the backend, and set `FATE_COOKIE_SAMESITE=none` + `FATE_COOKIE_SECURE=true`.

---

## Required & Recommended Backend Environment Variables

- **Core Server & Reverse Proxy**:
  - `NODE_ENV=production`
  - `HOST=0.0.0.0`
  - `PORT=4174` (or platform-assigned `PORT`)
  - `FATE_TRUST_PROXY=1` (defaults to `1` in `production` so per-IP rate limiting uses the real client IP behind HTTPS reverse proxies)
- **Persistence & Security**:
  - `FATE_DATABASE_DIR=/app/data` (or `FATE_DATABASE_PATH=/app/data/fate-ai.sqlite`; defaults to `.fate-ai/fate-ai.sqlite` locally)
  - `FATE_MASTER_ENCRYPTION_KEY=<32-byte-base64>` (required before saving Provider Vault credentials; generate with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`)
  - `FATE_PRIVACY_HASH_KEY=<random-secret>` (stable HMAC secret for privacy-safe rate-limit & session IP digests)
  - `FATE_COOKIE_SECURE=true` (automatic when `NODE_ENV=production`)
  - `FATE_COOKIE_SAMESITE=strict` (use `strict` or `lax` with Vercel `/api/*` rewrites; `none` only if cross-origin)
  - `ALLOWED_ORIGINS=https://<your-vercel-app>.vercel.app` (include every browser origin allowed for CORS + CSRF origin validation)
- **Cloud Provider Keys & Verified Shortlists**:
  - Add cloud keys (`OPENROUTER_API_KEY` / `OPENROUTER_KEY_1..N`, `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, `NVIDIA_API_KEY`, `GROQ_API_KEY`, optional `GEMINI_API_KEY`) and optional `*_MODELS` shortlists directly in your backend host's environment secrets.

---

## Local-Only Features & Scaling Caveats

- **Local Ollama**: `OLLAMA_ENABLED=true` (`http://localhost:11434`) only connects when the Node server runs alongside a local Ollama daemon; set `OLLAMA_ENABLED=false` in cloud deployments (otherwise it skips gracefully when unreachable).
- **Local Coding Agent Workspaces**: Coding Agent file inspection, diffs, `git` branch detection, and allowlisted command runs operate on the **backend host's filesystem** (`FATE_AGENT_WORKSPACE` / `FATE_AGENT_WORKSPACES_ROOT`), not on the user's browser machine.
- **Scaling Beyond Single-Instance SQLite**: Built-in `node:sqlite` requires single-instance persistence (1 replica + mounted persistent disk). If migrating to multi-replica stateless hosting, replace `SqliteConversationRepository` (`server/conversations.ts`) and `SecurityStore` (`server/security-store.ts`) behind a Postgres adapter (e.g., Neon/Supabase/RDS) and keep `FATE_DATABASE_DIR` disabled.
