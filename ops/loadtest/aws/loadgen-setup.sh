#!/bin/bash
# 부하 발생기 준비(stack.sh up 이 SSM 으로 실행) — 번들 풀기 → mock-llm·mock-oauth·Prometheus 기동
#   loadgen-setup.sh <버킷> <SUT IP> <SUT 인스턴스 id>
set -euo pipefail
BUCKET=$1 SUT_IP=$2 SUT_ID=$3
mkdir -p /opt/lia && aws s3 cp "s3://$BUCKET/bundle.tar.gz" - | tar -xz -C /opt/lia   # 지우지 않고 덮어쓴다 — 떠 있는 컨테이너가 이 폴더를 마운트하고 있다
cd /opt/lia/ops/loadtest/aws
aws s3 cp "s3://$BUCKET/vectors.txt" ../mock-llm/vectors.txt --only-show-errors   # 생성물이라 레포에 없다(export-vectors.sql)
sed "s/SUT_IP/$SUT_IP/" prometheus.loadgen.yml > /opt/prometheus.yml
mkdir -p /opt/grafana/dashboards
cp ../grafana/datasources.yaml /opt/grafana/
cp ../grafana/dashboards.yaml /opt/grafana/dashboards/
sed "s/SUT_INSTANCE_ID/$SUT_ID/g" ../grafana/lia-loadtest.json > /opt/grafana/dashboards/lia-loadtest.json
docker compose -f loadgen.yml up -d
docker compose -f loadgen.yml kill -s HUP prometheus   # 수집 대상이 바뀌어도 재시작 없이(데이터 유지)
for port in 18090 18091 19090 3000 9100; do
  for _ in $(seq 30); do curl -s -o /dev/null "localhost:$port" && break; sleep 2; done
done
docker compose -f loadgen.yml ps --format '{{.Service}} {{.Status}}'
k6 version; node --version
