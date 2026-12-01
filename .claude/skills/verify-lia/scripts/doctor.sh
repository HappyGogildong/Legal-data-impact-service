#!/usr/bin/env bash
# 읽기 전용 — 이 인스턴스를 몰아도 되는지. 실패 항목마다 FAIL 을 찍고 끝에 0/1 로 끝난다.
set -uo pipefail

ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
STATE="$ROOT/.verify/run"
fail=0
check() { if eval "$2" > /dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }

[ -f "$STATE/core.winpid" ] || { echo "FAIL 띄운 인스턴스 없음 — launch.sh"; exit 1; }
CORE_PORT=$(cat "$STATE/core.port")
WEB_PORT=$(cat "$STATE/web.port")

check "core 프로세스 살아 있음" "tasklist //FI \"PID eq $(cat "$STATE/core.winpid")\" | grep -q java"
check "core 포트 $CORE_PORT 를 우리 프로세스가 연다" "netstat -ano | grep -E '[:.]$CORE_PORT +.*LISTENING' | grep -qw $(cat "$STATE/core.winpid")"
check "core health UP" "curl -sf http://localhost:$CORE_PORT/actuator/health | grep -q '\"status\":\"UP\"'"
check "법령 데이터 있음" "curl -sf http://localhost:$CORE_PORT/api/v1/data-status | grep -q ."
check "web 이 우리 core 로 프록시" "curl -sf http://localhost:$WEB_PORT/api/v1/data-status | grep -q ."
check "띄운 뒤 HEAD 변경 없음" "[ \"$(git -C "$ROOT" rev-parse HEAD)\" = \"$(cat "$STATE/head")\" ]"
[ -f "$STATE/paid" ] && echo "warn 유료 호출 허용 상태(LIA_VERIFY_PAID=1)" || echo "ok   유료 호출 막힘(api-key=verify-disabled)"
exit $fail
