#!/usr/bin/env bash
# DB 백업(D94) — 'lia backup' 이 비밀값을 넘겨 실행한다. pg_dump → 서버에 7일치 → S3 사본 → 지표 푸시.
# 지표는 끝까지 성공했을 때만 보낸다 — 어느 단계가 실패해도 경보 'DB 백업 끊김' 이 울린다.
set -euo pipefail

BACKUP_DIR="${LIA_BACKUP_DIR:-/var/backups/lia}"
DB_CONTAINER="${LIA_DB_CONTAINER:-lia-db-1}"
PUSHGATEWAY_CONTAINER="${LIA_PUSHGATEWAY_CONTAINER:-lia-pushgateway-1}"
AWS_CLI_IMAGE="amazon/aws-cli:2.32.6"
: "${LIA_BACKUP_BUCKET:?}" "${LIA_BACKUP_AWS_ACCESS_KEY_ID:?}" "${LIA_BACKUP_AWS_SECRET_ACCESS_KEY:?}"

umask 077
mkdir -p "$BACKUP_DIR"
name="lia-$(date +%F).dump"
partial="$BACKUP_DIR/$name.partial"
trap 'rm -f "$partial"' EXIT

docker exec "$DB_CONTAINER" pg_dump -U postgres -d lia -Fc --no-owner --no-acl > "$partial"
docker exec -i "$DB_CONTAINER" pg_restore -l < "$partial" > /dev/null   # 잘린 파일이면 여기서 실패
mv "$partial" "$BACKUP_DIR/$name"

AWS_ACCESS_KEY_ID="$LIA_BACKUP_AWS_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$LIA_BACKUP_AWS_SECRET_ACCESS_KEY" \
  docker run --rm -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_REGION=ap-northeast-2 \
  -v "$BACKUP_DIR:/backup:ro" "$AWS_CLI_IMAGE" \
  s3 cp "/backup/$name" "s3://$LIA_BACKUP_BUCKET/$name" --only-show-errors

find "$BACKUP_DIR" -maxdepth 1 -name 'lia-*.dump' -mtime +6 -delete

size="$(stat -c %s "$BACKUP_DIR/$name")"
docker exec "$PUSHGATEWAY_CONTAINER" wget -q -O /dev/null \
  --post-data="lia_backup_size_bytes $size
" http://localhost:9091/metrics/job/lia-backup
echo "BACKUP $name $size bytes"
