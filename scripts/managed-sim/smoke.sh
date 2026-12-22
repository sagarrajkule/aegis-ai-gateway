#!/usr/bin/env bash
# Runs DEPLOY.md's checks against the local stand-ins started by docker-compose.yml in this folder.
set -uo pipefail
cd "$(dirname "$0")"
G=http://127.0.0.1:18080 P=http://127.0.0.1:18082 D=http://127.0.0.1:13000
A=sim-admin-0123456789abcdef0123456789abcdef
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (got '$2', want '$3')"; fails=$((fails + 1)); fi; }
mk() { curl -s "$1/admin/keys" -H "Authorization: Bearer $A" -H 'content-type: application/json' -d "$2" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).secret))'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
hdr() { curl -s -D - -o /dev/null "${@:2}" | tr -d '\r' | awk -v h="$1:" 'tolower($1)==h{print $2}'; }
chat() { printf '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"%s"}]}' "$1"; }
logged() { [ "$(docker compose logs "$1" 2>&1 | grep -cF -- "$2")" -gt 0 ] && echo yes; }
sql() { docker compose exec -T neon psql -U neon_user -d neondb -tAc "$1"; }

check "readyz (direct Postgres)" "$(curl -s $G/readyz | grep -o '"status":"[a-z]*"')" '"status":"ready"'
check "readyz (via pooler)" "$(curl -s $P/readyz | grep -o '"status":"[a-z]*"')" '"status":"ready"'
check "/metrics without token" "$(code $G/metrics)" 401
check "/metrics with token" "$(code -H 'Authorization: Bearer sim-metrics-token' $G/metrics)" 200
check "semantic cache off on Upstash" "$(logged gateway '"semanticCache":false')" yes

KEY=$(mk $G '{"name":"smoke","rpmLimit":60}')
BKEY=$(mk $P '{"name":"smoke-budget","monthlyBudgetUsd":1}')
auth=(-H "Authorization: Bearer $KEY" -H 'content-type: application/json')
n=$RANDOM
msg=$(chat "My email is jane@acme.com. Repeat it ($n).")
check "PII redacted" "$(hdr x-aegis-pii-redacted $G/v1/chat/completions "${auth[@]}" -d "$msg")" 1
check "upstream saw placeholder" "$(logged fake-openai "My email is [EMAIL_1]. Repeat it ($n)")" yes
check "reply restored" "$(curl -s $G/v1/chat/completions "${auth[@]}" -d "$msg" | grep -q jane@acme.com && echo yes)" yes
check "exact cache hit" "$(hdr x-aegis-cache $G/v1/chat/completions "${auth[@]}" -d "$msg")" hit-exact
check "chat via pooler replica" "$(code $P/v1/chat/completions "${auth[@]}" -d "$(chat "pooled $RANDOM")")" 200
check "budgeted key via pooler" "$(code $P/v1/chat/completions -H "Authorization: Bearer $BKEY" -H 'content-type: application/json' -d "$(chat "budget $RANDOM")")" 200

check "dashboard login" "$(code -c /tmp/aegis-sim-jar -X POST $D/api/auth/login -H 'content-type: application/json' -d '{"password":"sim-dashboard-pass"}')" 200
sandbox() { curl -s -D - -o /dev/null -X POST $D/api/sandbox -H 'content-type: application/json' -H "x-forwarded-for: $1" -d "$2" | tr -d '\r' | awk -v h="$3:" 'tolower($1)==h{print $2}'; }
check "sandbox PII" "$(sandbox 203.0.113.1 "{\"prompt\":\"I am jane@acme.com ($n)\",\"simulateOutage\":false}" x-aegis-pii-redacted)" 1
check "sandbox failover" "$(sandbox 203.0.113.2 "{\"prompt\":\"hello ($n)\",\"simulateOutage\":true}" x-aegis-failovers)" 1

sleep 3
check "worker wrote logs" "$([ "$(sql 'select count(*) from request_logs')" -ge 6 ] && echo yes)" yes
check "dashboard stats" "$(curl -s -b /tmp/aegis-sim-jar "$D/api/admin/stats/overview?window=24h" | grep -c '"requests":[1-9]')" 1

before=$(sql 'select count(*) from request_logs')
docker compose stop upstash >/dev/null 2>&1
check "readyz degraded without Redis" "$(curl -s $G/readyz | grep -o '"status":"[a-z]*"')" '"status":"degraded"'
check "unbudgeted key fails open" "$(code $G/v1/chat/completions "${auth[@]}" -d "$(chat "outage $RANDOM")")" 200
check "budgeted key fails closed" "$(code $G/v1/chat/completions -H "Authorization: Bearer $BKEY" -H 'content-type: application/json' -d "$(chat "outage $RANDOM")")" 503
sleep 1
check "logs written to Postgres directly" "$([ "$(sql 'select count(*) from request_logs')" -gt "$before" ] && echo yes)" yes
docker compose start upstash >/dev/null 2>&1
sleep 3
check "budgeted key after Redis returns" "$(code $G/v1/chat/completions -H "Authorization: Bearer $BKEY" -H 'content-type: application/json' -d "$(chat "after $RANDOM")")" 200

echo "$fails failure(s)"
exit $((fails > 0))
