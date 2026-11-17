#!/usr/bin/env bash
# 逐阶段验证：每个渐进阶段单独跑测试 + 类型检查，证明每一层都可独立运行。
set -u
cd "$(dirname "$0")/.."

PHASES=(
  "P0 地基:test/health.test.ts"
  "P1 认证:test/auth.test.ts"
  "P2 配对与节点:test/nodes.test.ts test/ws.test.ts"
  "P3 RPC 桥:test/rpc.test.ts"
  "P4 MCP与OAuth:test/mcp.test.ts test/oauth.test.ts"
  "P5 Recall与Workflow:test/recall.test.ts"
  "P6 Artifact与加密:test/artifacts.test.ts"
  "P7 前端运维:test/ui.test.ts"
  "P8 AI增强:test/ai.test.ts"
  "P9 节省模式:test/economy.test.ts test/usage.test.ts"
  "P10 可观测性:test/ops.test.ts"
  "产品级 错误与边界:test/errors.test.ts"
  "运维 初始化闭环:test/bootstrap.test.ts"
)

echo "=== 全量类型检查 ==="
npx tsc --noEmit && echo "typecheck: PASS" || { echo "typecheck: FAIL"; exit 1; }
echo

PASS=0; FAIL=0
for entry in "${PHASES[@]}"; do
  name="${entry%%:*}"
  files="${entry#*:}"
  echo "--- $name ---"
  if npx vitest run $files --reporter=dot 2>&1 | grep -qE "Tests .*failed"; then
    echo "  $name: FAIL"
    FAIL=$((FAIL+1))
  else
    echo "  $name: PASS ($files)"
    PASS=$((PASS+1))
  fi
done

echo
echo "=== 结果：$PASS/$((${#PHASES[@]})) 阶段通过 ==="
[ "$FAIL" -eq 0 ]
