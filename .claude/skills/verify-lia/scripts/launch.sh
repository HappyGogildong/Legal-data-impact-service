#!/usr/bin/env bash
# LIA 검증용 인스턴스(core + web)를 사용자 개발 서버와 다른 포트로 띄운다. 상태는 .verify/run/ 에 남는다.
set -euo pipefail

ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
STATE="$ROOT/.verify/run"
CORE_PORT=${CORE_PORT:-18080}
WEB_PORT=${WEB_PORT:-3300}

if [ -f "$STATE/core.winpid" ]; then
  echo "이미 떠 있다($STATE) — doctor.sh 로 확인하거나 cleanup.sh 후 다시 띄운다" >&2; exit 1
fi
for port in "$CORE_PORT" "$WEB_PORT"; do
  if netstat -ano | grep -qE "[:.]$port +.*LISTENING"; then
    echo "포트 $port 를 다른 프로세스가 쓰고 있다 — CORE_PORT/WEB_PORT 로 바꾼다" >&2; exit 1
  fi
done
if [ -f "$ROOT/web/.next/dev/lock" ] && netstat -ano | grep -qE "[:.]3000 +.*LISTENING"; then
  echo "web/ 에서 사용자 next dev 가 도는 중 — 같은 .next 를 두 dev 서버가 쓰면 충돌한다. 사용자에게 묻는다" >&2; exit 1
fi
mkdir -p "$STATE"
# 백그라운드로 띄운 래퍼(nohup·pnpm)의 PID 는 실제 서버와 다르다 — 포트를 연 프로세스를 기록해 cleanup 이 그 트리를 내린다
listener_pid() { netstat -ano | grep -E "[:.]$1 +.*LISTENING" | awk '{print $NF}' | head -1; }
git -C "$ROOT" rev-parse HEAD > "$STATE/head"
echo "$CORE_PORT" > "$STATE/core.port"
echo "$WEB_PORT" > "$STATE/web.port"

if ! docker compose -f "$ROOT/docker-compose.yml" ps --status running --services | grep -qx db; then
  docker compose -f "$ROOT/docker-compose.yml" up -d --wait db
  touch "$STATE/db.started"
fi

if [ -z "${JAVA_HOME:-}" ] || ! "$JAVA_HOME/bin/java" -version 2>&1 | grep -qE 'version "(2[1-9]|[3-9][0-9])'; then
  JAVA_HOME=$(ls -d "$USERPROFILE"/.jdks/corretto-21* 2>/dev/null | tail -1)
  [ -n "$JAVA_HOME" ] || { echo "JDK 21 이 필요하다 — JAVA_HOME 을 21 로" >&2; exit 1; }
fi
export JAVA_HOME
(cd "$ROOT/core" && ./gradlew -q bootJar)
JAR=$(ls "$ROOT"/core/build/libs/lia-core-*.jar | grep -v -- -plain.jar | head -1)

PAID_ARGS=(--spring.ai.anthropic.api-key=verify-disabled --spring.ai.openai.api-key=verify-disabled)
if [ "${LIA_VERIFY_PAID:-0}" = 1 ]; then PAID_ARGS=(); touch "$STATE/paid"; echo "유료 호출 허용(LIA_VERIFY_PAID=1)"; fi

cd "$ROOT/core"
nohup "$JAVA_HOME/bin/java" -jar "$JAR" --server.port="$CORE_PORT" "${PAID_ARGS[@]}" > "$STATE/core.log" 2>&1 &

for _ in $(seq 1 90); do
  curl -sf "http://localhost:$CORE_PORT/api/v1/data-status" > /dev/null && break
  sleep 2
done
listener_pid "$CORE_PORT" > "$STATE/core.winpid"
curl -sf "http://localhost:$CORE_PORT/api/v1/data-status" > /dev/null || { echo "core 가 뜨지 않았다 — $STATE/core.log" >&2; exit 1; }

cd "$ROOT/web"
LIA_API_ORIGIN="http://localhost:$CORE_PORT" nohup pnpm exec next dev -p "$WEB_PORT" > "$STATE/web.log" 2>&1 &

for _ in $(seq 1 90); do
  curl -sf "http://localhost:$WEB_PORT/laws" > /dev/null && break
  sleep 2
done
listener_pid "$WEB_PORT" > "$STATE/web.winpid"
curl -sf "http://localhost:$WEB_PORT/laws" > /dev/null || { echo "web 이 뜨지 않았다 — $STATE/web.log" >&2; exit 1; }

echo "READY core=http://localhost:$CORE_PORT web=http://localhost:$WEB_PORT"
