# `nexusdock-cli` — NexusDock Workers Companion Go CLI

English | [简体中文](./README.zh-CN.md)

A zero-dependency Go CLI for **NexusDock Workers** supporting cluster/node management, MCP node tool discovery & invocation, interactive/batch **JSONL** pipelines, and ergonomic **Codemode (`run_code`)** scripting.

## Build & Self-Test

```bash
cd cli
make build          # outputs ./bin/nexusdock-cli
make test-race      # runs go test -race -v ./...
make vet            # runs go vet ./...
```

## Quick Start

```bash
# 1. Configure endpoint & authenticate (auto-saves admin session + MCP Bearer token)
./bin/nexusdock-cli config set --url https://<your-nexusdock-domain>
./bin/nexusdock-cli login --username admin --password '<password>'

# Or use token-only mode via env vars (no admin login needed for MCP / tools / run_code)
export NEXUS_URL="https://<your-nexusdock-domain>"
export NEXUS_TOKEN="nx_..."
export NEXUS_NODE="node_xxx"   # optional; auto-selected when 1 online node exists
```

## Management Commands

```bash
nexusdock-cli health
nexusdock-cli status
nexusdock-cli nodes list [--jsonl]
nexusdock-cli nodes pair-code
nexusdock-cli nodes enable <node_id>
nexusdock-cli nodes disable <node_id>
nexusdock-cli nodes rename <node_id> "Mac Studio"
nexusdock-cli nodes overview <node_id>
nexusdock-cli nodes diagnostics <node_id>
nexusdock-cli nodes runtime --method GET <node_id> tasks
nexusdock-cli policy list
nexusdock-cli policy disable bash
nexusdock-cli policy save --replace safe-mode
nexusdock-cli policy activate safe-mode
nexusdock-cli token show
```

## Calling Node Tools

```bash
nexusdock-cli context
nexusdock-cli tools list [--search bash] [--jsonl]
nexusdock-cli tools inspect bash
nexusdock-cli call bash --arg cmd="uname -a"
nexusdock-cli call read_file --arg path=README.md --arg end_line=40
nexusdock-cli mcp search "github"
nexusdock-cli mcp call server:tool --args '{"repo":"demo"}'
```

## Codemode (`run_code`)

```bash
# Inline async JS body
nexusdock-cli run 'const d = await tools.list_dir({path: args.p}); return d.entries.length;' --arg p=.

# Expression shorthand (-e automatically wraps in return (...))
nexusdock-cli run -e 'await tools.bash({cmd: "go version"})'

# Script file + prelude + args
nexusdock-cli run -f script.js --prelude helpers.js --arg path=/tmp --arg limit=20

# Pipe from stdin
cat script.js | nexusdock-cli run -

# Built-in templates & dry-run preview
nexusdock-cli codemode templates
nexusdock-cli run --template parallel-bash --arg 'commands=["uname -a","go version"]'
nexusdock-cli run --template repo-scan --arg path=. --dry-run

# Generate TypeScript declarations for tools.* on the target node
nexusdock-cli codemode schema --node <node_id>
```

## JSONL Interactive & Batch Mode

Read newline-delimited JSON commands from `stdin` (or `-f file.jsonl`) and stream one JSONL response per line to `stdout`:

```bash
cat <<'EOF' | nexusdock-cli jsonl --concurrency 4
{"id":"1","op":"health"}
{"id":"2","op":"nodes.list"}
{"id":"3","op":"tools.call","tool":"bash","args":{"cmd":"uname -a"}}
{"id":"4","op":"run_code","expr":"await tools.list_dir({path: args.p})","args":{"p":"."}}
{"id":"5","op":"mcp.raw","method":"tools/list"}
EOF
```

Supported JSONL `op` values:
- System/Context: `ping`, `health`, `ready`, `status`, `ops`, `usage`, `context`
- Nodes: `nodes.list`, `nodes.get`, `nodes.pair_code`, `nodes.enable`, `nodes.disable`, `nodes.rename`, `nodes.delete`, `nodes.overview`, `nodes.diagnostics`, `nodes.runtime`
- Tool Policy: `policy.list`, `policy.toggle`, `policy.save`, `policy.activate`
- Tools & Codemode: `tools.list`, `tools.search`, `tools.inspect`, `tools.call`, `run_code`, `codemode`, `mcp.raw`
