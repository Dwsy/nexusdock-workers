#!/usr/bin/env bash
# 初始化 NexusDock Workers 版管理员。
# 凭证全部由你在本地输入，不经过聊天/第三方。
# 用法：在 .env.local 写 NEXUS_PUBLIC_URL，或 bash scripts/init-admin.sh https://your-domain
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env.local ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env.local
  set +a
fi

URL="${1:-${NEXUS_PUBLIC_URL:-}}"
if [ -z "$URL" ]; then
  echo "缺少公开域名：在 .env.local 写 NEXUS_PUBLIC_URL=https://your-domain 或作为第一个参数传入" >&2
  exit 1
fi
URL="${URL%/}"

echo "NexusDock 初始化  →  $URL"
echo

# 1) 已初始化则跳过
STATUS="$(curl -fsS --max-time 15 "$URL/v1/auth/status" || true)"
if printf '%s' "$STATUS" | grep -q '"initialized":true'; then
  echo "管理员已存在，跳过初始化。"
  echo "Workers 版没有主机内的恢复命令。确需重置：删除该 Worker（会清空全部 DO 数据）后重新部署并初始化。"
  exit 0
fi

# 2) bootstrap 令牌：输入或自动生成（只显示一次）
read -r -p "输入 bootstrap 令牌（留空则自动生成）: " BOOTSTRAP
if [ -z "$BOOTSTRAP" ]; then
  BOOTSTRAP="$(openssl rand -hex 24)"
  echo "已自动生成 bootstrap: $BOOTSTRAP"
  echo "（只显示这一次；初始化成功后会从 Cloudflare 删除）"
fi

# 3) 写入 Cloudflare secret
printf '%s' "$BOOTSTRAP" | npx wrangler secret put NEXUS_ADMIN_BOOTSTRAP
echo "secret 已更新，等待生效..."
sleep 6

# 4) 管理员账号密码（本地输入，不回显）
read -r -p "管理员用户名 [admin]: " USERNAME
USERNAME="${USERNAME:-admin}"
while true; do
  read -r -s -p "密码（至少 12 位）: " PASSWORD; echo
  if [ "${#PASSWORD}" -lt 12 ]; then
    echo "太短，至少 12 位，重试。"
    continue
  fi
  read -r -s -p "再输一次密码: " PASSWORD2; echo
  [ "$PASSWORD" = "$PASSWORD2" ] && break
  echo "两次不一致，重试。"
done

json_credentials() {
  NX_USER="$USERNAME" NX_PASS="$PASSWORD" python3 -c '
import json, os
print(json.dumps({"username": os.environ["NX_USER"], "password": os.environ["NX_PASS"]}, ensure_ascii=False))
'
}

post_json() {
  local path="$1" body="$2" extra=()
  [ -n "${3:-}" ] && extra=(-H "Authorization: Bearer $3")
  curl -sS --max-time 20 -w '\n%{http_code}' -X POST "$URL$path" \
    "${extra[@]}" -H 'Content-Type: application/json' -d "$body"
}

# 5) 初始化
RESP="$(post_json /v1/admin/init "$(json_credentials)" "$BOOTSTRAP")"
CODE="$(printf '%s' "$RESP" | tail -1)"
BODY_OUT="$(printf '%s' "$RESP" | sed '$d')"
echo
echo "初始化结果 HTTP $CODE: $BODY_OUT"

if [ "$CODE" != "200" ] && [ "$CODE" != "409" ]; then
  echo "失败。若提示 secret 未生效，稍等几秒重跑本脚本（bootstrap 留空重新生成即可）。" >&2
  exit 1
fi
# 409 = 期间已被初始化；继续用输入的账号密码验证登录。

# 6) 验证真的能登录
echo "正在验证登录..."
LOGIN_RESP="$(post_json /v1/auth/login "$(json_credentials)")"
LOGIN_CODE="$(printf '%s' "$LOGIN_RESP" | tail -1)"
if [ "$LOGIN_CODE" != "200" ]; then
  echo "登录验证失败（HTTP $LOGIN_CODE）。" >&2
  exit 1
fi

# 7) 清理一次性 bootstrap secret（失败不阻塞，打印手动命令）
if printf 'y\n' | npx wrangler secret delete NEXUS_ADMIN_BOOTSTRAP >/dev/null 2>&1; then
  echo "已删除一次性 secret NEXUS_ADMIN_BOOTSTRAP。"
else
  echo "初始化成功，但自动删除 bootstrap secret 失败；请手动执行：npx wrangler secret delete NEXUS_ADMIN_BOOTSTRAP"
fi

echo
echo "初始化完成，登录验证通过 ✅"
echo "打开 $URL 用 $USERNAME 登录即可。"
