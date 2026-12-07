# `nexusdock-cli` — NexusDock Workers 配套 Go CLI

[English](./README.md) | 简体中文

面向 **NexusDock Workers** 的零外部依赖 Go 命令行工具，支持集群与节点管理、MCP 节点工具发现与调用、交互/批处理 **JSONL** 管道，以及便捷的 **Codemode（`run_code`）** 脚本执行。

## 编译、安装与自测

```bash
cd cli
make build          # 生成 ./bin/nexusdock-cli
make install        # 安装到 $(go env GOPATH)/bin/nexusdock-cli
make test-race      # 运行 go test -race -v ./...
make vet            # 运行 go vet ./...
```

## 快速上手

```bash
# 1. 配置服务地址并登录（自动保存 Admin Session、CSRF 与 MCP Bearer Token）
nexusdock-cli config set --url https://<your-nexusdock-domain>
nexusdock-cli login --username admin --password '<password>'

# 或仅通过环境变量使用 MCP Token（无需管理员登录即可调用工具与 run_code）
export NEXUS_URL="https://<your-nexusdock-domain>"
export NEXUS_TOKEN="nx_..."
export NEXUS_NODE="mac"   # 可选；单在线节点时自动选择，支持传 node_id 或节点名称
```

## 管理命令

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

## 发现与调用 Node Tool

```bash
nexusdock-cli context
nexusdock-cli tools list [--search bash] [--jsonl]
nexusdock-cli tools inspect bash
nexusdock-cli --node mac call bash --arg cmd="uname -a"
nexusdock-cli --node mac call read_file --arg path=README.md --arg end_line=40
nexusdock-cli --node mac mcp search "github"
nexusdock-cli --node mac mcp call server:tool --args '{"repo":"demo"}'
```

## Codemode（`run_code`）

```bash
# 内联异步 JS 函数体
nexusdock-cli --node mac run 'const d = await tools.list_dir({path: args.p}); return d.entries.length;' --arg p=.

# 单表达式简写（-e 自动包裹为 return (...)）
nexusdock-cli --node mac run -e '(await tools.bash({cmd: "go version", execution_mode: "sync"})).stdout.trim()'

# 脚本文件 + 公共 prelude + 参数
nexusdock-cli --node mac run -f script.js --prelude helpers.js --arg path=/tmp --arg limit=20

# 从标准输入读取脚本
cat script.js | nexusdock-cli --node mac run -

# 内置模板与 dry-run 预览
nexusdock-cli codemode templates
nexusdock-cli --node mac run --template parallel-bash --arg 'commands=["uname -a","go version"]'
nexusdock-cli run --template repo-scan --arg path=. --dry-run

# 生成目标节点可用 tools.* 的 TypeScript 声明（便于人工或 LLM 编写脚本）
nexusdock-cli codemode schema --node mac
```

## JSONL 交互与批处理模式

从 `stdin`（或 `-f file.jsonl`）读取逐行 JSON 指令，每条命令即时输出一行 JSONL 响应到 `stdout`：

```bash
cat <<'EOF' | nexusdock-cli --node mac jsonl --concurrency 4
{"id":"1","op":"health"}
{"id":"2","op":"nodes.list"}
{"id":"3","op":"tools.call","tool":"bash","args":{"cmd":"uname -a"}}
{"id":"4","op":"run_code","expr":"(await tools.bash({cmd: args.c, execution_mode: 'sync'})).stdout.trim()","args":{"c":"go version"}}
{"id":"5","op":"mcp.raw","method":"tools/list"}
EOF
```

支持的 JSONL `op` 列表：
- 系统与上下文：`ping`、`health`、`ready`、`status`、`ops`、`usage`、`context`
- 节点管理：`nodes.list`、`nodes.get`、`nodes.pair_code`、`nodes.enable`、`nodes.disable`、`nodes.rename`、`nodes.delete`、`nodes.overview`、`nodes.diagnostics`、`nodes.runtime`
- 工具策略：`policy.list`、`policy.toggle`、`policy.save`、`policy.activate`
- 工具与 Codemode：`tools.list`、`tools.search`、`tools.inspect`、`tools.call`、`run_code`、`codemode`、`mcp.raw`
