---
title: 클라우드 인프라 — Oracle Cloud 서버 한 대 (저비용 운영)
status: Draft
version: 0.6
date: 2026-12-28
tags: [backend, infra, oracle-cloud, deployment, ops, observability]
related: ["backend/deployment.md", "backend/observability.md", "components/auth/Auth.md", "frontend/frontend-stack.md", "components/batch/IngestJob.md", "adr/decision-log.md", "adr/ADR-001-knowledge-store-sizing.md"]
---

# 클라우드 인프라 (Oracle Cloud · 저비용 운영)

> 로컬 compose 자립 스택(D59)을 서버 한 대에 상시 운영 형태로 올린다. 목표는 **저비용·최소 구성** — Terraform·로드밸런서·오케스트레이터 같은 실무 스택은 들이지 않는다. 근거: [[decision-log]] D94(AWS EC2 + RDS 구성 D63 을 대체). 관련: [[deployment]] · [[observability]] · [[IngestJob]]. 운영 중 쓰는 명령 모음은 [[ops-manual]].

## 1. 전체 구성

```
인터넷 ──443/80──▶ VM.Standard.A1.Flex (arm64, 1 OCPU·6GB, 고정 IP)   ── 도쿄 리전 ap-tokyo-1
                    └ docker compose (prod)
                       caddy   ── TLS(Let's Encrypt) → core:8080
                       core    ── API (GHCR 이미지)
                       ingest  ── 배치(같은 이미지, batch 프로파일 · cron이 띄움)
                       db      ── PostgreSQL 16 + pgvector (127.0.0.1에만 바인딩)
                       prometheus · pushgateway · tempo · grafana(127.0.0.1에만 바인딩)
                         │ 매일 03:30 pg_dump
                    AWS S3 (서울) — DB 백업 사본
외부 API: 국가법령정보 · OpenAI 임베딩 · Anthropic
```

| 결정 | 선택 | 이유 |
|---|---|---|
| 컴퓨팅 | **Oracle Cloud Always Free ARM 한 대 + docker compose** | 월 $0 으로 관측 스택까지 함께 올릴 메모리를 얻는다. 로컬 compose 를 그대로 재사용 |
| DB | **같은 서버의 Postgres 컨테이너** | 무료 범위에 매니지드 PostgreSQL 이 없다. 백업·복구는 `lia backup`·`lia restore` 가 맡는다(§3) |
| 관측 | **같은 서버에 Prometheus·Tempo·Grafana** | Grafana 가 실행 기록(`ingest_runs`)을 바로 조회 — 배치 패널·경보의 전제 |
| 리전 | **도쿄(ap-tokyo-1)** | 가입할 때 고른 홈 리전에서만 무료 서버를 만들 수 있고, 서울은 고를 수 없었다. 국가법령정보 API 는 도쿄 IP 를 등록해 조회를 확인했다(2026-12-27) |
| 백업 사본 | **AWS S3** | 서버나 Oracle 계정을 잃어도 남도록 다른 사업자에 둔다 |
| 주소 | **무료 주소**(D78) — 웹 `https://<프로젝트>.vercel.app`, API `https://api.<IP 점→하이픈>.sslip.io` | 도메인 구매·DNS 설정 없이 시작. 도메인을 사면 `prod.env` 값과 OAuth 콘솔 주소만 바꾼다(아래 §1.1) |

- **무료 한도는 2 OCPU·12GB** 다. 구축할 때 2·12 는 자리가 없어 1·6 으로 만들었다. 올릴 때는 재부팅이 필요하고 그때도 자리가 있어야 한다.
- **메모리(6GB)** — 로컬에서 덤프를 복원하고 막 띄운 상태로 잰 컨테이너 합은 약 0.8GB(core 0.37 · db 0.29 · grafana 0.08 · 나머지 0.08, 2026-12-27). core 힙 상한은 `-Xmx512m`, 배치가 돌 때 JVM 하나가 더 뜬다.
- **유휴 회수** — Oracle 은 7일 동안 CPU(95 백분위)·네트워크·메모리가 **모두** 20% 미만인 무료 서버를 회수할 수 있다. 메모리 20%는 1.2GB 다. 회수돼도 S3 사본으로 다른 서버에 다시 세울 수 있다.

### 1.1 주소 (D78)

| 용도 | 첫 배포 | 도메인을 산 뒤 |
|---|---|---|
| 웹(Vercel) | `https://<프로젝트>.vercel.app` | `https://app.<도메인>` |
| API(서버·Caddy) | `https://api.<IP 점→하이픈>.sslip.io` — 예: IP `13.125.1.1` → `api.13-125-1-1.sslip.io` | `https://api.<도메인>` |

- sslip.io 는 이름 안의 IP를 그대로 돌려주는 공개 DNS 서비스다. A 레코드 설정이 필요 없고, Caddy 가 그 이름으로 Let's Encrypt 인증서를 받는다.
- 값이 들어가는 곳: `prod.env` 의 `LIA_DOMAIN`(API 이름) · `FRONTEND_URL` · `OAUTH2_REDIRECT_BASE_URL`(둘 다 웹 주소) · Vercel 환경변수 `LIA_API_ORIGIN`(`https://` + API 이름) · Google OAuth 콘솔의 리다이렉트 URI(`<웹 주소>/login/oauth2/code/google`) · `cd/known_hosts` 의 이름(자동 배포가 `LIA_DOMAIN` 으로 접속한다).
- **위험과 탈출로** — sslip.io 는 제3자 서비스라 장애·인증서 발급 한도에 걸리면 API 주소가 막힌다. 그때는 도메인을 사서 위 표 오른쪽 값으로 바꾼다(코드 변경 없음).

### 비용

| 항목 | 월 |
|---|---|
| A1 서버 · 부트 볼륨 100GB · 고정 IP | $0 (무료 한도: 2 OCPU·12GB, 볼륨 합계 200GB) |
| S3 백업 사본 | 수십 원 수준(덤프 약 90MB × 30일 ≈ 2.7GB) |

- 계정이 종량제(PAYG)라 **한도를 넘으면 바로 과금된다.** 서버 사양·볼륨을 늘리기 전에 한도를 확인하고, 예산 알림을 켜 둔다(알림은 과금을 막지 않는다).

## 2. 네트워크·접근·비밀값

**네트워크**

| 포트 | 공개 | 비고 |
|---|---|---|
| 80 · 443 | 인터넷 | Caddy |
| 22 | 인터넷 | **키 로그인만**(비밀번호 로그인이 켜져 있으면 `bootstrap.sh` 가 실패한다) |
| 5432(DB) · 3001(Grafana) | 비공개 | `127.0.0.1` 에만 바인딩, SSH 터널로 접속 |

방화벽은 둘이다 — VCN 의 Security List(위 80·443·22)와 서버 안의 iptables. 도커가 공개하는 포트는 iptables INPUT 이 아니라 FORWARD 를 지난다.

**서버 접근 — SSH**

| 키 | 계정 | 할 수 있는 것 |
|---|---|---|
| 관리자 키(운영자 PC) | `ubuntu` | 셸·터널·sudo |
| 배포 키(GitHub environment secret) | `deploy` | `cd/ssh-deploy.sh` 실행 하나. 셸·포트 포워딩은 막혀 있다 |

- 서버 호스트 키는 `ops/deploy/cd/known_hosts` 에 고정한다(공개 정보). 서버를 새로 만들면 이 파일도 바꾼다.
- Grafana 는 익명 접근 끔, 로그인 `admin` / `GF_SECURITY_ADMIN_PASSWORD`. 접속 명령은 [[ops-manual]] §1.

**비밀값 — `/etc/lia/secrets.env` (root 소유, 0600)**
- 이름: `LAW_OC` · `OPENAI_API_KEY` · `ANTHROPIC_API_KEY` · `SPRING_DATASOURCE_PASSWORD`(앱 계정) · `DB_MASTER_PASSWORD`(관리자) · `GRAFANA_DB_PASSWORD`(읽기 계정) · `GF_SECURITY_ADMIN_PASSWORD` · `DISCORD_WEBHOOK_URL` · `GOOGLE_CLIENT_ID` · `GOOGLE_CLIENT_SECRET`(카카오·네이버는 키가 생기면 추가, 없으면 그 provider 는 등록되지 않는다 D78) · `LIA_BACKUP_BUCKET` · `LIA_BACKUP_AWS_ACCESS_KEY_ID` · `LIA_BACKUP_AWS_SECRET_ACCESS_KEY`.
- 형식은 한 줄에 `이름=값`. 따옴표로 감싸지 않는다 — 셸로 해석하지 않고 `=` 뒤를 그대로 값으로 쓴다.
- 배포 래퍼 `ops/deploy/lia` 가 실행할 때마다 읽어 환경변수로 넘긴다. cron 도 같은 래퍼를 거친다.
- 비밀이 아닌 설정(도메인·`FRONTEND_URL`·샘플링 비율·JVM 힙 등)은 레포의 `ops/deploy/prod.env`. 로컬 개발은 레포 루트 `.env`(D39).
- 서버를 잃으면 이 파일도 잃는다 — **값의 사본을 비밀번호 관리자에 둔다.** 백업에는 들어가지 않는다.

**DB 계정 — 최소 권한**
- **관리자(`postgres`)** — 초기 설정·백업·복원에만. **`lia_app`** — 앱 계정, 모든 테이블의 소유자(Flyway·PgVectorStore 가 이 계정으로 만든다). **`grafana_reader`** — `ingest_runs`·`ingest_tasks`·`ingest_task_attempts`, 호출 기록 `llm_calls`·`llm_prices`·`llm_call_costs`, 질의 이벤트 `query_events`(D83)의 SELECT만. 계정·프로필 테이블(알림 이메일 포함)은 읽지 못한다 — 관측 경로가 최소수집(D41)의 뒷문이 되지 않게(호출 기록·질의 이벤트에는 사용자 식별값·내용이 없다).
- 역할·확장·권한은 `ops/deploy/restore.sh` 가 만든다. Grafana 에 보여 줄 테이블을 늘리면 이 파일의 GRANT 도 고친다.
- psql 메타 명령(`\c`·`\du`·`\q`)은 **한 줄에 하나씩** 입력한다. SQL 과 섞어 여러 줄을 붙여 넣으면 뒤 줄이 메타 명령의 인자로 읽힌다(예: `\c lia` 뒤 줄이 접속 옵션으로 해석돼 `invalid integer value "IF" for connection option "port"`).

**프록시 뒤 HTTPS 인식** — `server.forward-headers-strategy=native`. 앱이 Caddy의 `X-Forwarded-Proto`를 믿어 `Secure` 쿠키·OAuth 리다이렉트 URI가 https로 만들어진다(Tomcat은 기본적으로 사설망 대역 프록시만 신뢰 — 도커 네트워크 172.x 포함).

## 3. 배포·배치 실행

**이미지 — CI가 GHCR에 push**
- main 병합 시 백엔드 CI(`.github/workflows/ci-core.yml`)가 테스트 후 `docker buildx`로 `linux/arm64`·`linux/amd64` 이미지를 빌드해 `ghcr.io/happygogildong/lia-core`에 push — 태그 `:<커밋 SHA>`·`:main`.
- Dockerfile: 빌드 단계를 `FROM --platform=$BUILDPLATFORM`으로 — Gradle은 네이티브로, 런타임 단계만 대상 아키텍처.
- 이미지에 비밀값이 없으므로 GHCR 패키지를 **공개**로 둬 서버가 인증 없이 pull.
- **배포 태그 = CI 가 이미지를 만든 커밋 SHA.** CI 는 경로 필터(`core/**` 등)라 `ops/`·`docs/` 만 바꾼 머지는 이미지를 만들지 않는다 — 그 SHA 로 `up` 하면 pull 이 실패한다. Actions 의 `ci-core` 실행이나 GHCR 태그 목록에서 마지막 이미지 SHA 를 고른다.

**운영 compose — `ops/deploy/docker-compose.prod.yml`**

| 서비스 | 요점 |
|---|---|
| `db` | `pgvector/pgvector:pg16`, 볼륨 `lia_pgdata`. **이 볼륨이 운영 데이터다** — `docker compose down -v` 금지 |
| `caddy` | 80·443 공개, Let's Encrypt 인증서는 볼륨에 보존. **`/actuator/*`는 외부 차단, `/actuator/health`만 허용** — 앱 보안 설정이 actuator 전체를 열어 두어 막지 않으면 Prometheus 지표가 인터넷에 노출된다 |
| `core` | GHCR 이미지(`${LIA_IMAGE_TAG}`) · `lia_app` · DB 가 healthy 가 된 뒤 기동 · `JAVA_TOOL_OPTIONS=-Xmx512m` · `SERVER_FORWARD_HEADERS_STRATEGY=native` · `restart: unless-stopped` |
| `ingest` | 같은 이미지, `batch` 프로파일, `profiles: [batch]`(로컬과 같음) |
| `prometheus`·`pushgateway`·`tempo`·`grafana` | 로컬 관측 설정 재사용. 일회성 배치 지표는 Pushgateway 를 거친다. Grafana는 `127.0.0.1:3001`만, 익명 접근 끔. postgres-exporter 없음 |

**서버 준비 (최초 1회) — `ops/deploy/bootstrap.sh "<배포 공개 키>"`**
- Ubuntu 24.04 arm64. docker·compose·git·cron 설치, 시간대 `Asia/Seoul`, 스왑 2GB, `/opt/lia` 에 레포 clone, `/etc/lia`, 배포 계정 `deploy`. 다시 실행해도 된다.

**배포 (수동, SSH 접속 후)**
```bash
cd /opt/lia && sudo git pull                 # 운영 compose·Caddyfile·대시보드·crontab 등 설정 갱신
sudo /opt/lia/ops/deploy/lia up <커밋 SHA>    # 비밀값 파일 → 환경변수 → pull → up -d
```
- `lia up` 은 **이미지만** 바꾼다. `ops/` 파일은 `git pull` 로만 갱신되므로 둘 다 한다. `lia ingest`·`lia eval` 은 마지막 `up` 태그(`.image-tag`)를 쓴다.
- 롤백: GitHub Actions `Deploy` 수동 실행에 이전 SHA(서버에서 `manual` — 배치 대기·잠금 포함). 손으로는 `sudo bash /opt/lia/ops/deploy/cd-deploy.sh <이전 SHA> manual`. **Flyway는 앞으로만** — 스키마가 바뀐 배포는 DB를 되돌리지 못하므로 그때는 백업 복원.
- 수동으로 `lia up` 할 때는 배치 시간대(04:00~05:30)를 피한다 — 실행 잠금으로 겹치진 않지만 배치 도중 마이그레이션 변경을 피한다. 자동 배포는 `cd-deploy.sh` 가 배치가 끝나길 기다린다.
- **자동 배포(D86)** — 위 두 줄을 GitHub Actions 가 대신 한다. 사람이 하는 건 롤백·장애 때뿐이다.
  - main 머지 → `ci-core` 가 이미지를 올린 뒤 `Deploy` 워크플로를 그 SHA 로 호출한다. `ops/deploy`·`ops/observability` 만 바뀐 머지는 `Deploy` 가 `current`(지금 이미지)로 ops 를 반영한다.
  - Actions 는 배포 전용 SSH 키로 `deploy@<LIA_DOMAIN>` 에 `<태그> <모드>` 만 보낸다. 서버의 `cd/ssh-deploy.sh` 가 형식을 검사하고 `git pull --ff-only` 후 `ops/deploy/cd-deploy.sh` 를 실행한다 — 배치·평가가 돌면 최대 60분 기다리고 서버 잠금(`/var/lock/lia-deploy.lock`)을 잡은 뒤 `lia up`, crontab 이 레포와 다르면 경고만 한다. 배포끼리의 직렬화는 이 잠금이 맡는다(GitHub concurrency 는 대기 실행을 취소해 쓰지 않음). ci-core 가 부른 SHA 는 그 뒤 main 에 core 변경이 있으면 건너뛴다.
  - 서버 2차 확인 — flock 은 FIFO 가 아니라 배치 대기 중 순서가 바뀔 수 있어, 잠금을 잡은 뒤 `mode=auto` 면 `.image-tag` 배포본의 조상 SHA 는 `SKIPPED` 로 끝낸다. 수동 실행은 `manual` 이라 롤백을 허용한다.
  - 러너가 명령 완료(최대 75분)와 `/actuator/health` UP(최대 3분)을 확인한다. 실패하면 워크플로가 실패하고 자동 롤백은 없다. 롤백은 `Deploy` 수동 실행에 이전 SHA.
  - 정의는 `ops/deploy/cd/`(서버 진입점·호스트 키·태그 결정). 준비는 런북 4·10단계. 배포 키가 새도 할 수 있는 일은 main 의 정해진 배포뿐이다.
  - 단일 인스턴스라 core 를 다시 띄우는 수십 초 동안 API 가 502 를 낸다. 마운트 설정(Caddyfile·Prometheus)만 바뀐 경우는 컨테이너가 다시 뜨지 않으니 사람이 재시작한다.

**정기 배치·백업 — 호스트 cron (D62·D94)**
```cron
30 3 * * * /opt/lia/ops/deploy/lia backup            >> /var/log/lia/backup.log 2>&1
0 4 * * *  /opt/lia/ops/deploy/lia ingest run        >> /var/log/lia/ingest.log 2>&1
0 5 * * 0  /opt/lia/ops/deploy/lia ingest run --full >> /var/log/lia/ingest.log 2>&1
```
- 래퍼가 비밀값 파일을 읽고 `docker compose run --rm ingest …` 실행. 로그 파일은 logrotate 주 단위 정리 — 실행 결과의 기준은 `ingest_runs`.
- **백필 뒤에 설치한다.** 먼저 설치하면 04:00 `run` 이 전체 수집·임베딩(유료)을 사람 없이 돈다.
- 평소 비용은 바뀐 버전의 임베딩뿐이다 — revision 이 내용으로만 계산돼 `--full` 도 내용이 같으면 재색인하지 않는다. 단, **정규화 코드(`Normalizer`·revision 계산)를 바꾼 이미지로 배포하면** 다음 `--full` 이 모든 버전을 재색인(백필과 같은 임베딩량)하고, 요약이 켜져 있으면 요약도 전부 다시 만든다.

**백업·복원 (D94)**
- `lia backup` — `pg_dump`(custom 형식) → `/var/backups/lia` 에 7일치 → S3 `lia-<날짜>.dump`. 덤프와 업로드가 모두 성공해야 Pushgateway 에 지표를 보낸다. 배치(04:00)보다 먼저 돌아 배치가 데이터를 망가뜨려도 직전 상태가 남는다.
- S3 키는 올리기(`s3:PutObject`)만 할 수 있다 — 서버가 뚫려도 이 키로 사본을 읽거나 지우지 못한다. 같은 이름으로 덮어써도 버전 관리로 이전 것이 남고, 30일 뒤 지워진다.
- `lia restore <덤프>` — 빈 DB 에 역할·확장·데이터·Grafana 읽기 권한을 채운다. 테이블이 하나라도 있으면 거부하고, 데이터는 한 트랜잭션으로 넣어 실패하면 다시 실행하면 된다.
- 잃을 수 있는 데이터는 마지막 백업 이후, 최대 하루치다.

**소셜 로그인 (#36, D78)** — 웹은 Vercel 이 API·로그인 경로를 rewrites로 이 서버에 전달한다(D64, [[frontend-stack]] §2). provider 콘솔과 앱의 OAuth `redirect-uri`는 `<웹 주소>/login/oauth2/code/{google|kakao|naver}`, `FRONTEND_URL` = 웹 주소. 운영은 `oauth` 프로파일을 켜고(`SPRING_PROFILES_ACTIVE=oauth`), **`client-id` 가 있는 provider 만 등록**된다 — 첫 배포는 구글만. 웹 로그인 화면은 `GET /api/v1/auth/providers` 의 목록만 버튼으로 그린다.

**운영 첫 설정(`prod.env`)** — Layer A(요약·변경점) 배치 **꺼짐**(`LIA_BATCH_SUMMARY_ENABLED=false`, 유료 Opus — 백필 뒤 `summarize --dry-run` 으로 규모를 보고 따로 결정, D67·D78·D80. 돌리기 전까지 분석 화면의 요약·변경점은 준비 중으로 나온다), 익명 분석 하루 상한 1,000(`LIA_ANALYSIS_ANONYMOUS_DAILY_LIMIT`, 잠정, D81), 색인 켜짐(`LIA_BATCH_INDEX_ENABLED=true`, 백필 실측 `text-embedding-3-small` 1,122회 · 4,425,906 토큰 — 시행예정 877 버전, 2026-11-15).

## 4. 관측·배치 패널·경보

**데이터 소스 `lia-postgres`** — 프로비저닝 파일 하나에 환경변수(`$LIA_DB_HOST`·`$LIA_DB_USER`·`$GRAFANA_DB_PASSWORD`)로 두고 로컬·운영이 값만 달리 준다.
- 로컬: `db:5432` / `lia` (관측 오버레이에서도 같은 패널 동작).
- 운영: `db:5432` / `grafana_reader`(§2 — `ingest_*` 세 테이블, `llm_*` 호출 기록, `query_events` SELECT만).

**대시보드 `LIA · Batch`** (`ops/observability/grafana/provisioning/dashboards/lia-batch.json`, Overview와 별도)

| 패널 | 내용 | 출처 |
|---|---|---|
| 마지막 실행 | 명령·결과·시작/종료·소요 시간 | `ingest_runs` 최신 행 |
| 마지막 성공 이후 경과 | 시간 단위, 26시간 기준선 | `max(finished_at) WHERE outcome='SUCCESS'` |
| 최근 실행 20건 | 결과·`list_complete`·`done`·`failed`·`dead`·`deferred.INDEX`·`malformedRows`·`mergedKeys` | `ingest_runs.counts` |
| 작업 상태 | READY·RUNNING·DEAD 개수 | `ingest_tasks` |
| DEAD 목록 | 종류·법령·시행일·시도 횟수·마지막 오류·시각 | `ingest_tasks WHERE status='DEAD'` |
| 색인 지연 | READY인 INDEX 수 · 가장 오래된 READY의 나이 | `ingest_tasks` |
| 일별 추이 | 결과별 실행 수·처리 건수 | `ingest_runs` |
| 마지막 실행 지표 | 푸시 후 경과(26시간 기준선)·실행 소요 시간·기록 누락·작업 종류별 처리 수와 평균 소요·적재 단계별 평균 지연 | Prometheus `job=lia-ingest`(Pushgateway, [[observability]] §2) |

**경보 12개** (Grafana 관리, `ops/observability/grafana/alerting/lia-alerts.yaml` — 그룹 `lia-batch` 5분·`lia-service` 1분 평가, 모두 Discord)

| 경보 | 조건 | 의미 |
|---|---|---|
| 격리 작업 발생 | `DEAD ≥ 1` | 사람이 원인을 보고 `requeue-dead` 여부 판단 |
| 완료된 정기 실행 없음 | 끝까지 돈 `run`(SUCCESS·PARTIAL) 후 **26시간** 초과, 한 번도 없으면 발동 | 배치 실패·cron 미동작·잠금이 쥔 채 멈춤을 모두 잡는다. 격리 1건으로 PARTIAL 이 이어져도 이 경보까지 겹쳐 울리지 않게 PARTIAL 도 완료로 센다 |
| 목록 미완주 연속 | 최근 `run` 2회 연속 `list_complete=false` | 국가법령정보 API 이상, 사라짐 판정이 계속 미뤄짐 |
| 비정상 종료된 실행 | 26시간 안에 다음 실행이 닫은 실행(`counts.abandoned`) ≥ 1 | 강제 종료·OOM·호스트 재시작 |
| 목록 이상 행 | 마지막 정기 실행의 `malformedRows` ≥ 1 | 그 실행은 목록 미완주로 처리됐다 — 원천 응답 형식 확인. 같은 시행일 공포본 병합(`mergedKeys`, D85)은 정상이라 경보가 아니다 |
| 색인 지연 | 가장 오래 기다린 READY `INDEX` 가 **48시간** 초과(정기 실행 두 번) | 임베딩 API 오류·색인 꺼짐 |
| 수집 대상 다운 | `up{job=~"lia-core\|pushgateway"} == 0` 2분 | `core`·Pushgateway 가 죽었거나 수집이 막힘. 데이터 없음도 경보 |
| API 5xx 비율 | 15분 5xx 비율 > 5%, 요청 20건 이상일 때만(actuator 제외) | 한두 건으로 울리지 않게 최소 건수. Prometheus 의 actuator 수집은 분자·분모에서 뺀다 |
| API 지연 p99 | 분석·재생성을 뺀 API 의 p99 > **2초** 10분 | 분석은 Opus 호출로 수십 초가 정상이라 뺀다. 지연 분포는 SLO 버킷(100ms~120s) |
| 호출 기록·질의 이벤트 누락 | `core` 1시간 증가 + 마지막 배치 실행 값 > 0 | `llm_calls`·`query_events` 를 남기지 못함. 배치 값은 다음 실행까지 남아 그동안 울린 채로 있다 |
| 배치 지표 푸시 끊김 | 마지막 푸시 후 **26시간** 초과 | 배치가 안 돌았거나 푸시만 실패. Pushgateway 가 죽은 경우는 "수집 대상 다운"이 잡는다 |
| DB 백업 끊김 | 마지막 백업 성공 후 **26시간** 초과, 기록이 없어도 발동 | 덤프나 S3 업로드 실패, cron 미동작. Pushgateway 가 재시작하면 기록이 사라져 울린다 — `lia backup` 을 한 번 돌리면 풀린다 |

LLM 비용 경보는 두지 않는다 — 달러 비용은 Anthropic 콘솔에서 보고, 서비스는 토큰 사용량만 잰다(`llm_prices` 비어 있음이 정상).

- 알림 채널은 **Discord 웹훅** 하나(`$DISCORD_WEBHOOK_URL`). 경보 파일은 `provisioning` 폴더 **밖**에 두고 **운영 compose에서만** 마운트한다 — 로컬은 `provisioning`을 통째로 마운트하는데 웹훅이 없어 계속 실패로 뜨기 때문. 운영 compose는 `provisioning`의 하위 폴더를 따로 마운트한다(통째로 읽기 전용 마운트하면 그 안에 `alerting` 마운트 지점을 만들지 못해 Grafana 컨테이너가 뜨지 않는다).
- **한계** — Grafana 자체가 죽으면 경보도 울리지 않는다(같은 서버에 둔 대가).

**운영 관측 설정**
- 운영용 `prometheus.yml`(수집 대상 `core:8080`·`pushgateway:9091` — 로컬은 `host.docker.internal`). 설정 파일은 `git pull` 로 바뀌고 `lia up` 이 Prometheus 에 SIGHUP 을 보내 다시 읽힌다.
- Prometheus 보존 15일, Tempo 72시간.
- 서버 CPU·메모리는 Oracle 콘솔의 기본 지표로 본다.

## 5. 산출물·런북·검증

### 레포 산출물

| 영역 | 파일 |
|---|---|
| 이미지·CI | `core/Dockerfile`(`--platform=$BUILDPLATFORM`) · `.github/workflows/ci-core.yml`(main 병합 시 buildx arm64·amd64 → GHCR push, PR은 빌드만) |
| 운영 배포 | `ops/deploy/`: `docker-compose.prod.yml` · `Caddyfile` · `prod.env` · `lia`(래퍼 — `up <tag>`·`ingest <args>`·`backup`·`restore <덤프>`·`ps`·`logs <서비스>`, 현재 태그는 `.image-tag`에 기록·커밋 안 함) · `secrets.sh` · `backup.sh` · `restore.sh` · `bootstrap.sh` · `cd-deploy.sh` · `cd/` · `prometheus.prod.yml` · `tempo.prod.yaml` · `crontab` · `logrotate.conf` · `README.md` |
| 관측 | 데이터 소스 `lia-postgres` · `lia-batch.json` · `ops/observability/grafana/alerting/`(Discord 연락처·정책·규칙 12개, 운영에서만 마운트) · 로컬 관측 compose의 Grafana DB 환경변수 |
| 소셜 로그인 | `OAuthClientRegistrationConfig`(`lia.oauth.*` → client-id 가 있는 provider 만) · `GET /api/v1/auth/providers` · 웹 S07 — D78 |
| 문서 | 이 문서 · [[deployment]] 후속 절 연결 · [[observability]] 배치 대시보드 · D63 · status · mkdocs 목차 |

- **인프라 때문에 앱 비즈니스 코드를 바꾸지 않는다** — 프록시 헤더는 운영 compose 환경변수(`SERVER_FORWARD_HEADERS_STRATEGY=native`), actuator 차단은 Caddy. 앱 변경은 소셜 로그인 등록(D78)뿐.

### 구축 런북 (수동, 1회)

클라우드 자원과 키는 계정 소유자가 직접 만든다. 뒤 단계에 들어갈 값을 앞 단계가 만드는 순서다.

1. **예산 알림** — Billing → Budgets. 종량제라 서버보다 먼저 만든다.
2. **네트워크** — VCN Wizard "VCN with Internet Connectivity". public subnet 의 Default Security List 에 인바운드 TCP 80·443(`0.0.0.0/0`)을 추가한다. 22 는 기본으로 열려 있다.
3. **서버** — `VM.Standard.A1.Flex`(2 OCPU·12GB 이하), Canonical Ubuntu 24.04, on-demand, public subnet, 부트 볼륨 100GB, IMDSv2 필수, 관리자 SSH 공개 키. `Out of capacity` 면 작은 사양으로 만들고 나중에 올린다. Reserved public IP 를 만들어 연결한다.
4. **배포 키** 🖥 — `ssh-keygen -t ed25519 -N "" -C lia-deploy -f lia_deploy`. 공개 키는 8단계, 개인 키는 10단계에 쓴다.
5. **주소·호스트 키 커밋** — `prod.env` 의 `LIA_DOMAIN` = `api.<IP 점→하이픈>.sslip.io`, `cd/known_hosts` = 그 이름 + `ssh-keyscan -t ed25519 <IP>` 의 키(서버에서 `cat /etc/ssh/ssh_host_ed25519_key.pub` 과 같은지 확인).
6. **법제처 IP 등록** — open.law.go.kr 로그인 → OPEN API 신청 → 신청 정보의 서버장비 IP. 등록 전에는 HTTP 200 에 "사용자 정보 검증에 실패" 를 돌려줘 배치가 실패한다.
7. **S3 백업 버킷** 🖥 — 관리자 AWS 키로. 버킷 이름은 전 세계에서 유일해야 한다.
    ```bash
    BUCKET=<버킷 이름>
    aws s3api create-bucket --bucket $BUCKET --region ap-northeast-2 --create-bucket-configuration LocationConstraint=ap-northeast-2
    aws s3api put-public-access-block --bucket $BUCKET --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
    aws s3api put-bucket-versioning --bucket $BUCKET --versioning-configuration Status=Enabled
    aws s3api put-bucket-lifecycle-configuration --bucket $BUCKET --lifecycle-configuration '{"Rules":[{"ID":"expire","Status":"Enabled","Filter":{"Prefix":"lia-"},"Expiration":{"Days":30},"NoncurrentVersionExpiration":{"NoncurrentDays":30},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":1}}]}'
    aws iam create-user --user-name lia-backup
    aws iam put-user-policy --user-name lia-backup --policy-name put-only --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:PutObject","Resource":"arn:aws:s3:::'$BUCKET'/lia-*.dump"}]}'
    ```
    액세스 키는 IAM 콘솔에서 만들어 9단계 파일에 바로 넣는다(터미널에 찍지 않는다).
8. **서버 준비** ☁ — `bootstrap.sh` 를 올려 `sudo bash bootstrap.sh "$(cat lia_deploy.pub)"`(공개 키 내용).
9. **비밀값** ☁ — `/etc/lia/secrets.env` 에 §2 의 이름을 모두 채우고 `sudo chmod 600`.
10. **GitHub** 🖥 — environment `production`(배포 브랜치 `main` 만)에 secret 등록 후 개인 키 파일을 지운다: `gh secret set DEPLOY_SSH_KEY --env production < lia_deploy`.
11. **데이터** ☁ — 덤프를 서버로 옮겨 `sudo /opt/lia/ops/deploy/lia restore <덤프>` → `RESTORED law_versions=… flyway=…`. 끝나면 옮긴 덤프를 지운다.
12. **첫 배포** ☁ — `sudo /opt/lia/ops/deploy/lia up <CI 이미지가 있는 커밋 SHA>`.
13. **확인**
    - `https://<API 이름>/actuator/health` → `{"status":"UP"}`, `/actuator/prometheus` → 404, `/api/v1/auth/providers` → `{"providers":["google"]}`.
    - `sudo /opt/lia/ops/deploy/lia ingest run --dry-run` → `SUCCESS`, `malformedRows=0`.
    - `sudo /opt/lia/ops/deploy/lia backup` → `BACKUP …`, S3 콘솔에 파일. 이 실행이 "DB 백업 끊김" 경보도 푼다.
    - Grafana 터널 → 대시보드 4개, 연락처 `lia-discord` 시험 발송.
14. **웹 전환** — Vercel `LIA_API_ORIGIN` = `https://<API 이름>` 으로 바꾸고 **재배포**(빌드 시점 변수). 구글 로그인 왕복 확인.
15. **자동 배포 확인** — Actions `Deploy` 를 `current` 로 수동 실행 → 초록, 요약에 `DEPLOYED`.
16. **cron** ☁ — `sudo crontab /opt/lia/ops/deploy/crontab`. 다음 04:00 `run` 부터 유료 임베딩(바뀐 버전만)이 나간다. 다음 날 `ingest_runs` 와 `/var/log/lia/backup.log` 를 확인한다.

**빈 DB 로 처음부터 세울 때** — 덤프가 없으면 11단계 대신 역할·확장을 `restore.sh` 의 SQL 로 만들고, 12단계 뒤 전체 수집·색인(유료, 실측 2026-11-15: 20분 · 법령 877 · 4,425,906 토큰)을 `lia ingest run` 으로 돌린 다음 GRANT 를 실행한다. 단가([[cost-policy]] "단가 넣는 법")와 평가 기준선([[rag-evaluation-framework]] §5.2)도 다시 넣는다.

### 검증 (구현 단계)
- **로컬 관측 스택** — Grafana API로 `lia-postgres` 연결 상태, `LIA · Batch` 로드, 패널 쿼리가 로컬 DB의 실행 기록(샘플 데이터)에 결과를 내는지.
- **경보 프로비저닝** — 가짜 웹훅으로 Grafana를 띄워 규칙이 모두 오류 없이 평가되는지 확인(2026-11-29: 로컬 데이터로 "완료된 정기 실행 없음"·"색인 지연" 발동, 컨테이너 `core:8080` 대상 다운 대기, 나머지 정상).
- **형식** — 운영 compose `docker compose config`(더미 환경변수) · `caddy validate` · 스크립트 `bash -n`.
- **CI** — 병합 후 GHCR에 arm64·amd64 매니페스트 확인.

### 범위 밖 (필요해지면 다음 단계)
- Terraform/IaC · 로드밸런서 · 오토스케일링 · DB 이중화·시점 복구(PITR) · 웹 UI 호스팅(→ Vercel, D64 [[frontend-stack]]) · 로그 수집(Loki) · WAF.
