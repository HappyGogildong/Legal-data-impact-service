#!/bin/bash
# SUT 부팅 준비 — 운영 bootstrap.sh 와 같은 docker·compose·스왑·시간대
set -euxo pipefail
dnf install -y docker
timedatectl set-timezone Asia/Seoul
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL https://github.com/docker/compose/releases/download/v2.39.4/docker-compose-linux-aarch64 -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
