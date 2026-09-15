# FATE AI

A professional multi-model AI workspace designed to keep conversations and coding tasks moving across officially connected AI providers.

## What is included

- Premium responsive chat workspace
- Provider account pool with health, budget, latency, and priority visibility
- Smart routing and automatic failover timeline
- Chat, model comparison, coding agent, provider vault, and usage views
- Local interactive demo state with no secrets required
- Type-safe provider and routing models
- Real server-side OpenAI, Groq, Gemini, and Anthropic adapters
- Multiple-account priority routing with retryable failover
- Request validation, timeouts, secure headers, and redacted provider status
- Automated routing tests
- Review-first Coding Agent with server-held, expiring proposals
- Exact apply, local backups, one-click rollback, and concurrent-edit protection
- Separately approved command runner limited to `npm test`, `npm run lint`, and `npm run build`
- Git branch/dirty-state visibility and final diff review
- Server-side OpenRouter model discovery with cached capability, context, and pricing metadata
- Separate chat-safe and coding-capable model routes with manual-model fallback
- Token streaming for OpenRouter, OpenAI, Groq, Gemini, and Anthropic with client cancellation
- Durable SQLite conversation history behind a PostgreSQL-portable repository interface

> Consumer subscriptions such as ChatGPT Plus, Claude Pro, or Gemini Advanced are not API balances. FATE AI will support official provider APIs and provider-authorized OAuth flows only.

## Run locally

```bash
npm install
npm run test
npm run dev
```

Copy `.env.example` to `.env`, generate `FATE_MASTER_ENCRYPTION_KEY` using the documented command, and open the URL printed by Vite. Register an account, then add provider credentials through Provider Vault. The client runs on port 4173 and proxies API requests to the server on port 4174.

FATE AI uses Node's built-in SQLite and Argon2id implementations and therefore requires Node.js 24 or newer.

## Conversation persistence

Conversations are stored in `.fate-ai/fate-ai.sqlite` by default using Node's built-in SQLite driver in WAL mode. Set `FATE_DATABASE_PATH` to an alternative local path. The database directory is ignored by Git and excluded from Coding Agent inspection. Versioned, transactional migrations are recorded in `conversation_schema_migrations`; readiness fails if they cannot complete.

The HTTP routes depend on a `ConversationRepository` interface rather than SQLite directly. A PostgreSQL adapter can implement the same workspace-scoped conversation, message, generation, route-attempt, import, and export operations without changing the React client or Express route contracts. The browser never supplies an ownership boundary: the server resolves one default workspace from the authenticated user for every operation.

Stored messages include stable UUIDs, role, content, timestamps, streaming status, error/recovery state, and a generation reference. Generations and ordered route attempts preserve provider, model, masked account identifier, measured latency, finish reason, provider-reported token usage, failure category, and terminal state. Provider keys, authorization headers, environment values, raw upstream errors, and raw provider account objects are not accepted by the persistence API or represented in the schema.

Existing `fate-ai-conversations-v1` browser history is detected but never imported automatically. The UI shows eligible conversation and message counts and requires explicit confirmation before sending a sanitized import. Each import has a stable idempotency key, so retrying cannot duplicate history; all rows commit in one transaction or roll back. Browser content is removed only after a successful or safely replayed import. `localStorage` retains only non-sensitive UI preferences such as the selected conversation ID.

Conversation routes support cursor-paginated listing and message loading, search, rename, archive/unarchive, deletion, and JSON export. `GET /api/conversations/export` exports the current workspace and `GET /api/conversations/:id/export` exports one conversation. Exports exclude credentials and explain that deleting local history cannot delete logs retained independently by upstream AI providers.

## OpenRouter model discovery

The server discovers current metadata from OpenRouter's official `/api/v1/models` endpoint. Discovery works without authentication when OpenRouter permits it; otherwise the backend uses a configured environment or encrypted Provider Vault key. Authorization never reaches the browser or appears in `/api/providers` or `/api/openrouter/models`. Metadata is cached for 15 minutes by default; `OPENROUTER_MODELS_CACHE_TTL_MS`, `OPENROUTER_MODELS_TIMEOUT_MS`, and `OPENROUTER_MODELS_MAX_BYTES` control the bounded cache, request timeout, and response-size limit. The model browser can explicitly refresh the cache.

Models are classified as chat, coding, reasoning, vision, embedding, reranking, moderation, or image generation. Normal chat and failover include only text-chat-compatible models. The Coding Agent requests its own coding-compatible list. Embedding, reranking, moderation, and media-output models remain visible in catalog filters but cannot be selected for chat.

`OPENROUTER_MODELS` and `OPENROUTER_MODEL` remain manual fallbacks when discovery is unavailable or rate limited. A configured model removed from the live catalog is labeled unavailable rather than silently discarded. A stale cached catalog is served with an honest warning if refresh fails.

Provider Vault includes a searchable registry browser with provider, free-only, and capability filters; verified pricing, context windows, modalities, tool/reasoning support, availability, and refresh state are shown from server-normalized metadata. Add/remove controls update only an encrypted OpenRouter account's routing pool. Fast & Free, Coding, Deep Reasoning, Multimodal, and Balanced Failover presets atomically replace model routes without changing credentials. The backend validates every selected model against the current server registry before persisting it.

Registry routes are `GET /api/openrouter/models`, `POST /api/openrouter/models/refresh`, and `POST`, `PUT`, or `DELETE /api/vault/accounts/:id/models` for adding, atomically replacing, or removing account routes. These authenticated routes return normalized metadata and masked account state only.

## Chat streaming and failover

The React client posts chat requests to `/api/chat/stream` and reads Server-Sent Events from the Express response. Every stream has a server-generated UUID, monotonic event sequence, and typed `generation_started`, `route_selected`, `token_delta`, `reasoning_status`, `usage`, `route_failed`, `generation_completed`, `generation_cancelled`, or `generation_error` events. Duplicate generation/sequence pairs are ignored by the browser. OpenAI-compatible providers (OpenAI, OpenRouter, and Groq), Gemini, and Anthropic use isolated native stream parsers. A successful JSON response is still accepted as a complete-response fallback. Compare and Coding Agent requests remain non-streaming because they need complete structured results.

Automatic failover is allowed when a provider fails before emitting visible text. Once any token has been sent, FATE never appends another provider's output to that message. A timeout, malformed chunk, disconnect, output limit, or provider error after that point preserves the partial response and displays explicit retry, continue-on-another-model, and keep-partial actions. Stop generation aborts the browser request, the user-and-workspace-scoped server generation, provider fetch, and stream reader. `POST /api/chat/generations/:id/cancel` requires the authenticated user in the same active workspace plus CSRF validation; other users and workspaces receive no generation information.

`FATE_CHAT_CONCURRENCY_PER_USER` limits simultaneous generations per account, while `FATE_CHAT_MAX_OUTPUT_BYTES` bounds streamed UTF-8 output. Before provider execution, the server transactionally writes the user message, assistant placeholder, and generation row. `FATE_STREAM_CHECKPOINT_MS` controls throttled partial-output checkpoints. Completion, cancellation, interruption, and failure update that same assistant record idempotently, and startup recovery marks orphaned streaming rows interrupted. Missing usage remains explicitly unavailable.

## Coding Agent safety model

Set `FATE_AGENT_WORKSPACE` to the absolute path of the repository or, preferably, a dedicated `codex/` or `fate-agent/` Git worktree. If it is omitted, the server uses its startup directory.

The agent reads only allowlisted text files inside that workspace. It excludes `.env*`, provider secrets, `.git`, dependencies, build output, lock files, binary files, symlinks, and traversal paths. Model output is parsed as structured full-file replacements and held on the server for 15 minutes. The browser receives a diff and proposal ID; it cannot replace the reviewed content during approval. Apply creates a private local backup under `.fate-agent/backups/` and returns a rollback control.

Commands use a second approval and are spawned directly without a shell. Only `npm test`, `npm run lint`, and `npm run build` are supported. Output is real, capped, progressively displayed, secret-redacted, cancellable, and subject to a timeout.

The server does not commit, reset, push, publish, delete branches, or create worktrees automatically.

## Architecture

The React client talks only to the Express API. SQLite stores users, opaque session digests, conversations, encrypted provider accounts, audit events, settings, limits, and measured usage. Repository interfaces keep conversation storage portable to PostgreSQL. Provider adapters and credentials remain server-side; the browser receives masked account identifiers and route metadata only.

Authentication uses Node's Argon2id implementation with configurable memory/time cost. Legacy scrypt hashes are accepted once and upgraded to Argon2id after a successful login. Random opaque session tokens exist only in Secure, HTTP-only, SameSite=Strict cookies; SQLite stores SHA-256 token digests, CSRF state, privacy-safe IP HMACs, coarse device labels, absolute expiry, sliding idle expiry, and revocation timestamps. Password changes rotate the current session and revoke every previous session. State-changing requests require a session-bound CSRF header and an allowed origin. Registration, login, password changes, invitations, and destructive actions have separate rate limits.

Provider Vault encrypts every API key independently with AES-256-GCM using `FATE_MASTER_ENCRYPTION_KEY`. The key must decode to exactly 32 bytes and must be supplied through the runtime secret manager, never committed. Base URLs accept HTTPS endpoints only on the official host allowlist for each supported provider. Credential creation, testing, changes, and deletion generate audit records without secret values.

Users belong to one or more workspaces as owner, admin, member, or viewer. Conversations, generations, route attempts, settings, provider accounts, usage, audit events, Coding Agent roots, proposals, command approvals, exports, and deletions resolve from the active server-side session workspace. Browser-supplied IDs are always checked against that membership boundary. Owners manage roles; admins manage credentials and invitations; members may chat and run approved coding workflows; viewers have read-only access. The final owner cannot be demoted, removed, or leave. Authenticated Coding Agent roots resolve to `<FATE_AGENT_WORKSPACES_ROOT>/<workspace UUID>`.

Registration creates a private default workspace. Existing unowned local data is never silently assigned: the UI displays conversation/message counts and requires an explicit, transactional, idempotent claim. Invitations are token-based and stored only as hashes. Until an email provider is configured, development mode displays a one-time token and explicitly states that no email was sent; production does not return invitation tokens.

## Usage and limits

Each completed or failed request stores its request ID, operation, provider, model, masked account ID, status, latency, failover count, and optional chat/agent identifiers. Provider token counts are stored only when returned by the official response. OpenRouter cost is estimated only when real input/output counts and official per-token catalog prices are both available. Otherwise tokens and costs remain `Unavailable`.

Daily and monthly request limits can be configured through `PUT /api/usage/limits`; requests are blocked with the `local_quota` category after a limit is reached and the UI warns at the configured threshold. Provider HTTP responses distinguish rejected credentials, exhausted account credit, rate limiting, and service/network failures without returning the provider's raw error body.

## Production deployment

`npm run build` creates the browser bundle and bundled Express entry in `dist/`. With `NODE_ENV=production`, Express serves the built assets and binds to `HOST` (`0.0.0.0` by default). `/api/health` is a liveness endpoint; `/api/readiness` checks database access. SIGINT/SIGTERM stop accepting traffic, close SQLite, and enforce a ten-second shutdown deadline.

Build the included container with `docker build -t fate-ai .`. Mount persistent paths at `/app/data` and `/app/workspace`, set `FATE_DATABASE_PATH=/app/data/fate-ai.sqlite`, set `FATE_AGENT_WORKSPACES_ROOT=/app/workspace`, and inject the master key through your platform's secret manager. Terminate TLS at a trusted reverse proxy and set the exact `FATE_CORS_ORIGIN` only when the UI is hosted separately.

GitHub Actions runs tests, TypeScript lint/typechecking, the production build, and a high-severity production dependency audit on pushes and pull requests.

## Environment variables

See `.env.example` for the complete list. Node.js 24+ is required. Production requires `FATE_MASTER_ENCRYPTION_KEY`; set a stable `FATE_PRIVACY_HASH_KEY` through the secret manager as well. Authentication controls include `FATE_SESSION_TTL_HOURS`, `FATE_SESSION_IDLE_MINUTES`, `FATE_REGISTER_RATE_LIMIT`, `FATE_LOGIN_RATE_LIMIT`, `FATE_PASSWORD_RATE_LIMIT`, `FATE_INVITATION_RATE_LIMIT`, `FATE_INVITATION_ACCEPT_RATE_LIMIT`, `FATE_SESSION_REFRESH_RATE_LIMIT`, `FATE_DELETION_RATE_LIMIT`, `FATE_INVITATION_TTL_HOURS`, `FATE_ARGON2_MEMORY_KIB`, and `FATE_ARGON2_PASSES`. Development seed credentials are opt-in and ignored in production; no password is built in.

## Verification

```bash
npm ci
npm test
npm run lint
npm run build
npm audit --omit=dev --audit-level=high
```

The command runner still provides application-level isolation, not a hostile-code sandbox. For untrusted repositories, run FATE in a dedicated container or VM with a non-privileged user, constrained CPU/memory/network access, and disposable per-user worktrees.

## Security principles

- Never expose raw provider credentials to the browser
- Never log secrets or full authorization headers
- Encrypt credentials at rest and use short-lived server sessions
- Require explicit approval for destructive coding-agent actions
- Preserve provider terms, rate limits, and account policies

## License

No license has been granted yet. All rights reserved until a license is added.
