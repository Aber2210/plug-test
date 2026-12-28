#!/usr/bin/env bash
# Moox v5 视觉走查造数脚本：admin + 3 普通用户，1 个走完整下单→沙箱支付→Pro，
# AI 会话/调用若干，审计记录自然累积；另留一个 pending 订单 + 一个 closed 订单。
set -eo pipefail
# ⚠ Windows 坑：curl.exe 传中文 argv 会按 ANSI(GBK) 编码发出，服务端按 UTF-8 解码即变 U+FFFD 乱码（2026-11-14 实测）。
# 含中文的 JSON payload 一律走 scripts/data/ 下的 UTF-8 数据文件 + curl --data-binary @file；内联 JSON 只允许 ASCII。
BASE=http://127.0.0.1:8787
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
_DB_RAW="${MOOX_DB_PATH:-$SCRIPT_DIR/../data/moox.db}"
if command -v cygpath >/dev/null 2>&1; then _DB_POSIX=$(cygpath -u "$_DB_RAW"); else _DB_POSIX="${_DB_RAW//\\//}"; fi
OUT="${MOOX_OUTBOX_DIR:-$(dirname "$_DB_POSIX")/outbox}"
if command -v cygpath >/dev/null 2>&1; then OUT=$(cygpath -u "$OUT"); else OUT="${OUT//\\//}"; fi
J() { python - "$1" "$2" <<'EOF'
import json,sys
data=json.load(open(sys.argv[1],encoding='utf-8'))
key=sys.argv[2]
items=[x for x in data if x.get('email')==sys.argv[3]] if len(sys.argv)>3 else data
if key=='last': print(items[-1]['otp'])
EOF
}
otp_for() { # email -> latest otp（Windows Python 需原生盘符路径，防 MSYS /d 挂载点差异）
  PY_OUT="$OUT"
  if command -v cygpath >/dev/null 2>&1; then PY_OUT=$(cygpath -w "$OUT"); fi
  python - "$1" "$PY_OUT" <<'EOF'
import json,sys,glob,os
email=sys.argv[1]; out=sys.argv[2]
best=None
for f in sorted(glob.glob(os.path.join(out,'*.json'))):
    for x in json.load(open(f,encoding='utf-8')):
        if x.get('email')==email: best=x
print(best['otp'] if best else '')
EOF
}
reg() { # email password name
  curl -s --fail-with-body -X POST "$BASE/api/v2/auth/sign-up/email" -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\",\"name\":\"$3\"}" >/dev/null
  OTP=$(otp_for "$1")
  curl -s --fail-with-body -X POST "$BASE/api/v2/auth/email-otp/verify-email" -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"otp\":\"$OTP\"}" >/dev/null
  curl -s --fail-with-body -c "/tmp/cj-$1.txt" -X POST "$BASE/api/v2/auth/sign-in/email" -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\"}" >/dev/null
  echo "registered+verified: $1 (otp=$OTP)"
}
CJ() { echo "/tmp/cj-$1.txt"; }

main() {
  reg admin@moox.local Admin1234 ""
  reg alice@demo.local Alice1234 "Alice"
  reg bob@demo.local Bobby1234 "Bob"
  reg carol@demo.local Carol1234 "Carol"

  # alice: 下单 pro/月/wechat → 沙箱支付 → Pro；再加一单 pending（演示待支付）、一单 free/closed
  ORD1=$(curl -s --fail-with-body -b "$(CJ alice@demo.local)" -X POST "$BASE/api/v2/orders" -H 'content-type: application/json' \
    -d '{"plan":"pro","period":"month","channel":"wechat"}')
  OID1=$(echo "$ORD1" | python -c "import json,sys;print(json.load(sys.stdin)['order']['id'])")
  TOK1=$(echo "$ORD1" | python -c "import json,sys;print(json.load(sys.stdin)['order']['sandboxToken'])")
  curl -s --fail-with-body -b "$(CJ alice@demo.local)" -X POST "$BASE/api/v2/pay/sandbox/$OID1/complete" -H 'content-type: application/json' \
    -d "{\"sandboxToken\":\"$TOK1\"}" >/dev/null && echo "alice paid $OID1"

  ORD2=$(curl -s --fail-with-body -b "$(CJ bob@demo.local)" -X POST "$BASE/api/v2/orders" -H 'content-type: application/json' \
    -d '{"plan":"pro","period":"year","channel":"alipay"}')
  OID2=$(echo "$ORD2" | python -c "import json,sys;print(json.load(sys.stdin)['order']['id'])")
  echo "bob pending order: $OID2"

  # free 档不可下单（services/orders.ts：free 为默认档，无购买语义）——closed 演示单用 pro/月
  ORD3=$(curl -s --fail-with-body -b "$(CJ carol@demo.local)" -X POST "$BASE/api/v2/orders" -H 'content-type: application/json' \
    -d '{"plan":"pro","period":"month","channel":"wechat"}')
  OID3=$(echo "$ORD3" | python -c "import json,sys;print(json.load(sys.stdin)['order']['id'])")
  # 无 /orders/:id/close 端点：closed 由 ORDER_TTL 超时惰性关闭（services/orders.ts，读取时置 closed）
  echo "carol pending order (auto-closes at TTL): $OID3"

  # AI：alice 多次调用（沙箱应答）+ 会话云同步
  for i in 1 2 3 4 5 6; do
    curl -s --fail-with-body -b "$(CJ alice@demo.local)" -X POST "$BASE/api/v2/ai/chat/completions" -H 'content-type: application/json' \
      -d '{"model":"moox-lite","messages":[{"role":"user","content":"walkthrough chat test '"$i"'"}]}' >/dev/null
  done
  curl -s --fail-with-body -b "$(CJ alice@demo.local)" -X PUT "$BASE/api/v2/ai/sessions/sess-alice-01" -H 'content-type: application/json; charset=utf-8' \
    --data-binary "@$SCRIPT_DIR/data/walkthrough-sess-alice-01.json" >/dev/null
  curl -s --fail-with-body -b "$(CJ alice@demo.local)" -X PUT "$BASE/api/v2/ai/sessions/sess-alice-02" -H 'content-type: application/json; charset=utf-8' \
    --data-binary "@$SCRIPT_DIR/data/walkthrough-sess-alice-02.json" >/dev/null
  for i in 1 2; do
    curl -s --fail-with-body -b "$(CJ bob@demo.local)" -X POST "$BASE/api/v2/ai/chat/completions" -H 'content-type: application/json' \
      -d '{"model":"moox-pro","messages":[{"role":"user","content":"bob walkthrough test '"$i"'"}]}' >/dev/null
  done
  curl -s --fail-with-body -b "$(CJ admin@moox.local)" -X POST "$BASE/api/v2/ai/chat/completions" -H 'content-type: application/json' \
    -d '{"model":"moox-lite","messages":[{"role":"user","content":"admin smoke chat"}]}' >/dev/null || true

  # 登录失败 2 次（审计 login-fail）
  curl -s --fail-with-body -X POST "$BASE/api/v2/auth/sign-in/email" -H 'content-type: application/json' \
    -d '{"email":"bob@demo.local","password":"WrongPass1"}' >/dev/null || true

  echo "---- verify admin state ----"
  curl -s --fail-with-body -b "$(CJ admin@moox.local)" "$BASE/api/v2/admin/metrics/overview" | head -c 600
  echo

}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
