#!/usr/bin/env bash
# AWS 부하 테스트 환경(#113) — 운영과 같은 사양의 SUT(EC2 + RDS)와 부하 발생기(k6·mock-llm·mock-oauth) 인스턴스.
# 운영 자원(lia·lia-db·lia-ec2·lia-rds)은 건드리지 않는다. 모든 자원 이름은 lia-loadtest 로 시작한다. 사용법: docs/loadtest/README.md
#   ops/loadtest/aws/stack.sh up [이미지 태그]   # 만들기 + 데이터 적재 + 기동 (과금 시작)
#   ops/loadtest/aws/stack.sh status
#   ops/loadtest/aws/stack.sh run <시나리오>       # 부하 발생기에서 k6 실행
#   ops/loadtest/aws/stack.sh grafana            # 부하 발생기 Grafana 를 localhost:13000 으로(SSM 포트 포워딩)
#   ops/loadtest/aws/stack.sh loadgen-sync       # 부하 발생기만 HEAD 로 다시 맞춘다
#   ops/loadtest/aws/stack.sh reports            # 보고서 내려받기
#   ops/loadtest/aws/stack.sh down               # 전부 삭제 (과금 끝)
set -euo pipefail
shopt -s inherit_errexit
export AWS_CLI_FILE_ENCODING=UTF-8 PYTHONUTF8=1 AWS_PAGER="" AWS_DEFAULT_REGION=ap-northeast-2 MSYS_NO_PATHCONV=1

NAME=lia-loadtest
SUT_AZ=ap-northeast-2b      # 운영 EC2 와 같은 AZ
DB_AZ=ap-northeast-2c       # 운영 RDS 와 같은 AZ — EC2↔RDS 가 AZ 를 건너는 것까지 운영과 같게
SUT_TYPE=t4g.medium
LOADGEN_TYPE=c7g.xlarge
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="$NAME-$ACCOUNT"
PARAM_PATH=/lia/loadtest
ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/ops/loadtest/aws"
WORK=$(mktemp -d)
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else echo "$1"; fi; }   # aws.exe 에 넘기는 파일 경로(Git Bash)

vpc() { aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text; }
subnet() { aws ec2 describe-subnets --filters Name=vpc-id,Values="$(vpc)" Name=availability-zone,Values="$1" --query 'Subnets[0].SubnetId' --output text; }
sg_id() { aws ec2 describe-security-groups --filters Name=group-name,Values="$1" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null; }
instance_id() {
  aws ec2 describe-instances --filters Name=tag:Name,Values="$1" Name=instance-state-name,Values=pending,running \
    --query 'Reservations[0].Instances[0].InstanceId' --output text
}
private_ip() { aws ec2 describe-instances --instance-ids "$1" --query 'Reservations[0].Instances[0].PrivateIpAddress' --output text; }
db_host() { aws rds describe-db-instances --db-instance-identifier "$NAME-db" --query 'DBInstances[0].Endpoint.Address' --output text; }

ensure_sg() {
  local id; id=$(sg_id "$1")
  if [[ "$id" == None || -z "$id" ]]; then
    id=$(aws ec2 create-security-group --group-name "$1" --description "$2" --vpc-id "$(vpc)" \
      --tag-specifications "ResourceType=security-group,Tags=[{Key=Project,Value=$NAME}]" --query GroupId --output text)
  fi
  echo "$id"
}
allow() {   # allow <대상 sg> <포트> <출처 sg>
  aws ec2 authorize-security-group-ingress --group-id "$1" --protocol tcp --port "$2" --source-group "$3" >/dev/null 2>&1 || true
}

ensure_role() {
  if ! aws iam get-role --role-name "$NAME-ec2-role" >/dev/null 2>&1; then
    aws iam create-role --role-name "$NAME-ec2-role" --tags "Key=Project,Value=$NAME" \
      --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
    aws iam attach-role-policy --role-name "$NAME-ec2-role" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
    aws iam create-instance-profile --instance-profile-name "$NAME-ec2-role" >/dev/null
    aws iam add-role-to-instance-profile --instance-profile-name "$NAME-ec2-role" --role-name "$NAME-ec2-role"
  fi
  aws iam put-role-policy --role-name "$NAME-ec2-role" --policy-name "$NAME-access" --policy-document "{
    \"Version\":\"2012-10-17\",\"Statement\":[
      {\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/*\"},
      {\"Effect\":\"Allow\",\"Action\":\"s3:ListBucket\",\"Resource\":\"arn:aws:s3:::$BUCKET\"},
      {\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameter\",\"Resource\":\"arn:aws:ssm:$AWS_DEFAULT_REGION:$ACCOUNT:parameter$PARAM_PATH/*\"},
      {\"Effect\":\"Allow\",\"Action\":[\"cloudwatch:GetMetricData\",\"cloudwatch:ListMetrics\",\"cloudwatch:DescribeAlarmsForMetric\",\"ec2:DescribeInstances\",\"ec2:DescribeRegions\",\"tag:GetResources\"],\"Resource\":\"*\"}]}"
}

launch() {   # launch <이름> <유형> <sg> <user-data 파일>
  local id; id=$(instance_id "$1")
  if [[ "$id" == None || -z "$id" ]]; then
    local credit=(); if [[ "$2" == t* ]]; then credit=(--credit-specification CpuCredits=unlimited); fi   # 운영 EC2 와 같은 모드
    local ami; ami=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
    id=$(aws ec2 run-instances --image-id "$ami" --instance-type "$2" --subnet-id "$(subnet "$SUT_AZ")" \
      --security-group-ids "$3" --iam-instance-profile "Name=$NAME-ec2-role" \
      "${credit[@]}" \
      --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=30,VolumeType=gp3,DeleteOnTermination=true}' \
      --monitoring Enabled=true --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2 --user-data "file://$(native "$4")" \
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$1},{Key=Project,Value=$NAME}]" \
      --query 'Instances[0].InstanceId' --output text)
  fi
  echo "$id"
}

ssm_run() {   # ssm_run <instance> <명령> — 끝날 때까지 기다리고 출력을 보여 준다. 실패하면 종료
  local cmd_id status
  cmd_id=$(aws ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --timeout-seconds 3600 \
    --parameters "$(jq -n --arg c "$2" '{commands:[$c], executionTimeout:["3600"]}')" --query Command.CommandId --output text)
  while :; do
    status=$(aws ssm get-command-invocation --command-id "$cmd_id" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)
    [[ "$status" =~ ^(Pending|InProgress|Delayed)$ ]] || break
    sleep 10
  done
  aws ssm get-command-invocation --command-id "$cmd_id" --instance-id "$1" --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -40
  [[ "$status" == Success ]] || { echo "SSM 명령 실패: $status" >&2; exit 1; }
}

wait_ssm() {
  until [[ "$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$1" --query 'InstanceInformationList[0].PingStatus' --output text)" == Online ]]; do sleep 10; done
}

up() {
  local tag=${1:-main}
  aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 || aws s3api create-bucket --bucket "$BUCKET" \
    --create-bucket-configuration "LocationConstraint=$AWS_DEFAULT_REGION" >/dev/null

  if ! aws ssm get-parameter --name "$PARAM_PATH/DB_MASTER_PASSWORD" >/dev/null 2>&1; then
    aws ssm put-parameter --name "$PARAM_PATH/DB_MASTER_PASSWORD" --type SecureString --value "$(openssl rand -hex 24)" >/dev/null
  fi

  local sut_sg loadgen_sg db_sg
  sut_sg=$(ensure_sg "$NAME-sut" "LIA load test SUT")
  loadgen_sg=$(ensure_sg "$NAME-loadgen" "LIA load test generator")
  db_sg=$(ensure_sg "$NAME-rds" "LIA load test RDS")
  allow "$sut_sg" 80 "$loadgen_sg"
  allow "$sut_sg" 8080 "$loadgen_sg"      # 부하 발생기의 Prometheus 가 core 지표를 직접 수집
  allow "$sut_sg" 9100 "$loadgen_sg"      # node-exporter
  allow "$loadgen_sg" 18090 "$sut_sg"
  allow "$loadgen_sg" 18091 "$sut_sg"
  allow "$db_sg" 5432 "$sut_sg"

  if ! aws rds describe-db-instances --db-instance-identifier "$NAME-db" >/dev/null 2>&1; then
    aws rds create-db-instance --db-instance-identifier "$NAME-db" --engine postgres --engine-version 16.15 \
      --db-instance-class db.t4g.micro --storage-type gp3 --allocated-storage 20 --availability-zone "$DB_AZ" \
      --db-name lia --master-username postgres \
      --master-user-password "$(aws ssm get-parameter --name "$PARAM_PATH/DB_MASTER_PASSWORD" --with-decryption --query Parameter.Value --output text)" \
      --vpc-security-group-ids "$db_sg" --no-publicly-accessible --backup-retention-period 0 \
      --enable-performance-insights --tags "Key=Project,Value=$NAME" >/dev/null
  fi

  ensure_role
  sleep 10   # 새 인스턴스 프로필이 EC2 에 보이기까지
  local sut loadgen
  sut=$(launch "$NAME-sut" "$SUT_TYPE" "$sut_sg" "$HERE/user-data-sut.sh")
  loadgen=$(launch "$NAME-loadgen" "$LOADGEN_TYPE" "$loadgen_sg" "$HERE/user-data-loadgen.sh")

  # 이미 떠 있던 인스턴스에도 — 1분 상세 모니터링(CloudWatch), 컨테이너(Grafana)가 인스턴스 역할을 쓰도록 IMDS 홉 2
  aws ec2 monitor-instances --instance-ids "$sut" "$loadgen" >/dev/null
  aws ec2 modify-instance-metadata-options --instance-id "$loadgen" --http-tokens required --http-put-response-hop-limit 2 >/dev/null

  echo "번들·DB 덤프 업로드"
  upload_bundle
  if ! aws s3api head-object --bucket "$BUCKET" --key lia.dump >/dev/null 2>&1; then
    docker exec lia-loadtest-db-1 pg_dump -U lia -d lia -Fc > "$WORK/lia.dump"
    aws s3 cp "$(native "$WORK/lia.dump")" "s3://$BUCKET/lia.dump" --only-show-errors
  fi

  echo "RDS 대기"
  aws rds wait db-instance-available --db-instance-identifier "$NAME-db"
  wait_ssm "$sut"; wait_ssm "$loadgen"
  local sut_ip loadgen_ip
  sut_ip=$(private_ip "$sut"); loadgen_ip=$(private_ip "$loadgen")

  echo "부하 발생기 준비"
  setup_loadgen "$loadgen" "$sut_ip" "$sut"
  echo "SUT 준비"
  ssm_run "$sut" "cloud-init status --wait >/dev/null; bash -c \"\$(aws s3 cp s3://$BUCKET/bundle.tar.gz - | tar -xzO ops/loadtest/aws/sut-setup.sh)\" _ $BUCKET $(db_host) $loadgen_ip $sut_ip $tag"
  status
}

upload_bundle() {   # 커밋된 HEAD 만 담긴다
  git -C "$ROOT" -c core.autocrlf=false archive --format=tar.gz -o "$(native "$WORK/lia-bundle.tar.gz")" HEAD
  aws s3 cp "$(native "$WORK/lia-bundle.tar.gz")" "s3://$BUCKET/bundle.tar.gz" --only-show-errors
  aws s3 cp "$(native "$ROOT/ops/loadtest/mock-llm/vectors.txt")" "s3://$BUCKET/vectors.txt" --only-show-errors
}

setup_loadgen() {   # setup_loadgen <instance> <SUT IP> <SUT instance>
  ssm_run "$1" "cloud-init status --wait >/dev/null; bash -c \"\$(aws s3 cp s3://$BUCKET/bundle.tar.gz - | tar -xzO ops/loadtest/aws/loadgen-setup.sh)\" _ $BUCKET $2 $3"
}

loadgen-sync() {   # 부하 발생기만 HEAD 로 다시 맞춘다(대시보드·mock 변경). SUT·DB 는 그대로
  upload_bundle
  local sut; sut=$(instance_id "$NAME-sut")
  setup_loadgen "$(instance_id "$NAME-loadgen")" "$(private_ip "$sut")" "$sut"
}

grafana() {   # 부하 발생기 Grafana 를 localhost:13000 으로 연다. 끝낼 때 Ctrl+C
  echo "http://localhost:13000 — 대시보드 'LIA · 부하 테스트'"
  aws ssm start-session --target "$(instance_id "$NAME-loadgen")" --document-name AWS-StartPortForwardingSession     --parameters '{"portNumber":["3000"],"localPortNumber":["13000"]}'
}

status() {
  local sut loadgen
  sut=$(instance_id "$NAME-sut"); loadgen=$(instance_id "$NAME-loadgen")
  echo "SUT      $sut $( [[ $sut != None ]] && private_ip "$sut")"
  echo "loadgen  $loadgen $( [[ $loadgen != None ]] && private_ip "$loadgen")"
  echo "RDS      $(aws rds describe-db-instances --db-instance-identifier "$NAME-db" --query 'DBInstances[0].DBInstanceStatus' --output text 2>/dev/null || echo none)"
  echo "접속     aws ssm start-session --target $loadgen"
}

run() {   # run <시나리오> [k6 인자...] — 부하 발생기에서 run.mjs 실행, 보고서는 버킷 reports/ 로
  local loadgen sut_ip commit
  loadgen=$(instance_id "$NAME-loadgen"); sut_ip=$(private_ip "$(instance_id "$NAME-sut")")
  commit=$(git -C "$ROOT" rev-parse --short HEAD)
  ssm_run "$loadgen" "mkdir -p /opt/reports && cd /opt/lia && CORE_URL=http://$sut_ip MOCK_URL=http://localhost:18090 \
K6_PROMETHEUS_RW_SERVER_URL=http://localhost:19090/api/v1/write COMMIT=$commit CORE_CONTAINER_ID=aws:$NAME-sut DB_CONTAINER_ID=aws:$NAME-db \
REPORT_DIR=/opt/reports node ops/loadtest/k6/run.mjs $* > /opt/reports/last.log 2>&1; s=\$?; tail -45 /opt/reports/last.log; \
aws s3 sync /opt/reports s3://$BUCKET/reports/ --exclude last.log --only-show-errors || { echo '보고서 업로드 실패' >&2; s=1; }; exit \$s"
}

reports() {   # 부하 발생기가 올린 보고서를 레포로 — down 전에
  aws s3 sync "s3://$BUCKET/reports/" "$(native "$ROOT/docs/loadtest/reports")" --only-show-errors
  ls "$ROOT/docs/loadtest/reports"
}

down() {
  local ids
  ids=$(aws ec2 describe-instances --filters Name=tag:Project,Values="$NAME" Name=instance-state-name,Values=pending,running,stopping,stopped \
    --query 'Reservations[].Instances[].InstanceId' --output text)
  [[ -n "$ids" ]] && aws ec2 terminate-instances --instance-ids $ids >/dev/null
  if aws rds describe-db-instances --db-instance-identifier "$NAME-db" >/dev/null 2>&1; then
    aws rds delete-db-instance --db-instance-identifier "$NAME-db" --skip-final-snapshot --delete-automated-backups >/dev/null || true
  fi
  [[ -n "$ids" ]] && aws ec2 wait instance-terminated --instance-ids $ids
  aws rds wait db-instance-deleted --db-instance-identifier "$NAME-db" 2>/dev/null || true
  for group in "$NAME-rds" "$NAME-sut" "$NAME-loadgen"; do      # 서로 참조하는 규칙부터 지워야 그룹이 지워진다
    local id; id=$(sg_id "$group")
    [[ "$id" == None || -z "$id" ]] && continue
    local rules; rules=$(aws ec2 describe-security-group-rules --filters Name=group-id,Values="$id" --query 'SecurityGroupRules[?!IsEgress].SecurityGroupRuleId' --output text)
    [[ -n "$rules" ]] && aws ec2 revoke-security-group-ingress --group-id "$id" --security-group-rule-ids $rules >/dev/null
  done
  for group in "$NAME-rds" "$NAME-sut" "$NAME-loadgen"; do
    local id; id=$(sg_id "$group"); [[ "$id" == None || -z "$id" ]] || aws ec2 delete-security-group --group-id "$id"
  done
  if aws iam get-role --role-name "$NAME-ec2-role" >/dev/null 2>&1; then
    aws iam remove-role-from-instance-profile --instance-profile-name "$NAME-ec2-role" --role-name "$NAME-ec2-role" || true
    aws iam delete-instance-profile --instance-profile-name "$NAME-ec2-role" || true
    aws iam delete-role-policy --role-name "$NAME-ec2-role" --policy-name "$NAME-access" || true
    aws iam detach-role-policy --role-name "$NAME-ec2-role" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore || true
    aws iam delete-role --role-name "$NAME-ec2-role"
  fi
  aws s3 rb "s3://$BUCKET" --force >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "$PARAM_PATH/DB_MASTER_PASSWORD" 2>/dev/null || true
  echo "삭제 끝"
}

"${1:?up|status|run|grafana|loadgen-sync|reports|down}" "${@:2}"
