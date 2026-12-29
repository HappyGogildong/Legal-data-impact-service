# ops/deploy — 운영 배포 파일 (서버 한 대, D94)

설계와 구축 런북은 `docs/backend/cloud-infra.md` §5, 접속·배포·배치·DB 점검 명령 모음은 `docs/backend/ops-manual.md`.

| 파일 | 역할 |
|---|---|
| `lia` | 배포 래퍼 — `/etc/lia/secrets.env` 의 비밀값을 환경변수로 넘겨 compose 실행(`up <SHA>` · `ingest <인자>` · `eval` · `backup` · `restore <덤프>` · `ps` · `logs <서비스>`) |
| `docker-compose.prod.yml` | 운영 구성 — db · caddy · core · ingest(batch 프로파일) · eval(eval 프로파일, 수동 전용) · prometheus · pushgateway · tempo · grafana |
| `prod.env` | 비밀 아닌 설정(주소·DB 호스트·배치 스위치) |
| `Caddyfile` | TLS + actuator 차단(health 만 허용) |
| `prometheus.prod.yml` · `tempo.prod.yaml` | 운영 관측 설정(보존 15일 · 72시간) |
| `secrets.sh` | 비밀값 파일을 `이름=값` 줄로 읽는 함수 |
| `backup.sh` · `restore.sh` | DB 백업(서버 7일 + S3)·빈 DB 복원. `lia backup`·`lia restore` 로 실행 |
| `bootstrap.sh "<배포 공개 키>"` | 서버 최초 준비(docker·compose·스왑·시간대·clone·배포 계정) |
| `crontab` · `logrotate.conf` | 정기 배치(매일 03:30 백업, 04:00 `run`, 일요일 05:00 `run --full`)와 로그 정리 |
| `cd-deploy.sh <tag> [auto\|manual]` | 자동 배포 서버 단계(D86) — 배치 대기(최대 60분) → 잠금 → `auto` 면 이미 배포된 것보다 옛 SHA 는 `SKIPPED` → `lia up <tag>` → crontab 차이 경고 → `DEPLOYED` 줄(`manual` 은 롤백 허용, 기본값). `cd/ssh-deploy.sh` 가 `git pull` 뒤 실행 |
| `cd/` | 자동 배포 정의 — SSH 진입점 `ssh-deploy.sh`, 서버 호스트 키 `known_hosts`, 태그 결정 `resolve-tag.sh`, 시험 `*.test.sh` |

`.image-tag` 는 래퍼가 쓰는 현재 이미지 태그다(비밀 아님, 커밋하지 않는다).
