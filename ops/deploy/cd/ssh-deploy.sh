#!/usr/bin/env bash
# 자동 배포의 서버 진입점(D94) — 배포 전용 SSH 키는 authorized_keys 의 command 로 이 스크립트만 실행할 수 있다.
#   ssh-deploy.sh "<태그> <모드>"    (러너가 보낸 명령 전체가 인자 하나로 온다)
# git pull 이 이 파일을 바꿔도 안전하도록 전부 함수에 담아 끝에서 부른다.
set -euo pipefail

valid_request() { [[ "$1" =~ ^([0-9a-f]{40}|current)\ (auto|manual)$ ]]; }

main() {
  local request="${1:-}"
  valid_request "$request" || { echo "요청 형식 오류 — '<커밋 SHA 40자|current> <auto|manual>'" >&2; exit 64; }
  export HOME=/root
  cd /opt/lia
  flock -w 600 /var/lock/lia-deploy.lock git pull --ff-only -q
  exec bash /opt/lia/ops/deploy/cd-deploy.sh "${request% *}" "${request#* }"
}

[[ "${SSH_DEPLOY_SOURCE_ONLY:-}" == 1 ]] || main "$@"
