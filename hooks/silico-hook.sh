#!/usr/bin/env bash
# silico 统一薄 Hook 转发脚本（Claude Code / agy / Codex / 后续任意 Provider 共用）。
#
#   silico-hook.sh --provider claude
#   silico-hook.sh --provider agy
#   silico-hook.sh --provider codex
#
# 职责：从 stdin 读原生 Hook JSON → 补 paneId/provider/cwd → HMAC-SHA256 签名 → POST 本机 ingress。
# 铁律：任何失败都绝不拖垮 Agent —— 永远输出 {}（满足 agy stdout JSON 契约）并 exit 0。

set -uo pipefail

PROVIDER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) PROVIDER="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

finish() {
  printf '{}\n'
  exit 0
}

[ -n "$PROVIDER" ] || finish

HOME_DIR="${SILICO_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/silico}"

# 遵循 process.env > .env.local > .env 优先级
ORIG_HUB_HOST="${HUB_HOST:-}"
ORIG_HUB_PORT="${HUB_PORT:-}"
ORIG_HUB_SECRET="${HUB_SECRET:-}"

for ENV_FILE in "$HOME_DIR/.env" "$HOME_DIR/.env.local"; do
  if [ -f "$ENV_FILE" ]; then
    while IFS='=' read -r key value; do
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      case "$key" in
        HUB_HOST|HUB_PORT|HUB_SECRET)
          value="${value%$'\r'}"
          value="${value#"${value%%[![:space:]]*}"}"
          value="${value%"${value##*[![:space:]]}"}"
          if [[ "$value" == \"*\" && ${#value} -ge 2 ]]; then
            value="${value:1:${#value}-2}"
          elif [[ "$value" == \'*\' && ${#value} -ge 2 ]]; then
            value="${value:1:${#value}-2}"
          fi
          export "$key=$value"
          ;;
      esac
    done < <(grep -E '^[[:space:]]*(HUB_HOST|HUB_PORT|HUB_SECRET)[[:space:]]*=' "$ENV_FILE" 2>/dev/null)
  fi
done

[ -n "$ORIG_HUB_HOST" ] && HUB_HOST="$ORIG_HUB_HOST"
[ -n "$ORIG_HUB_PORT" ] && HUB_PORT="$ORIG_HUB_PORT"
[ -n "$ORIG_HUB_SECRET" ] && HUB_SECRET="$ORIG_HUB_SECRET"

HOST="${HUB_HOST:-127.0.0.1}"
PORT="${HUB_PORT:-7390}"
SECRET="${HUB_SECRET:-}"

[ -n "$SECRET" ] || finish
command -v curl >/dev/null 2>&1 || finish
command -v jq >/dev/null 2>&1 || finish
command -v openssl >/dev/null 2>&1 || finish

RAW="$(cat)"
[ -n "$RAW" ] || finish

PANE="${TMUX_PANE:-}"
PAYLOAD="$(
  printf '%s' "$RAW" | jq -ce \
    --arg pane "$PANE" \
    --arg provider "$PROVIDER" \
    --arg cwd "$PWD" \
    'if type == "object" then
       . + {provider: $provider}
         + (if $pane != "" then {paneId: $pane} else {} end)
         + (if (.cwd // "") == "" then {cwd: $cwd} else {} end)
     else error("not object") end' 2>/dev/null
)" || finish

SIG_HEX="$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$SECRET" 2>/dev/null | awk '{print $NF}')"
[ -n "$SIG_HEX" ] || finish
SIG="sha256=$SIG_HEX"

curl -sS --noproxy '*' --max-time 3 -X POST "http://$HOST:$PORT/ingress" \
  -H 'Content-Type: application/json' \
  -H "X-Silico-Signature: $SIG" \
  -H "X-Silico-Provider: $PROVIDER" \
  --data-binary "$PAYLOAD" >/dev/null 2>&1 || true

finish
