#!/bin/bash
# 부하 발생기 부팅 준비 — docker·compose(mock-llm·mock-oauth·Prometheus), node(run.mjs), k6
set -euxo pipefail
dnf install -y docker
timedatectl set-timezone Asia/Seoul
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL https://github.com/docker/compose/releases/download/v2.39.4/docker-compose-linux-aarch64 -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
curl -fsSL https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-arm64.tar.xz | tar -xJ -C /usr/local --strip-components=1
curl -fsSL https://github.com/grafana/k6/releases/download/v2.1.0/k6-v2.1.0-linux-arm64.tar.gz | tar -xz -C /usr/local/bin --strip-components=1
echo '* - nofile 1048576' > /etc/security/limits.d/k6.conf
sysctl -w net.ipv4.ip_local_port_range="1024 65535" net.ipv4.tcp_tw_reuse=1
