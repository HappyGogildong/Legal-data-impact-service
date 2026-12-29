#!/usr/bin/env bash
# 운영 서버 최초 준비(D94, cloud-infra §3) — Ubuntu 24.04. 서버에서 sudo 로 실행하며 다시 실행해도 된다.
#   sudo bash bootstrap.sh "<자동 배포용 SSH 공개 키 한 줄>"
set -euo pipefail

DEPLOY_PUBLIC_KEY="${1:?사용법: bootstrap.sh \"<자동 배포용 SSH 공개 키 한 줄>\"}"
[[ "$DEPLOY_PUBLIC_KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9@._-]+)?$ ]] \
  || { echo "ssh-ed25519 공개 키 한 줄이 아니다" >&2; exit 64; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q docker.io docker-compose-v2 git cron logrotate unattended-upgrades

# 이미 떠 있던 cron 은 바뀐 시간대를 따르지 않는다(ops-manual §4) — 바꾼 뒤 재시작한다
timedatectl set-timezone Asia/Seoul
systemctl enable --now docker cron
systemctl restart cron

if ! swapon --show | grep -q /swapfile; then    # 메모리 안전판 2GB
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi

[[ -d /opt/lia ]] || git clone https://github.com/HappyGogildong/Legal-data-impact-service.git /opt/lia
mkdir -p /var/log/lia
install -m 644 /opt/lia/ops/deploy/logrotate.conf /etc/logrotate.d/lia
install -d -m 700 /etc/lia

# 자동 배포 계정 — 이 키로는 ssh-deploy.sh 만 실행된다(셸·포트 포워딩 없음)
id deploy > /dev/null 2>&1 || useradd --create-home --shell /bin/bash deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
printf 'restrict,command="sudo /opt/lia/ops/deploy/cd/ssh-deploy.sh \\"$SSH_ORIGINAL_COMMAND\\"" %s\n' "$DEPLOY_PUBLIC_KEY" \
  > /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys
echo 'deploy ALL=(root) NOPASSWD: /opt/lia/ops/deploy/cd/ssh-deploy.sh' > /etc/sudoers.d/lia-deploy
chmod 440 /etc/sudoers.d/lia-deploy
visudo -cq

# 22번이 인터넷에 열려 있다 — 키 로그인만 허용되는지 확인한다
if sshd -T | grep -qx 'passwordauthentication yes'; then
  echo "SSH 비밀번호 로그인이 켜져 있다 — /etc/ssh/sshd_config.d 에서 끄고 다시 실행" >&2
  exit 1
fi

echo "준비 끝 — 다음: /etc/lia/secrets.env 를 넣고 'lia restore <덤프>' → 'lia up <커밋 SHA>' → 'crontab ops/deploy/crontab'"
