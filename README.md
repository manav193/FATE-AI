# FATE AI

FATE AI is a multi-provider AI workspace that explores account-aware routing, provider health, failover, usage visibility, and coding-agent workflows from one interface.

## Current capabilities

- Responsive chat workspace
- Provider account pool with health, budget, latency, and priority visibility
- Smart routing and retryable failover timeline
- Chat, model comparison, coding-agent, provider-vault, and usage views
- Local interactive demo state with no secrets required
- Server-side OpenAI, Groq, Gemini, and Anthropic adapters
- Multiple-account priority routing
- Request validation, timeouts, secure headers, and redacted provider status
- Automated routing tests

> Consumer subscriptions such as ChatGPT Plus, Claude Pro, or Gemini Advanced are not API balances. FATE AI is designed around official provider APIs and provider-authorized access only.

## Local development

```bash
git clone https://github.com/manav193/FATE-AI.git
cd FATE-AI
npm install
npm test
npm run dev
```

Copy `.env.example` to `.env`, then configure at least one supported provider key. The client uses port `4173` and proxies API requests to the server on port `4174`.

## Architecture direction

- React and TypeScript client
- Server-side provider adapters
- Capability-aware routing engine
- Encrypted credential vault
- Sandboxed coding-agent runtime
- Durable audit, budget, and usage controls

## Security principles

- Never expose provider credentials to browser-delivered code
- Never log secrets or full authorization headers
- Encrypt credentials at rest
- Require explicit approval for destructive agent actions
- Respect provider terms, rate limits, and account policies

## Project status

Non-streaming provider completions and account failover are implemented. Streaming, encrypted persistent credentials, sandboxed execution, and durable usage accounting remain future work unless the current source indicates otherwise.

## License

No license has been granted. All rights reserved until a license is added.
