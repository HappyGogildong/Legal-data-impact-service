#!/usr/bin/env bash
# 덤프로 운영 DB 를 채운다(D94) — 'lia restore <덤프>' 가 비밀값을 넘겨 실행한다.
# 역할 · 확장 → 덤프(한 트랜잭션) → grafana_reader 권한. 중간에 실패하면 다시 실행하면 된다.
# 이미 테이블이 있는 DB 에는 실행을 거부한다 — 운영 데이터를 덮지 않게.
set -euo pipefail

DUMP="${1:?사용법: restore.sh <덤프 파일>}"
DB_CONTAINER="${LIA_DB_CONTAINER:-lia-db-1}"
[[ -r "$DUMP" ]] || { echo "덤프를 읽을 수 없다: $DUMP" >&2; exit 1; }
: "${SPRING_DATASOURCE_PASSWORD:?}" "${GRAFANA_DB_PASSWORD:?}"
export SPRING_DATASOURCE_PASSWORD GRAFANA_DB_PASSWORD

# 비밀번호는 명령 인자가 아니라 환경변수로 넘긴다(ps 에 보이지 않게)
run_sql() {
  docker exec -i -e SPRING_DATASOURCE_PASSWORD -e GRAFANA_DB_PASSWORD "$DB_CONTAINER" \
    psql -U postgres -d lia -v ON_ERROR_STOP=1 -q "$@"
}

tables="$(run_sql -tA <<<"SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
[[ "$tables" == 0 ]] || { echo "DB 가 비어 있지 않다(테이블 ${tables}개) — 복원하지 않는다" >&2; exit 1; }

run_sql <<'SQL'
\getenv app_password SPRING_DATASOURCE_PASSWORD
\getenv reader_password GRAFANA_DB_PASSWORD
SELECT format('CREATE ROLE %I LOGIN', name) FROM (VALUES ('lia_app'), ('grafana_reader')) AS wanted(name)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec
ALTER ROLE lia_app PASSWORD :'app_password';
ALTER ROLE grafana_reader PASSWORD :'reader_password';
ALTER DATABASE lia OWNER TO lia_app;
ALTER SCHEMA public OWNER TO lia_app;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS hstore;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
SQL

# 확장은 superuser 만 만들 수 있어 위에서 만들고, 덤프 목록에서는 뺀다(나머지는 lia_app 소유로)
docker exec -i "$DB_CONTAINER" sh -c '
  set -e
  trap "rm -f /tmp/lia-restore.dump /tmp/lia-restore.list" EXIT
  cat > /tmp/lia-restore.dump
  pg_restore -l /tmp/lia-restore.dump | grep -v " EXTENSION " > /tmp/lia-restore.list
  pg_restore -U postgres -d lia --role=lia_app --no-owner --no-acl --single-transaction --exit-on-error \
    -L /tmp/lia-restore.list /tmp/lia-restore.dump' < "$DUMP"

# Grafana 는 배치·호출 기록만 읽는다 — 계정·프로필 테이블은 열지 않는다(D41)
run_sql <<'SQL'
GRANT CONNECT ON DATABASE lia TO grafana_reader;
GRANT USAGE ON SCHEMA public TO grafana_reader;
GRANT SELECT ON ingest_runs, ingest_tasks, ingest_task_attempts, llm_calls, llm_prices, llm_call_costs, query_events TO grafana_reader;
ANALYZE;
SQL
run_sql -tA <<<"SELECT 'RESTORED law_versions=' || (SELECT count(*) FROM law_versions) || ' vector_store=' || (SELECT count(*) FROM vector_store) || ' flyway=' || (SELECT max(version::int) FROM flyway_schema_history WHERE success)"
