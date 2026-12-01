#!/usr/bin/env bash
# launch.sh 가 띄운 것만 내린다(프로세스 이름으로 죽이지 않는다). 증거 .verify/evidence/ 는 남긴다.
set -uo pipefail

ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
STATE="$ROOT/.verify/run"
[ -d "$STATE" ] || { echo "내릴 인스턴스 없음"; exit 0; }

for name in web core; do
  if [ -f "$STATE/$name.winpid" ]; then
    taskkill //PID "$(cat "$STATE/$name.winpid")" //T //F > /dev/null 2>&1 && echo "stopped $name"
  fi
done
if [ -f "$STATE/db.started" ]; then
  docker compose -f "$ROOT/docker-compose.yml" stop db > /dev/null && echo "stopped db"
fi
rm -rf "$STATE"
echo "evidence kept: $ROOT/.verify/evidence/"
