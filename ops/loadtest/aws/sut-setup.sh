#!/bin/bash
# SUT 준비(stack.sh up 이 SSM 으로 실행) — 번들 풀기 → RDS 에 덤프 복원·시드 → 운영 compose + 부하 오버레이 기동
#   sut-setup.sh <버킷> <RDS 주소> <부하 발생기 IP> <SUT IP> <이미지 태그>
set -euo pipefail
BUCKET=$1 RDS=$2 LOADGEN_IP=$3 SUT_IP=$4 TAG=$5
rm -rf /opt/lia && mkdir -p /opt/lia && aws s3 cp "s3://$BUCKET/bundle.tar.gz" - | tar -xz -C /opt/lia
cd /opt/lia
PW=$(aws ssm get-parameter --name /lia/loadtest/DB_MASTER_PASSWORD --with-decryption --query Parameter.Value --output text)
psql() { docker run --rm -i -e PGPASSWORD="$PW" -v /tmp:/tmp postgres:16 "$@"; }

if [[ $(psql psql "host=$RDS dbname=lia user=postgres sslmode=require" -tAc "select to_regclass('public.law_versions') is not null") != t ]]; then
  aws s3 cp "s3://$BUCKET/lia.dump" /tmp/lia.dump --only-show-errors
  psql pg_restore -h "$RDS" -U postgres -d lia --no-owner --no-acl /tmp/lia.dump
fi
psql psql "host=$RDS dbname=lia user=postgres sslmode=require" -v ON_ERROR_STOP=1 -q < ops/loadtest/seed/seed.sql
psql psql "host=$RDS dbname=lia user=postgres sslmode=require" -qc "vacuum analyze"

export LIA_IMAGE_TAG=$TAG LIA_DB_HOST=$RDS LIA_DB_SSLMODE=require DB_MASTER_PASSWORD=$PW SPRING_DATASOURCE_PASSWORD=$PW GRAFANA_DB_PASSWORD=$PW \
  LAW_OC=loadtest OPENAI_API_KEY=mock ANTHROPIC_API_KEY=mock \
  LIA_DOMAIN=:80 FRONTEND_URL="http://$SUT_IP" OAUTH2_REDIRECT_BASE_URL="http://$SUT_IP" \
  GF_SECURITY_ADMIN_PASSWORD=$(openssl rand -hex 16) DISCORD_WEBHOOK_URL=http://127.0.0.1:9/disabled \
  LIA_ANALYSIS_ANONYMOUS_DAILY_LIMIT=100000000 LOADGEN_IP
compose() { docker compose --env-file ops/deploy/prod.env -f ops/deploy/docker-compose.prod.yml -f ops/loadtest/aws/sut.override.yml "$@"; }
compose pull -q
compose up -d caddy core prometheus pushgateway tempo grafana node-exporter
for _ in $(seq 60); do curl -fs localhost/actuator/health >/dev/null && break; sleep 5; done
curl -fs localhost/actuator/health && echo && compose ps --format '{{.Service}} {{.Status}}'
