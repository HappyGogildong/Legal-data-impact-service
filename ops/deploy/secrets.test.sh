#!/usr/bin/env bash
# secrets.sh 시험 — bash ops/deploy/secrets.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/secrets.sh"

fails=0
check() { local name="$1"; shift; if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fails=$((fails + 1)); fi; }
not() { ! "$@"; }

LIA_SECRETS_FILE="$(mktemp)"
trap 'rm -f "$LIA_SECRETS_FILE"' EXIT

printf '%s\n' '# 주석' '' 'TEST_PLAIN=abc' 'TEST_SHELL=a$HOME`id`"b'"'"' c\d#e' 'TEST_EQUALS=x=y==' $'TEST_CRLF=win\r' > "$LIA_SECRETS_FILE"
printf 'TEST_LAST=no-newline' >> "$LIA_SECRETS_FILE"
load_secrets
check "평범한 값" test "$TEST_PLAIN" = abc
check "셸 특수문자를 그대로" test "$TEST_SHELL" = 'a$HOME`id`"b'"'"' c\d#e'
check "값 안의 =" test "$TEST_EQUALS" = 'x=y=='
check "CRLF 줄끝 제거" test "$TEST_CRLF" = win
check "마지막 줄에 줄바꿈이 없어도 읽는다" test "$TEST_LAST" = no-newline
check "export 된다" test "$(bash -c 'echo "$TEST_PLAIN"')" = abc

echo 'secret-without-name' > "$LIA_SECRETS_FILE"
check "형식 오류는 실패" not load_secrets 2>/dev/null
check "오류에 줄 내용을 찍지 않는다" not grep -q secret-without-name <<<"$(load_secrets 2>&1)"
missing() { LIA_SECRETS_FILE=/nonexistent/secrets.env load_secrets 2>/dev/null; }
check "파일이 없으면 실패" not missing

echo
if (( fails > 0 )); then echo "실패 $fails"; exit 1; fi
echo "모두 통과"
