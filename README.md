# NexusDock — Cloudflare Workers Edition

English | [简体中文](./README.zh-CN.md)

An equivalent TypeScript rewrite of [uvwt/nexusdock](https://github.com/uvwt/nexusdock), running on Cloudflare Workers. Implemented in verifiable stages; every stage can be run and tested independently.

Documentation:
- **[docs/移植进度表.md](./docs/移植进度表.md)** — porting progress table (Chinese): stage-by-stage status, acceptance checklist, and known gaps
- **[DECISIONS.md](./DECISIONS.md)** — decision log (15 entries): context → options → choice → evidence → cost ("why it is built this way")
- **[PROGRESS.md](./PROGRESS.md)** — full progress: P0–P10, online operations, every pitfall
- [IMPLEMENTATION.md](./IMPLEMENTATION.md) — what was implemented per stage: source files, key code, tests, verification commands
- [ARCHITECTURE.md](./ARCHITECTURE.md) — architecture and Go → Workers mechanism mapping
- [RESOURCE_USAGE.md](./RESOURCE_USAGE.md) — resource measurements and economy mode (−90% writes, 11 → 115 nodes)

## Architecture

- **Worker** (`src/index.ts`, `src/routes/`): routing, authentication, MCP Streamable HTTP, static UI
- **ControlDO**: accounts / sessions / OAuth / node registry / pairing codes / MCP token / audit (single instance, strongly consistent)
- **NodeDO** (one per node): WebSocket Hibernation, pending RPC, heartbeat alarm, artifact chunks
- **RecallDO**: Recall / workflow / private-notes / lifecycle index and content (DO SQLite)

## Local development

```bash
npm install
npm run typecheck       # type check
npm test                # vitest-pool-workers, 76 tests
npm run verify:phases   # stage-by-stage verification: 13/13
npm run dev             # wrangler dev (local)
```

## Deployment (empty account → working deployment)

Prerequisites: `npx wrangler login`; the `name` in `wrangler.toml` must be an available Worker name.

```bash
cp .env.example .env.local   # set NEXUS_PUBLIC_URL (git-ignored)
bash scripts/deploy.sh
```

The script performs: login check → `typecheck` + full test suite → inject `PUBLIC_URL` via `wrangler deploy --var` → create `NEXUS_MASTER_SECRET` if missing → deploy → poll `/health` and `/ready` → run `scripts/init-admin.sh` when the instance is not initialized → verify login → delete the one-time `NEXUS_ADMIN_BOOTSTRAP` secret.

Manual equivalent:

```bash
# Master key (HMAC/AES root; write-only, never readable again)
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put NEXUS_MASTER_SECRET
# Optional: fixed MCP token (auto-generated in the DO if omitted)
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put MCP_ACCESS_TOKEN
# PUBLIC_URL is read from .env.local by deploy.sh and passed with --var
npx wrangler deploy --var "PUBLIC_URL:https://your-domain.example"
bash scripts/init-admin.sh
```

> Password recovery: the Workers edition has no on-host recovery command. Resetting requires deleting the Worker (which wipes all DO data), redeploying, and initializing again.

## Usage

1. Open `https://<your-worker>` and sign in with the administrator account.
   - The first admin is created through `POST /v1/admin/init` (bootstrap secret or loopback during development).
2. Settings → System & nodes → create a pairing code.
3. On the AgentDock node: `agentdock nexus pair --endpoint https://<your-worker> --code <code>`.
4. Connect an AI client to MCP at `https://<your-worker>/mcp` using a Bearer MCP Access Token or OAuth.

Under **Settings → MCP access → OAuth clients**, view each grant's app name, User-Agent, authorization time, and latest MCP request. You can label or revoke each grant individually. Existing grants gain a User-Agent when the client next reports one.

MCP tools: the 8 canonical tools from `agentdock-protocol/mcpcontract` — `agentdock_context`, `workspace_context`, `recall_search`, `recall_read`, `recall_write`, `recall_maintain`, `private_note_manage`, `workflow_template_manage` — plus node tools projected from each connected node (routed with `node_id` over the node WebSocket). `workspace_context` is published by nodes and republished under the Nexus input profile. MCP App resources (`ui://agentdock/*`) are served when `mcp_apps_enabled` is on.

## Differences from the Go edition (known trade-offs)

- **Password hashing**: PBKDF2-SHA256 (100k iterations, workerd's hard cap) instead of argon2id; the algorithm is encoded in the hash format for future migration.
- **Storage**: everything lives in Durable Object SQLite; no filesystem or R2 (R2 can be added later for oversized vector blobs).
- **Encrypted backups**: WebCrypto AES-GCM instead of age/X25519.
- **Artifacts**: signed URLs, chunked reads, SHA verification; 512 MB per-file cap due to Workers response limits.
- **Web UI**: the original compiled frontend is reused (`public/`); API shapes follow the fields it actually reads.
- **OAuth**: full DCR + PKCE S256 + refresh rotation + replay detection.
- **Session/audit migration**: fresh deployments start from an empty database; legacy Go data files are not imported.

## First deployment and initialization

The public origin is never written into the repository. Put it in `.env.local` (see `.env.example`, git-ignored), then:

```bash
bash scripts/deploy.sh
```

Secrets: `NEXUS_MASTER_SECRET` (generated once by `deploy.sh`), `MCP_ACCESS_TOKEN` (optional); the one-time `NEXUS_ADMIN_BOOTSTRAP` exists only during initialization and is deleted afterwards. `PUBLIC_URL` is passed to each deployment with `--var`.

Initialize the administrator separately (credentials are entered locally, never sent to a third party):

```bash
bash scripts/init-admin.sh
```

The script checks status → asks for or generates a bootstrap token → writes the Cloudflare secret → prompts for the account and password → calls `/v1/admin/init` → verifies login → deletes the bootstrap secret.

> Workers has no "host": initialization goes through `/v1/admin/init`; there is no local `admin init` command to look for.

## Verification status

typecheck ✅ · **76 tests green (16 files)** · `npm run verify:phases` 13/13 · `wrangler deploy --dry-run` ✅ · deployed and verified online: initialized=true, admin login HTTP 200, valid session, `/v1/system/status` ok.
Real-node loop (wrangler dev + AgentDock core): pair 201 → WebSocket handshake → tool.call → runtime.request all pass. See PROGRESS.md.

Known online pitfalls: workerd's PBKDF2 cap of 100000 (D6); misleading frontend copy (D11/D15); pairing must return 201 and the alarm must not kill healthy sockets (D14).
