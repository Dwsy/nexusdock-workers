# AGENTS.md — NexusDock Workers

Project-level instructions for coding agents. The global `~/AGENTS.md` still applies (Gricean communication, KISS/YAGNI, fail-fast, contract-first). This file adds the rules specific to this repository.

## What this project is

An equivalent TypeScript rewrite of the Go service `github.com/uvwt/nexusdock`, running on Cloudflare Workers. Three SQLite-backed Durable Objects provide the control plane, per-node WebSocket bridge, and Recall/workflow/lifecycle storage. The wire protocol and MCP contracts mirror `agentdock-protocol v0.9.0`; real AgentDock nodes pair, connect, and detect the Workers edition unchanged.

## Layout

| Path | Responsibility |
|---|---|
| `src/index.ts` | Worker entry; exports `ControlDO`, `NodeDO`, `RecallDO` |
| `src/routes/` | HTTP routing, auth/CSRF, MCP (`/mcp`, `/mcp/manual`, `/mcp/manual/nodes/:id`), OAuth 2.0/DCR & node callback relay, runtime proxy, Recall/artifacts, AI probes, evolution lifecycle, tool policy (`/v1/settings/tools`) |
| `src/do/` | `ControlDO` (auth/OAuth/nodes/audit/ops), `NodeDO` (per-node WS Hibernation & RPC), `RecallDO` (Recall/workflows/cards/private-notes/lifecycle) |
| `src/lib/` | `schema` (`CONTROL_SCHEMA`), `recall-schema`, `constants` (`SCHEMA_VERSION = 5`), `protocol`, `mcp-contract` (8 canonical tools), `mcp-apps` (`ui://agentdock/*`), `oauth`, `forward-headers`, `markdown-edit`, `cards`, `lifecycle`, `embedding`, `crypto`, `economy`, `tool-profiles` (cloud tool policy), `icons` (server icon paths + `serverInfo.icons`) |
| `test/` | 27 `@cloudflare/vitest-pool-workers` suites, one theme per file |
| `web/` | Workers edition React/Vite frontend source; build with `npm run web:build` |
| `public/` | built frontend assets served by Workers Static Assets; do not edit generated bundles by hand |
| `scripts/` | `deploy.sh`, `init-admin.sh`, `verify-phases.sh`, `build-icons.sh` (SVG → PNG/ICO) |
| `docs/` | workhub-managed docs; `移植进度表.md` is the porting status table |
| `.env.local` | local-only deployment config (git-ignored, never commit) |

## Commands

```bash
npm run typecheck
npx vitest run
npm run verify:phases
npx wrangler deploy --dry-run
npm run dev              # local wrangler dev with loopback PUBLIC_URL
bash scripts/deploy.sh   # deploy: preflight + tests + deploy + health + init
```

## Non-negotiable invariants

- **Wire protocol (`agentdock-protocol v0.9.0`)**: Protocol literals (`protocol_version = "2"`, `contract_version = "0.9.0"`, message/operation names, 30s heartbeat, 60s read timeout, 8s default invoke timeout, 10min pairing TTL) must match `$(go env GOPATH)/pkg/mod/github.com/uvwt/agentdock-protocol@v0.9.0`. Only long-polling manual-LLM calls (`llm_wait`/`llm_submit`) may pass an explicit `timeoutMs` override to `NodeDO.invoke`.
- **Pairing & Workers identity (D14, D20)**: `POST /v1/nodes/pair` must return **201 Created**. Every HTTP/WS response carries `X-Nexus-Edition: workers`, `X-Nexus-Version`, `X-Nexus-Protocol-Version: 2`, and `X-Nexus-Contract-Version: 0.9.0` (while keeping `GET /health` JSON body `{ok: true, service: "nexusdock"}` unchanged); `pair`, `node.ready`, and `/v1/system/status` include the same edition/protocol metadata for AgentDock linkage.
- **Node WebSocket Hibernation (D14)**: The alarm is only a coarse safety net: compare each socket's `lastSeenAt` and never close a socket with recent frames. Economy mode refreshes the alarm once per window (5 min), not per message.
- **MCP contract & Manual LLM isolation (D16)**: `src/lib/mcp-contract.ts` is the single source of truth for the 8 canonical tools (`inputSchema`, `outputSchema`, `_meta.ui.resourceUri`). Standard `/mcp` strips `llm_wait`/`llm_submit`; `/mcp/manual` and `/mcp/manual/nodes/:id` expose manual-bridge tools and node-pinned routing. Capabilities unsupported on Workers must return explicit **501** (`EMBEDDING_REINDEX_UNSUPPORTED`, `WORKFLOW_VECTOR_INDEX_UNSUPPORTED`), never silent 200 stubs.
- **Cloud tool policy (D22)**: `src/lib/tool-profiles.ts` owns the allow-list + named profiles that decide what `/mcp` exposes; state lives in `app_meta.tool_profiles` (no new table, `SCHEMA_VERSION` unchanged). `tools/list` filters and `tools/call` rejects disabled tools; `/mcp/manual` is deliberately exempt. The registry is dynamic (Nexus tools + tools published by enabled nodes), so selected names are never validated against a fixed list — a name whose node went offline stays selected.
- **Safe header & trace forwarding (D18, D20, D23)**: `runtime.request` and `tool.call` forward the whole client header set in lowercase via `buildForwardHeaders()` plus W3C `traceparent`/`tracestate` — since D23 there is no allow-list, every client header rides along. Credentials (`authorization`, `cookie`, `proxy-authorization`, `x-csrf-token`) are still denied, and denied even when smuggled through an `x-*` name. Values are forwarded verbatim: `content-type` is never rewritten to `application/json`, and no header is invented for a request that did not carry it.
- **OAuth 2.0 & Recall document integrity (D16, D17)**: `/oauth/authorize` must validate `client_id` + `redirect_uri` before any redirect, preserve `state` verbatim, and accept form or header CSRF; `/oauth/token` accepts `application/x-www-form-urlencoded` (and JSON) with RFC 6749 `{error, error_description}` errors. Recall edit actions (`patch`/`append`/`update_fact`/`diff`) must operate on full `frontmatter + body` (`recallDocument()`), never body-only.
- **Cross-DO errors & RPC batching (D1, D19)**: Preserve structured errors across DO RPC via `AppError.name = "NXErr:<json>"`, `NodeRemoteError:<json>`, and `fromRpcError()` — never message-text mapping tables. Avoid `1 + N` DO RPC loops on hot paths; use batched DO methods (`authenticateMcpRequest`, `recallBatchForSemantic`, `recallLint`, `privateNoteFullStatus`).
- **UI contracts & truthfulness (D11, D15)**: API response shapes follow what `src/routes/*.ts` actually returns — that is the source of truth. UI copy must stay truthful for Workers (no "host machine", no local CLI recovery command).
- **Server icon (D24)**: `src/lib/icons.ts` is the single source of truth for icon paths and `serverInfo.icons`. The SVG in `web/public/icons/nexusdock.svg` is the only hand-edited artifact — PNG/ICO are generated by `scripts/build-icons.sh` and copied into `public/` by `npm run web:build`. `initialize` on both `/mcp` and `/mcp/manual` must advertise `serverInfo.icons` as **[data: URI first, absolute HTTPS URLs after]**: third-party host pages (Gemini etc.) run a strict CSP that only allows their own domains plus `data:`/`blob:`, so an absolute URL on our own domain is blocked — broken avatar plus a CSP error in *their* console. The static-asset branch in `src/routes/index.ts` must keep serving `ICON_ASSET_PATHS` (exact match, no prefix wildcard) so favicon-scraping clients still find the icon, and icon assets must carry `Cross-Origin-Resource-Policy: cross-origin` + `Access-Control-Allow-Origin: *` (a third-party client loading the avatar cross-origin is blocked otherwise). The SPA fallback answers `HEAD` as well as `GET`. Do not upgrade `MCP_PROTOCOL_VERSION` to chase `icons` — that would change the tools/resources output contract.
- **Default node (D25)**: The default node is the node that serves node tools when an MCP client omits `node_id`. It lives in `app_meta.default_node_id` (no new table, `SCHEMA_VERSION` unchanged) and stores the node's **public_id** — the same id clients pass as `node_id`. `GET/POST /v1/settings/nodes` reads and writes it; the value is batched into `authenticateMcpRequest` so the `/mcp` hot path adds no DO RPC. When it is set, node tools drop `node_id` from `required` and `tools/call` routes to it; the contract mirror `src/lib/mcp-contract.ts` is never modified — the relaxation happens in the `src/routes/mcp.ts` projection. A call that the default node cannot serve (unknown node, disabled node, tool not published) fails loudly with the candidate node ids instead of falling back to another node. Deleting the node clears the setting.
- **Tests & schema**: New behavior ships with a test. Schema changes use `CREATE TABLE IF NOT EXISTS` and bump `SCHEMA_VERSION`; never drop data.

## Web UI ownership (D21)

**The Workers edition owns its React/Vite frontend in `web/`; `public/` contains generated assets.** Do not copy or track the Go edition's frontend. Do not hand-edit generated bundles. API contracts come from `src/routes/*.ts`, and user-visible behavior belongs in `web/`.

Build changes with `npm run web:build`; this writes fingerprinted assets into `public/`. Preserve these platform constraints:

| Constraint | Where |
|---|---|
| CSP `script-src 'self'`, `style-src 'self' 'unsafe-inline'`, `font-src 'self'` — no CDN, no inline scripts; self-host any font | `src/routes/index.ts` (`withHeaders`) |
| `/ui/assets/*` → `immutable, max-age=31536000`; other `/ui/*.{js,css}` → `no-cache`; SPA entry → `no-store` | `src/routes/index.ts` static block |
| SPA fallback covers `/`, `/login`, `/change-password`, `/ui/*`, and any GET path without a `.` | `src/routes/index.ts` |
| Auth = `nexus_session` cookie (`HttpOnly; SameSite=Lax`) + `X-CSRF-Token` on every non-GET/HEAD/OPTIONS + same-origin check | `src/routes/auth.ts` `requireCsrf` |
| `GET /v1/auth/csrf` exists — use it to recover CSRF after a reload instead of forcing re-login | `src/routes/index.ts` |
| `ECONOMY_MODE=on` bills per row written — no sub-minute polling in the UI | `wrangler.toml` |
| Runtime paths (`/v1/runtime/nodes/{id}/*`) are unconditional passthrough; payload shape is owned by AgentDock, not Workers | `src/routes/runtime.ts` |

`test/ui.test.ts` protects the React OAuth-grants panel, fingerprinted asset caching, CSP self-hosting, SPA entry structure and response security headers. Update these assertions when changing the frontend build or static asset routing.

## Security and privacy (hard rules)

- Never commit the deployment domain, account names, passwords, pairing codes, device/MCP tokens, cookies, or session values.
- Real deployment config lives only in `.env.local` (git-ignored). The repo uses `<your-domain>` placeholders.
- `PUBLIC_URL` is read from `.env.local` by `scripts/deploy.sh` and passed to `wrangler deploy --var`. Do not put it back into `wrangler.toml`.
- Before every commit, scan staged files for credential shapes:
  ```bash
  git grep --cached -n -E 'nx_[A-Za-z0-9_-]{20,}|pair_[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9_.-]{20,}|[0-9a-f]{40,}'
  ```
  Also grep for your deployment domain and account name, reading those values from `.env.local`; never hardcode them here. Exclude documented hashes and UI bundle false positives.
- Temporary credentials and browser artifacts go under `/tmp`, never the repository; delete them after use.

## Documentation ownership

- Workhub owns the `docs/` structure (`docs/adr`, `docs/issues`, `docs/pr`). Use `~/.agents/skills/workhub/lib.ts` to create/modify managed files; do not hand-edit issue/PR/ADR entries.
- `docs/移植进度表.md` is the porting status table. Keep it current when a stage or acceptance item changes.
- `DECISIONS.md` is append-only (currently D1–D20): when reversing or amending a recorded decision, add a new numbered decision with evidence and cost.
- `PROGRESS.md` records stage work and pitfalls; append a dated section after each acceptance item.
- `README.md` is the English default; `README.zh-CN.md` is the Chinese edition. Keep the two in sync.

## Platform pitfalls (learned the hard way)

- DO SQLite `rowsWritten` is cumulative per transaction; use `UPDATE … RETURNING` + `.toArray().length` to detect single-row consumption.
- workerd caps PBKDF2 at 100000 iterations. Local miniflare does not enforce this — a value that passes locally can 500 online.
- Workers isolates enforce a **128 MiB memory limit** and share `env` across concurrent requests: never buffer >64 MiB in memory, and never mutate `env` to pass per-request metadata (`traceparent`, headers, auth).
- `@cloudflare/vitest-pool-workers` requires `isolatedStorage: false` for these DO SQLite tests; import bindings via `import { env } from "cloudflare:test"`.
- Local miniflare success is not proof for Hibernation/alarm/WebCrypto limits. Validate online or with `wrangler dev` and say which one was used.
- `ctx.waitUntil` must exist in tests that exercise fire-and-forget work (e.g. error recording).

## Known gaps (not bugs to "fix" casually)

- **No R2 / persistent vector index**: Recall, workflows, private notes, and lifecycle records live in DO SQLite; embeddings are computed on-the-fly. `POST /v1/embeddings/reindex`, `GET /v1/workflow-templates/vector-index`, `POST /v1/workflow-templates/reindex`, and `recall_maintain` `reindex`/`reindex_cards` intentionally return **501** (D16), while `/v1/settings/ai/test/:id` and `/v1/evolution/lifecycle` are implemented.
- **Artifact download cap is 64 MiB**: Single-buffer preallocation + whole-file SHA-256 verification inside the 128 MiB isolate limit (D19); larger streaming requires R2 later.
- **Stage3 background evolution worker is not implemented**: AI config, encrypted keys, connectivity probes, and node-driven `/internal/recall/lifecycle/transition` exist, but periodic server-side background evolution does not run.
- **MCP transport & App UI**: Stateless JSON (`GET /mcp` returns 405; full SSE/sampling/roots out of scope, D8). `ui://agentdock/*` uses a lightweight ~200-line compatible renderer rather than the 88 KB upstream bundle (D16).
- **Upstream divergence is intentional and unpinned**: the Go repo dropped `private_note_manage` (its #73) and the evolution/lifecycle UI (its #72); this repo still implements both. That is a deliberate product choice, not drift to be "corrected" — but it does mean upstream commits are not a migration guide.
- **Private-note encryption**: Uses WebCrypto `AES-GCM-256` derived from `NEXUS_MASTER_SECRET` instead of `age`/X25519 `.keys` files (D16).
- **Offline detection lag**: Up to one alarm window (5 min); `last_heartbeat_at` reflects freshness.

## Reference reading order

`README.md` → `docs/移植进度表.md` → `DECISIONS.md` → `PROGRESS.md` → `IMPLEMENTATION.md` → `ARCHITECTURE.md` → `RESOURCE_USAGE.md`.

For frontend work, `HANDOFF-UI-REFACTOR.md` records the rewrite's original scope and API evidence; check current implementation and D21 for decisions already reflected in the code.
