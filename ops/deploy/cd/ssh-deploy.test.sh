#!/usr/bin/env bash
# ssh-deploy.sh 요청 형식 시험 — bash ops/deploy/cd/ssh-deploy.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSH_DEPLOY_SOURCE_ONLY=1 source "$HERE/ssh-deploy.sh"
set +e

fails=0
check() { local name="$1"; shift; if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fails=$((fails + 1)); fi; }
not() { ! "$@"; }
SHA=0123456789abcdef0123456789abcdef01234567

check "SHA auto" valid_request "$SHA auto"
check "current manual" valid_request "current manual"
check "모드 없음 거부" not valid_request "$SHA"
check "모르는 모드 거부" not valid_request "$SHA force"
check "짧은 SHA 거부" not valid_request "0123456 auto"
check "명령 끼워 넣기 거부" not valid_request "current auto; id"
check "줄바꿈 거부" not valid_request $'current auto\nid'
check "빈 요청(대화형 접속) 거부" not valid_request ""
rejected() { bash "$HERE/ssh-deploy.sh" "$1" 2>/dev/null; [[ $? == 64 ]]; }
check "거부는 종료 코드 64" rejected "current auto && id"

echo
if (( fails > 0 )); then echo "실패 $fails"; exit 1; fi
echo "모두 통과"
