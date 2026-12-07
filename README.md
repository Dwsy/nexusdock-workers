# NexusDock — Cloudflare Workers Edition

English | [简体中文](./README.zh-CN.md)

An equivalent TypeScript rewrite of [uvwt/nexusdock](https://github.com/uvwt/nexusdock) running on **Cloudflare Workers**, paired with a zero-dependency **Go companion CLI (`cli/` — `nexusdock-cli`)** for node management, MCP tool invocation, JSONL streaming pipelines, and Codemode (`run_code`) execution.

Documentation:
- **[cli/README.md](./cli/README.md)** ([简体中文](./cli/README.zh-CN.md)) — Companion Go CLI (`nexusdock-cli`): node management, tool calls, JSONL interactive/batch mode, and Codemode (`run_code`)
- **[docs/移植进度表.md](./docs/移植进度表.md)** — porting progress table (Chinese): stage-by-stage status, acceptance checklist, and known gaps
- **[DECISIONS.md](./DECISIONS.md)** — architecture & design decision log (D1–D24): context → options → choice → evidence → cost
- **[PROGRESS.md](./PROGRESS.md)** — full stage log, online operations, and pitfalls
- **[IMPLEMENTATION.md](./IMPLEMENTATION.md)** — source files, key contracts, tests, and verification commands
- **[ARCHITECTURE.md](./ARCHITECTURE.md)** — architecture and Go → Workers mechanism mapping
- **[RESOURCE_USAGE.md](./RESOURCE_USAGE.md)** — resource measurements and economy mode (−90% writes, 11 → 115 nodes)

## Architecture

- **Worker (`src/index.ts`, `src/routes/`)**: HTTP routing, auth/CSRF, MCP Streamable HTTP (`/mcp`, `/mcp/manual`, `/mcp/manual/nodes/:id`), OAuth 2.0/DCR, runtime proxy, cloud tool policy (`/v1/settings/tools`), server icons (`serverInfo.icons` + favicon/manifest), and static Web UI
- **ControlDO**: accounts, sessions, OAuth grants, node registry, pairing codes, MCP token, cloud tool profiles, and audit log (single strongly-consistent DO SQLite)
- **NodeDO** (one per node): WebSocket Hibernation bridge, pending RPC, heartbeat alarm, and artifact chunked transfer
- **RecallDO**: Recall documents, workflow templates, cards, encrypted private notes, and lifecycle records (DO SQLite)
- **Web UI (`web/` → `public/`)**: React/Vite management console built with `npm run web:build`
- **Companion Go CLI (`cli/`)**: zero-dependency Go CLI (`nexusdock-cli`) speaking both the `/v1/*` control-plane API and stateless `/mcp` JSON-RPC 2.0

## Companion Go CLI (`nexusdock-cli`)

Build or install the companion CLI from `cli/`:

```bash
cd cli
make build          # outputs ./bin/nexusdock-cli
make install        # installs into $(go env GOPATH)/bin/nexusdock-cli
make test-race      # runs go test -race -v ./...
```

Core capabilities:
- **Management**: multi-profile config (`config set/show/use`), admin login with automatic CSRF & MCP token capture (`login`/`logout`/`token`), node lifecycle (`nodes list/get/pair-code/enable/disable/rename/delete/overview/diagnostics/runtime`), and cloud tool policy (`policy list/enable/disable/save/activate`).
- **Node Tool Invocation**: `context`, `tools list/search/inspect/call`, `call <tool> --arg k=v`, and dynamic MCP helpers (`mcp search/inspect/call/raw`) with automatic `node_id` resolution by node name or single online node.
- **Codemode (`run_code`)**: inline async JS (`run '...'`), single-expression shorthand (`run -e '...'`), script files & stdin (`run -f script.js` / `run -`), reusable `--prelude` files, built-in templates (`codemode templates`), `--dry-run`, and TypeScript `tools.*` declaration generation (`codemode schema`).
- **JSONL Interactive & Batch Mode**: pipe newline-delimited JSON commands into `nexusdock-cli jsonl [--concurrency N] [--fail-fast]` to stream 1-line JSONL responses correlated by `id`.

```bash
# Quick example
nexusdock-cli config set --url https://<your-worker>
nexusdock-cli login --username admin --password '<password>'
nexusdock-cli nodes list
nexusdock-cli --node mac call bash --arg cmd="uname -a"
nexusdock-cli --node mac run -e '(await tools.bash({cmd: args.c, execution_mode: "sync"})).stdout.trim()' --arg c="go version"
printf '{"id":"1","op":"health"}\n{"id":"2","op":"nodes.list"}\n' | nexusdock-cli jsonl --concurrency 2
```

See [cli/README.md](./cli/README.md) for the full command and JSONL protocol reference.

## Local Development

```bash
npm install
npm run typecheck       # TypeScript type check
npx vitest run          # @cloudflare/vitest-pool-workers suite
npm run verify:phases   # stage-by-stage verification (13/13)
npm run web:build       # rebuild Web UI assets into public/
npm run dev             # local wrangler dev with loopback PUBLIC_URL
```

## Deployment (Empty Account → Working Deployment)

Prerequisites: `npx wrangler login`, and an available Worker `name` in `wrangler.toml`.

```bash
cp .env.example .env.local   # set NEXUS_PUBLIC_URL (git-ignored, never commit)
bash scripts/deploy.sh
```

`scripts/deploy.sh` runs: login check → `typecheck` + full test suite → inject `PUBLIC_URL` via `wrangler deploy --var` → create `NEXUS_MASTER_SECRET` if missing → deploy → poll `/health` and `/ready` → run `scripts/init-admin.sh` if uninitialized → verify login → delete the one-time `NEXUS_ADMIN_BOOTSTRAP` secret.

Manual equivalent:

```bash
# Master key (HMAC/AES root; write-only)
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put NEXUS_MASTER_SECRET
# Optional fixed MCP token (auto-generated in ControlDO if omitted)
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put MCP_ACCESS_TOKEN
# PUBLIC_URL is passed at deploy time via --var
npx wrangler deploy --var "PUBLIC_URL:https://your-domain.example"
bash scripts/init-admin.sh
```

> Password recovery: the Workers edition has no local host CLI recovery command. Use `/v1/admin/reset-password` with the one-time `NEXUS_ADMIN_BOOTSTRAP` secret, or redeploy a fresh Worker.

## Usage

1. Open `https://<your-worker>` and sign in with the administrator account.
2. Go to **Settings → System & nodes** and generate a pairing code (or run `nexusdock-cli nodes pair-code`).
3. On your AgentDock node: `agentdock nexus pair --endpoint https://<your-worker> --code <code>`.
4. Connect an AI client to `https://<your-worker>/mcp` using a Bearer MCP Access Token or OAuth 2.0 (DCR + PKCE S256).
   - Manual LLM bridge endpoints are isolated on `/mcp/manual` and `/mcp/manual/nodes/:id`.
   - Manage exposed `/mcp` tools and saved profiles under **Settings → Tool policy** (`/v1/settings/tools`) or via `nexusdock-cli policy`.
   - Manage OAuth grants (app name, User-Agent, last request, custom labels, revocation) under **Settings → MCP access → OAuth clients**.

MCP exposes the 8 canonical tools (`agentdock_context`, `workspace_context`, `recall_search`, `recall_read`, `recall_write`, `recall_maintain`, `private_note_manage`, `workflow_template_manage`) plus all node-published tools routed by `node_id` over WebSocket.

## Differences from the Go Edition (Known Trade-offs)

- **Password hashing**: PBKDF2-SHA256 (100k iterations, workerd's hard cap) instead of argon2id; the algorithm prefix is stored in the hash for future migration.
- **Storage**: Durable Object SQLite (no filesystem or R2; persistent vector reindexing endpoints explicitly return `501`).
- **Encrypted private notes**: WebCrypto `AES-GCM-256` derived from `NEXUS_MASTER_SECRET` instead of `age`/X25519 `.keys` files.
- **Artifacts**: signed URLs, chunked transfers, SHA-256 verification; 64 MiB download buffer cap within the 128 MiB isolate memory limit.
- **MCP transport**: stateless JSON over HTTP POST (`GET /mcp` returns `405`); `ui://agentdock/*` uses a lightweight compatible renderer.
- **OAuth 2.0**: full DCR + PKCE S256 + refresh token rotation + replay detection.
