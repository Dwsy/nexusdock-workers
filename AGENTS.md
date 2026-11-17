# AGENTS.md — NexusDock Workers

Project-level instructions for coding agents. The global `~/AGENTS.md` still applies (Gricean communication, KISS/YAGNI, fail-fast, contract-first). This file adds the rules specific to this repository.

## What this project is

An equivalent TypeScript rewrite of the Go service `github.com/uvwt/nexusdock`, running on Cloudflare Workers. Three SQLite-backed Durable Objects provide the control plane, per-node WebSocket bridge, and Recall/workflow storage. The wire protocol mirrors `agentdock-protocol v0.9.0`; real AgentDock nodes must be able to pair and connect unchanged.

## Layout

| Path | Responsibility |
|---|---|
| `src/index.ts` | Worker entry; exports the three DO classes |
| `src/routes/` | HTTP routing, auth guards, MCP, runtime proxy, Recall/artifact endpoints |
| `src/do/` | `ControlDO`, `NodeDO`, `RecallDO` |
| `src/lib/` | schema, constants, crypto, protocol types, economy, MCP helpers |
| `test/` | vitest-pool-workers suites, one theme per file |
| `public/` | original compiled Web UI (Workers Assets) |
| `scripts/` | `deploy.sh`, `init-admin.sh`, `verify-phases.sh` |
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

- Protocol literals (`protocol_version = "2"`, message/operation names, 30s heartbeat, 60s read timeout, 8s invoke timeout, 10min pairing TTL) must match `agentdock-protocol v0.9.0`. Check the Go source under `$(go env GOPATH)/pkg/mod/github.com/uvwt/agentdock-protocol@v0.9.0` before changing them.
- `POST /v1/nodes/pair` must return **201 Created**. Real nodes treat any other status as failure.
- Node WebSocket uses Hibernation. The alarm is only a safety net: it must compare each socket's `lastSeenAt` and never close a socket with recent frames. Economy mode refreshes the alarm once per window, not per message (D14).
- Cross-DO errors: `AppError.name = "NXErr:<json>"` and `fromRpcError()` restore code/status. Do not add message-text mapping tables.
- API response shapes are driven by the shipped UI (`public/ui/assets/*.js`). Before changing a response, grep the bundled JS for the fields it reads (D15).
- UI text must stay truthful for Workers: no "host machine", no local recovery command.
- New behavior ships with a test. Schema changes use `CREATE TABLE IF NOT EXISTS` and bump `SCHEMA_VERSION`; never drop data.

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
- `DECISIONS.md` is append-only: when reversing or amending a recorded decision, add a new numbered decision with evidence and cost.
- `PROGRESS.md` records stage work and pitfalls; append a dated section after each acceptance item.
- `README.md` is the English default; `README.zh-CN.md` is the Chinese edition. Keep the two in sync.

## Platform pitfalls (learned the hard way)

- DO SQLite `rowsWritten` is cumulative per transaction; use `UPDATE … RETURNING` + `.toArray().length` to detect single-row consumption.
- workerd caps PBKDF2 at 100000 iterations. Local miniflare does not enforce this — a value that passes locally can 500 online.
- `@cloudflare/vitest-pool-workers` requires `isolatedStorage: false` for these DO SQLite tests; import bindings via `import { env } from "cloudflare:test"`.
- Local miniflare success is not proof for Hibernation/alarm/WebCrypto limits. Validate online or with `wrangler dev` and say which one was used.
- `ctx.waitUntil` must exist in tests that exercise fire-and-forget work (e.g. error recording).

## Known gaps (not bugs to "fix" casually)

- No R2; oversized vector blobs need it later.
- Stage3 background evolution worker is not implemented.
- MCP is stateless JSON; full SSE/sampling is out of scope.
- Artifact cap is 512 MB.
- Offline detection can lag up to one alarm window (5 min); `last_heartbeat_at` shows freshness.
- The bundled UI still references a few unimplemented optional endpoints (`/v1/embeddings/reindex`, `/v1/settings/ai/test/:id`, `/v1/evolution/lifecycle`). The core flows do not depend on them.

## Reference reading order

`README.md` → `docs/移植进度表.md` → `DECISIONS.md` → `PROGRESS.md` → `IMPLEMENTATION.md` → `ARCHITECTURE.md` → `RESOURCE_USAGE.md`.
