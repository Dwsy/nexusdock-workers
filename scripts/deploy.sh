#!/usr/bin/env bash
# 从空账号到线上可用的一条龙部署。
# 用法：cp .env.example .env.local 并按需填写；然后 bash scripts/deploy.sh
#      也可临时覆盖：bash scripts/deploy.sh https://your-domain.example
# 前提：已 `npx wrangler login`。
set -euo pipefail

cd "$(dirname "$0")/.."

# 部署配置只存在项目内被 git 忽略的 .env.local，绝不写进仓库。
if [ -f .env.local ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env.local
  set +a
fi

PUBLIC_URL="${1:-${NEXUS_PUBLIC_URL:-}}"
if [ -z "$PUBLIC_URL" ]; then
  echo "缺少公开域名：在 .env.local 写 NEXUS_PUBLIC_URL=https://your-domain 或作为第一个参数传入" >&2
  exit 1
fi
case "$PUBLIC_URL" in
  https://*) ;;
  *) echo "PUBLIC_URL must be an HTTPS origin (public_url / OAuth issuer)" >&2; exit 1 ;;
esac
PUBLIC_URL="${PUBLIC_URL%/}"

echo "== 1/5 预检：登录态 + 类型检查 + 全量测试 =="
npx wrangler whoami >/dev/null 2>&1 || { echo "未登录 Cloudflare，请先运行：npx wrangler login" >&2; exit 1; }
npm run typecheck
npx vitest run

echo "== 2/5 主密钥（已存在则保留） =="

has_secret() {
  npx wrangler secret list 2>/dev/null | python3 -c '
import json, sys
try:
    names = {item["name"] for item in json.load(sys.stdin)}
except Exception:
    sys.exit(1)
sys.exit(0 if sys.argv[1] in names else 1)
' "$1"
}
if has_secret NEXUS_MASTER_SECRET; then
  echo "NEXUS_MASTER_SECRET 已存在，保留。"
else
  echo "生成并写入 NEXUS_MASTER_SECRET（HMAC/AES 根密钥，写后不可见）。"
  openssl rand -hex 32 | npx wrangler secret put NEXUS_MASTER_SECRET
fi

echo "== 3/5 部署（PUBLIC_URL 通过 --var 注入，不落仓库） =="
npx wrangler deploy --var "PUBLIC_URL:$PUBLIC_URL"

echo "== 4/5 验证线上健康 =="
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 5 "$PUBLIC_URL/health" >/dev/null 2>&1 \
     && curl -fsS --max-time 5 "$PUBLIC_URL/ready" >/dev/null 2>&1; then
    echo "health/ready OK"
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    echo "部署后 30 次探测仍不健康：$PUBLIC_URL/health" >&2
    exit 1
  fi
  sleep 2
done

echo "== 5/5 管理员初始化 =="
STATUS="$(curl -fsS --max-time 10 "$PUBLIC_URL/v1/auth/status" || true)"
if printf '%s' "$STATUS" | grep -q '"initialized":true'; then
  echo "管理员已存在，跳过初始化。"
else
  echo "尚未初始化，进入管理员创建流程（凭证在本地输入）。"
  bash scripts/init-admin.sh "$PUBLIC_URL"
fi

echo
echo "完成。"
echo "  控制台：$PUBLIC_URL"
echo "  MCP：   $PUBLIC_URL/mcp（Bearer MCP Access Token 或 OAuth）"
echo "  运维：  $PUBLIC_URL/v1/system/status | /v1/system/usage | /v1/system/ops（需管理员会话）"
