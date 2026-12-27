---
title: 운영 명령 매뉴얼 — 접속·배포·배치·DB 점검
status: Living
version: 0.5
date: 2026-12-28
tags: [backend, ops, runbook, oracle-cloud, batch]
related: ["backend/cloud-infra.md", "backend/cost-policy.md", "components/batch/IngestJob.md", "troubleshooting/008-same-day-promulgations.md"]
---

# 운영 명령 매뉴얼

운영 서버(D94)에서 실제로 쓰는 명령을 상황별로 모은다. 설계와 최초 구축 순서는 [[cloud-infra]], 비용 결정은 [[cost-policy]]. 2026-11 첫 구축·백필에서 쓴 명령이 출발점이다.

- **자리값** — `<IP>` = 서버 고정 IP, `<API 이름>` = `api.<IP 점→하이픈>.sslip.io`(`ops/deploy/prod.env` 의 `LIA_DOMAIN`).
- **어디서 실행하나** — 🖥 로컬 PowerShell · ☁ 서버 SSH 세션 · 🗄 DB 클라이언트(psql·DBeaver).
- **비용 표시** — 💰 유료 호출(임베딩·Haiku·Opus)이 나가는 명령. 표시가 없으면 무료(법제처 API·DB).
- **비밀값은 채팅·레포·화면에 남기지 않는다** — 서버의 `/etc/lia/secrets.env` 와 비밀번호 관리자에만 둔다(§6).

## 1. 접속

### 1.1 SSH 설정 (처음 한 번) 🖥

`%USERPROFILE%\.ssh\config` 에 넣으면 아래 명령이 모두 `lia` 라는 이름으로 짧아진다. 개인 키는 레포·채팅에 두지 않는다.

```text
Host lia
  HostName <IP>
  User ubuntu
  IdentityFile ~/.ssh/lia_oracle
  ServerAliveInterval 30
```

### 1.2 서버 셸 🖥

```powershell
ssh lia
```

서버를 다시 만들면 호스트 키가 바뀌어 `REMOTE HOST IDENTIFICATION HAS CHANGED` 가 나온다. 직접 다시 만든 경우에만 `ssh-keygen -R <IP>` 로 옛 키를 지우고, `ops/deploy/cd/known_hosts` 도 고친다. 만든 적이 없는데 나오면 접속하지 않는다.

### 1.3 Grafana (서버의 127.0.0.1:3001 → 로컬 3001) 🖥

```powershell
ssh -N -L 3001:127.0.0.1:3001 lia
```

아무 출력 없이 멈춰 있으면 연결된 것이다. 브라우저에서 `http://localhost:3001`, `admin` / `GF_SECURITY_ADMIN_PASSWORD`. Ctrl+C 로 끊는다.

Discord 경보의 링크(`Source`·`Silence`)도 `http://localhost:3001/…` 이다(`GF_SERVER_ROOT_URL`). 이 터널을 연 상태에서 누르면 열린다. Grafana 를 인터넷에 공개하지 않는다.

### 1.4 DB — DBeaver 등 GUI (서버의 127.0.0.1:5432 → 로컬 15432) 🖥

```powershell
ssh -N -L 15432:127.0.0.1:5432 lia
```

| 항목 | 값 |
|---|---|
| Host · Port | `localhost` · `15432`(로컬 docker Postgres 의 5432 와 겹치지 않게) |
| Database · User | `lia` · `lia_app` |
| Password | `SPRING_DATASOURCE_PASSWORD` |
| Driver properties | `sslmode` = `disable`(구간 암호화는 SSH 가 한다) |
| General → Security | **Read-only connection** (앱 계정이라 쓰기 권한이 있다) |

`grafana_reader` 는 읽기 전용이지만 배치·호출 기록 테이블만 보인다. 계정·프로필 테이블은 열지 않는다(D41).

### 1.5 DB — 서버 안의 psql ☁

컨테이너 안의 로컬 접속이라 비밀번호가 필요 없다. 관리자 계정이라 쓰기도 된다.

```bash
sudo docker exec -it lia-db-1 psql -U postgres -d lia
```

SQL 여러 개를 한 번에 넘길 땐 `-it` 대신 `-i` 와 heredoc — 붙여 넣기 중 psql 메타 명령이 섞이는 사고가 없다.

```bash
sudo docker exec -i lia-db-1 psql -U postgres -d lia <<'SQL'
SELECT run_id, command, outcome FROM ingest_runs ORDER BY run_id DESC LIMIT 3;
SQL
```

- psql 메타 명령(`\c`·`\du`·`\dx`·`\q`)은 한 줄에 하나씩. `/q` 처럼 잘못 치면 `\r` 로 입력 버퍼를 비운다.

## 2. 배포

**보통은 자동이다(D86)** — main 머지가 끝나면 GitHub Actions `Deploy` 가 운영에 반영한다. 사람이 하는 건 아래 경우뿐이다.

| 하고 싶은 것 | 방법 |
|---|---|
| 배포 결과 보기 | Actions → `CI core`(이미지 + 배포) 또는 `Deploy`(ops 만) 실행 → `deploy` 잡 로그·요약의 `DEPLOYED tag=… commit=…` |
| 롤백·특정 커밋 재배포 | Actions → `Deploy` → Run workflow → `tag` 에 커밋 SHA 40자(이미지가 있는 커밋). 수동 실행은 서버에서 `manual` 모드라 옛 SHA 도 배포하고, 배치 대기·잠금도 거친다 |
| 이미지는 두고 ops 만 다시 반영 | 같은 수동 실행에 `tag` = `current` |
| 출력에 `SKIPPED` | 이미 더 새 이미지가 배포돼 자동 배포가 건너뜀 — 정상(서버가 잠금을 잡은 뒤 한 번 더 확인한다) |
| crontab 경고(`CRONTAB_DRIFT`) | 레포 crontab 이 바뀐 것 — 확인 후 §4 로 사람이 설치 |
| Actions 를 못 쓸 때 | 아래 수동 절차(SSH) |

- 배치·평가가 돌고 있으면 서버가 최대 60분 기다렸다 배포한다. 넘으면 배포가 실패하니 배치가 끝난 뒤 수동 실행한다.
- 자동 롤백은 없다. 헬스체크가 실패하면 이전 SHA 로 수동 실행한다. Flyway 는 앞으로만이라 스키마가 바뀐 배포는 백업 복원(§6.1)을 판단한다.
- 롤백은 이미지만 되돌린다. ops 파일(compose·대시보드 등)은 main 그대로라, ops 변경을 되돌리려면 revert PR 을 머지한다.

**수동 절차** ☁ — Actions 가 하는 일과 같다.

```bash
cd /opt/lia && sudo flock -w 600 /var/lock/lia-deploy.lock git pull --ff-only   # ops/ 설정 갱신 — 배포 잠금과 같은 파일
sudo bash /opt/lia/ops/deploy/cd-deploy.sh <커밋 SHA 40자|current> manual      # 배치 대기 → 잠금 → lia up → crontab 경고 → DEPLOYED (auto 는 옛 SHA 를 SKIPPED)
sudo /opt/lia/ops/deploy/lia ps              # 컨테이너 상태
sudo /opt/lia/ops/deploy/lia logs core       # 최근 로그 200줄 (서비스: core · caddy · grafana …)
```

- `cd-deploy.sh` 를 거치지 않는 최소 절차는 `sudo /opt/lia/ops/deploy/lia up <SHA>` 다. 이 경우 배치 대기·잠금이 없으므로 배치 시간대를 직접 피한다.
- **태그는 CI 가 이미지를 만든 커밋 SHA(전체)** — `ops/`·`docs/` 만 바꾼 머지는 이미지가 없다. GitHub Actions 의 `ci-core` 실행에서 고른다.
- `lia up` 은 이미지만 바꾼다. `ops/` 파일은 `git pull` 로만 바뀐다. 마운트한 설정은 컨테이너를 다시 만들지 않으므로 `lia up` 이 Prometheus 에 SIGHUP 을 보내 수집 설정을 다시 읽힌다(Grafana 대시보드 파일은 Grafana 가 스스로 다시 읽는다).
- `lia ingest`·`lia eval` 은 마지막 `up` 태그(`ops/deploy/.image-tag`)를 쓴다.
- 롤백은 `Deploy` 수동 실행이 권장 경로다(서버에서 `manual` 모드, 배치 대기·잠금 포함). 손으로 할 때는 `sudo bash /opt/lia/ops/deploy/cd-deploy.sh <SHA> manual` — Flyway 는 앞으로만이라 스키마가 바뀐 배포는 백업 복원(§6.1)으로 되돌린다.
- 손으로 배포할 때도 배치 시간대(04:00~05:30)는 피한다 — `cd-deploy.sh` 는 기다려 주지만 `lia up` 을 바로 치면 기다리지 않는다.

**긴급 배포 — 배치가 도는 중일 때** ☁

자동 배포·수동 실행 모두 배치·평가가 끝나길 기다린다(최대 60분). 기다릴 수 없으면 아래 둘 중 하나. 우회 스위치는 따로 두지 않았다.

| 방법 | 언제 | 대가 |
|---|---|---|
| A. 배치를 멈춘다(권장) | 기본 | 이번 실행이 끊겨 그날 수집이 늦어진다. 미완료 작업은 다음 실행이 시작할 때 복구해 다시 집는다(`recoverAbandoned` — 시도는 ABANDONED, 작업은 READY) |
| B. `lia up` 을 바로 친다 | 배포본과 대상 사이에 마이그레이션 변경이 없을 때만 | 대기·잠금이 없다 — 배치 도중 Flyway 가 돌거나 다른 배포와 겹칠 수 있다 |

```bash
# A — 대기 중인 배포(Actions 또는 cd-deploy.sh)는 30초 안에 이어서 진행한다
sudo docker ps --filter name=ingest --filter name=eval   # 실행 중인 배치·평가
sudo docker stop <컨테이너 ID>

# B — 먼저 마이그레이션 변경이 없는지 확인(출력이 비어야 한다)
cd /opt/lia && git fetch -q && git diff --name-only "$(cat ops/deploy/.image-tag)" <커밋 SHA 40자> -- core/src/main/resources/db/migration
sudo /opt/lia/ops/deploy/lia up <커밋 SHA 40자>
```

- A 뒤 그날 수집을 채우려면 배포가 끝난 다음 §3 으로 배치를 한 번 수동 실행한다.
- B 는 `ops/` 갱신이 없다. ops 도 바꿔야 하면 A 를 쓴다.

### 2.1 배포 키 바꾸기 🖥

처음 준비는 [[cloud-infra]] §5 런북. 키가 샜거나 바꿀 때는 새 키를 만들어 서버와 GitHub 양쪽을 바꾼다.

```powershell
ssh-keygen -t ed25519 -N '""' -C lia-deploy -f lia_deploy
```

1. 서버에서 `sudo bash /opt/lia/ops/deploy/bootstrap.sh "<lia_deploy.pub 내용>"` — 옛 키를 덮어쓴다.
2. Git Bash 에서 `gh secret set DEPLOY_SSH_KEY --env production --repo HappyGogildong/Legal-data-impact-service < lia_deploy`.
3. `lia_deploy`·`lia_deploy.pub` 을 지우고, Actions `Deploy` 를 `current` 로 실행해 확인한다.

**배포 뒤 확인** 🖥 — 자동 배포도 헬스는 확인한다. 나머지 둘은 필요할 때.

```bash
curl -s https://<API 이름>/actuator/health                 # {"status":"UP"}
curl -s -o /dev/null -w "%{http_code}\n" https://<API 이름>/actuator/prometheus   # 차단(404·403)
curl -s https://<API 이름>/api/v1/auth/providers           # {"providers":["google"]}
```

## 3. 배치 ☁

명령 형식은 `sudo /opt/lia/ops/deploy/lia ingest <명령>`. 종료 코드 0 성공 · 1 실패 · 2 부분 성공.

| 명령 | 하는 일 | 비용 |
|---|---|---|
| `run --dry-run` | 목록만 받아 계획(`planned.SYNC`·`mergedKeys`)을 기록. 저장·색인 없음 | 무료 |
| `run` | 바뀐 버전만 SYNC → 바뀐 시행예정본 INDEX → 알림. cron 매일 04:00 | 💰 임베딩(바뀐 것만) |
| `run --full` | 전 버전 본문을 다시 받는다. revision 이 같으면 저장·색인 생략. cron 일요일 05:00 | 💰 정규화 코드가 바뀐 배포 뒤엔 전체 재색인 |
| `sync <lawId> <yyyy-MM-dd> [mst]` | 한 버전만 다시 받기 | 💰 바뀌면 임베딩 1건 |
| `index` | 쌓인 INDEX 만 처리 | 💰 |
| `reindex-all` | 시행예정 전체를 INDEX 에 다시 등록 | 💰 백필과 같은 규모 |
| `summarize --dry-run` | 요약 호출 수(`planned.SUMMARIZE.calls`)만 계산 | 무료 |
| `summarize` | 요약·변경점이 없거나 낡은 시행예정본을 Opus 로 채움 | 💰💰 Opus — 시행예정 877건이면 약 $155+ 추정([[cost-policy]]) |
| `requeue-dead` | 격리(DEAD) 작업을 READY 로 되돌림 — 원인을 본 뒤에 | 작업에 따라 |
| `notify [--dry-run]` | 구독 알림 생성만 | 무료 |

**백필처럼 오래 걸리는 실행** — SSH 세션이 끊겨도 계속 돌도록 `nohup`:

```bash
sudo nohup /opt/lia/ops/deploy/lia ingest run > /tmp/backfill.log 2>&1 &
sudo tail -f /tmp/backfill.log          # Ctrl+C 는 tail 만 멈춘다. 배치는 계속
sudo tail -n 5 /tmp/backfill.log        # 마지막 줄 '[batch] 실행 N <결과> — {...}' 이 요약
```

**지금 돌고 있는지 · 진행 상황**

```bash
sudo docker ps --filter name=ingest --format "{{.Names}}  {{.Status}}"   # 배치가 떠 있을 때만 보인다
sudo tail -f /var/log/lia/ingest.log | grep --line-buffered "INDEX\|실패\|\[batch\] 실행"   # cron 실행 로그
grep -c "INDEX .* 완료" /var/log/lia/ingest.log                          # INDEX 완료 줄 수
grep "\[batch\] 실행" /var/log/lia/ingest.log | tail -3                  # 실행 요약 줄
```

작업마다 `[batch] <종류> <법령ID>@<시행일> 완료(시도 N)` 한 줄, 실행 끝에 `[batch] 실행 N <결과> — {counts}` 한 줄이 남는다. 실행 결과의 기준은 로그가 아니라 `ingest_runs` 다(§5).

**cron 경로를 무료로 시험** — cron 과 같은 PATH·로그 경로로 dry-run:

```bash
sudo bash -c 'PATH=/usr/local/bin:/usr/bin:/bin /opt/lia/ops/deploy/lia ingest run --dry-run >> /var/log/lia/ingest.log 2>&1'; sudo tail -n 3 /var/log/lia/ingest.log
```

### 3.1 RAG 오프라인 평가 💰

문항마다 Haiku 1회, 주제 질문마다 임베딩 1회 — 수동으로만, cron 금지(D83). 배포 직후·배치 시간대(04:00~05:30)는 피한다.

```bash
sudo /opt/lia/ops/deploy/lia eval              # 종료 코드 0 통과(기준선 없음 포함) · 1 실패 · 3 회귀
sudo ls -l /var/lib/lia/eval/                   # 보고서 사본 <KST 날짜>-<태그7>.json
sudo cat /var/lib/lia/eval/<이름>.json          # 출력을 로컬 docs/eval/reports/<이름>.json 으로 저장(아래)
```

로컬로 옮기기 🖥 — 위 출력을 로컬 `docs/eval/reports/<이름>.json` 에 **UTF-8** 로 저장한다(편집기에서 저장하거나 `Out-File -Encoding utf8`). Windows PowerShell 5.1 의 `>` 는 UTF-16 으로 쓴다 — 도구는 읽지만 UTF-8 을 권한다.

로컬에서 HTML 만들기 🖥 — **서버 게이트가 쓴 것과 같은 입력**으로 만든다. 기준선은 평가한 이미지에 들어 있던 파일이다: `git show <이미지 태그>:core/src/main/resources/eval/offline-baseline.json > <임시 파일>` 후 `python tools/eval/render_report.py docs/eval/reports/<이름>.json --baseline <임시 파일>`(작업 트리의 기준선 파일과는 main 이 평가한 태그이고 그 뒤 커밋이 없을 때만 같다). 서버 실행에 `--lia.eval.tolerance=` 를 줬다면 `--tolerance` 에 같은 값(기본 0.02). HTML 판정이 `lia eval` 종료 코드와 맞는지 확인한다 — 0 = 통과·기준선 없음, 3 = 회귀. 다르면 입력이 다르다. 산출물·순서: [[rag-evaluation-framework]] §5.3.

## 4. cron ☁

**백필이 끝난 뒤에 설치한다** — 먼저 설치하면 04:00 `run` 이 유료 백필을 사람 없이 돈다.

```bash
sudo crontab /opt/lia/ops/deploy/crontab                       # 설치(레포 파일로 root 예약을 덮어쓴다)
sudo crontab -l                                                # 30 3(백업) · 0 4 · 0 5 * * 0 세 줄
sudo ls -l --time-style=full-iso /var/spool/cron/crontabs/root # 설치 시각 — 그 뒤 첫 04:00 이 첫 실행
systemctl is-active cron                                       # active
date                                                           # KST 여야 한다(bootstrap 이 Asia/Seoul 로 맞춤)
systemctl show cron -p ActiveEnterTimestamp                    # cron 시작 시각 — 시간대를 바꾼 뒤여야 한다(아래)
sudo grep "\[batch\] 실행" /var/log/lia/ingest.log | tail -n 3 # 실행 요약 줄. 로그 시각은 UTC(Z) — 04:00 KST = 전날 19:00Z
ls -la /var/log/lia/                                           # 폴더가 없으면 리다이렉트 실패로 배치가 시작조차 안 된다
sudo crontab -r                                                # 해제(root 예약 전체 삭제)
sudo systemctl restart cron                                    # 시간대를 바꾸기 전에 뜬 cron 을 KST 로
```

**시간대 함정(2026-11-17 AWS 서버에서 실측 — 거기서는 서비스 이름이 `crond`)** — `bootstrap.sh` 가 crond 를 시간대 설정보다 먼저 띄워, `date` 는 KST 인데 crond 는 UTC 기준으로 예약을 돌렸다. 첫 정기 실행(run 5)이 04:00 KST 가 아니라 **13:00 KST(04:00 UTC)** 에 돌았다. crond 시작 시각이 시간대 변경보다 앞이면 `sudo systemctl restart cron`. 지금 `bootstrap.sh` 는 시간대를 먼저 맞추고 crond 를 재시작한다.

- 시각을 볼 때 단위를 맞춘다 — 배치 로그는 UTC(`…Z`), `ingest_runs.started_at` 도 psql 세션이 UTC 면 `+00` 으로 보인다. KST 로 보려면 `started_at AT TIME ZONE 'Asia/Seoul'`.

로그 파일 `/var/log/lia/ingest.log` 는 첫 실행 때 생긴다. logrotate(`/etc/logrotate.d/lia`)는 bootstrap 이 설치했다.

## 5. DB 점검 SQL 🗄

DBeaver(§1.4, 읽기 전용) 또는 서버 psql(§1.5)에서. 모두 읽기 전용.

### 5.1 배치 실행·작업 큐

```sql
-- 최근 실행: 결과·소요 시간·건수(done·failed·dead·mergedKeys·deferred.*)
SELECT run_id, command, outcome, list_complete, finished_at - started_at AS duration, counts
FROM ingest_runs ORDER BY run_id DESC LIMIT 5;

-- 작업 큐 상태
SELECT kind, status, count(*) FROM ingest_tasks GROUP BY 1, 2 ORDER BY 1, 2;

-- 격리(DEAD) 작업과 오류
SELECT kind, law_id, effective_date, attempts, left(last_error, 160) AS error
FROM ingest_tasks WHERE status = 'DEAD' ORDER BY kind, law_id LIMIT 20;
```

### 5.2 저장된 법령 버전

```sql
SELECT status, count(*) FROM law_versions GROUP BY 1 ORDER BY 1;

-- 같은 시행일 공포본 병합(D85): mst 가 쉼표 목록인 버전과 바뀐 조문 수
SELECT count(*) AS merged, count(*) FILTER (WHERE changed = 0) AS merged_without_changes
FROM (SELECT (SELECT count(*) FROM jsonb_array_elements(payload->'articles') a
              WHERE (a->>'changed')::boolean) AS changed
      FROM law_versions WHERE payload->>'mst' LIKE '%,%') m;

-- 시행예정 버전 목록(바뀐 조문 수 포함)
SELECT law_id, effective_date, title, payload->>'mst' AS mst,
       jsonb_array_length(payload->'articles') AS articles,
       (SELECT count(*) FROM jsonb_array_elements(payload->'articles') a
        WHERE (a->>'changed')::boolean) AS changed
FROM law_versions WHERE status = '시행예정' ORDER BY effective_date LIMIT 50;
```

### 5.3 유료 호출·비용

```sql
-- 목적·모델별 호출 수 (배치 임베딩 = INDEX_EMBED, 웹 법령 발견 = DISCOVERY_EMBED)
SELECT purpose, model, count(*) FROM llm_calls GROUP BY 1, 2;

-- 임베딩 토큰
SELECT model, count(*) AS calls, count(*) FILTER (WHERE NOT succeeded) AS failed,
       sum(input_tokens) AS tokens, min(called_at) AS first_call, max(called_at) AS last_call
FROM llm_calls WHERE purpose = 'INDEX_EMBED' GROUP BY 1;
```

달러 금액은 `llm_prices` 에 단가를 넣은 뒤 `llm_call_costs` 뷰와 `LIA · Token & Cost` 대시보드로 본다. 단가 입력은 쓰기라 읽기 전용 연결을 잠시 끄고 마스터·앱 계정으로([[cost-policy]] "단가 넣는 법").

### 5.4 색인(벡터) 상태

```sql
-- 청크 수·법령 수
SELECT count(*) AS chunks, count(DISTINCT metadata->>'lawId') AS laws FROM vector_store;

-- 색인돼야 할 버전(바뀐 조문이나 제개정이유가 있음)에 청크가 있는가 — true/true · false/false 만 정상
WITH v AS (
  SELECT law_id, effective_date::text AS efyd,
         (SELECT count(*) FROM jsonb_array_elements(payload->'articles') a
          WHERE (a->>'changed')::boolean) > 0
         OR coalesce(payload->>'amendReason', '') <> '' AS should_index
  FROM law_versions WHERE status = '시행예정'),
c AS (SELECT metadata->>'lawId' AS law_id, metadata->>'efYd' AS efyd, count(*) AS chunks
      FROM vector_store GROUP BY 1, 2)
SELECT should_index, c.chunks IS NOT NULL AS indexed, count(*)
FROM v LEFT JOIN c USING (law_id, efyd) GROUP BY 1, 2;

-- 시행예정 버전 없이 남은 청크 — 0 이어야
SELECT count(*) AS orphan_chunks FROM vector_store c
WHERE NOT EXISTS (SELECT 1 FROM law_versions v
                  WHERE v.law_id = c.metadata->>'lawId'
                    AND v.effective_date::text = c.metadata->>'efYd'
                    AND v.status = '시행예정');

-- 벡터 무결성 — 벡터 없음 0, 차원 1536, 길이 ≈ 1.000
SELECT count(*) FILTER (WHERE embedding IS NULL) AS no_vector,
       min(vector_dims(embedding)) AS min_dim, max(vector_dims(embedding)) AS max_dim,
       round(min(vector_norm(embedding))::numeric, 3) AS min_norm,
       round(max(vector_norm(embedding))::numeric, 3) AS max_norm
FROM vector_store;

-- 청크 종류·길이 — max_len ≤ 2500
SELECT metadata->>'kind' AS kind, count(*), avg(length(content))::int AS avg_len, max(length(content)) AS max_len
FROM vector_store GROUP BY 1;

-- 무료 검색 시험: 저장된 벡터를 검색어로 가장 가까운 청크 5개(1위는 자기 자신, 거리 0)
SELECT metadata->>'title' AS title, metadata->>'kind' AS kind, left(content, 60) AS content,
       round((embedding <=> q.e)::numeric, 3) AS distance
FROM vector_store,
     (SELECT embedding AS e FROM vector_store
      WHERE metadata->>'lawId' = '000851' AND metadata->>'kind' = 'summary' LIMIT 1) q
ORDER BY embedding <=> q.e LIMIT 5;
```

## 6. 비밀값 ☁

`/etc/lia/secrets.env`(root, 0600)에 한 줄에 `이름=값`. 따옴표로 감싸지 않는다. 이름 목록은 [[cloud-infra]] §2.

```bash
sudo cut -d= -f1 /etc/lia/secrets.env                 # 이름만 보기(값은 찍지 않는다)
sudoedit /etc/lia/secrets.env                         # 고치기
sudo /opt/lia/ops/deploy/lia up "$(cat /opt/lia/ops/deploy/.image-tag)"   # 컨테이너에 반영
```

- `SPRING_DATASOURCE_PASSWORD`·`GRAFANA_DB_PASSWORD` 는 DB 역할의 비밀번호이기도 하다 — 파일만 바꾸면 접속이 끊긴다. psql(§1.5)에서 `\password lia_app` 으로 DB 도 같이 바꾼다.
- `DB_MASTER_PASSWORD` 는 DB 볼륨을 처음 만들 때만 쓰인다.
- 바꾼 값은 비밀번호 관리자의 사본에도 반영한다. Vercel 환경변수는 바꾼 뒤 재배포해야 반영된다.

### 6.1 DB 백업·복원 ☁

매일 03:30 자동. 동작과 보관 기간은 [[cloud-infra]] §3 "백업·복원".

```bash
sudo /opt/lia/ops/deploy/lia backup        # 지금 한 번 — 끝에 'BACKUP lia-<날짜>.dump … bytes'
sudo ls -lh /var/backups/lia               # 서버에 있는 7일치
sudo tail /var/log/lia/backup.log
```

**새 서버나 빈 DB 에 복원** — `sudo /opt/lia/ops/deploy/lia restore <덤프 파일>`. S3 사본은 서버의 키로 읽을 수 없으므로 관리자 AWS 계정으로 PC 에 받아 `scp` 로 올린다. 덤프에는 개인정보가 있으니 쓴 뒤 지운다.

**운영 중인 DB 를 되돌리기** — 마지막 백업 뒤의 데이터가 사라진다. 지우기 전에 지금 상태를 먼저 남기고, 원래 DB 는 이름만 바꿔 둔다.

```bash
cd /opt/lia/ops/deploy
sudo docker exec lia-db-1 pg_dump -U postgres -d lia -Fc | sudo tee /var/backups/lia/before-restore.dump > /dev/null
sudo docker stop lia-core-1 lia-grafana-1
sudo docker exec lia-db-1 psql -U postgres -c 'ALTER DATABASE lia RENAME TO lia_old' -c 'CREATE DATABASE lia'
sudo ./lia restore /var/backups/lia/lia-<날짜>.dump
sudo ./lia up "$(cat .image-tag)"          # 확인이 끝난 뒤에만 DROP DATABASE lia_old
```

## 7. 증상별 진단 (2026-11 구축 기준)

| 증상 | 원인 | 조치 |
|---|---|---|
| 서버 안에서는 되는데 밖에서 80·443 이 안 됨 | VCN Security List 또는 iptables | public subnet 의 Security List 에 80·443 확인 → `sudo iptables -L FORWARD -n --line-numbers` 에서 `REJECT` 가 도커 규칙보다 위면 `sudo systemctl restart docker` |
| psql `password authentication failed` | 붙여 넣은 암호에 공백·줄바꿈, 또는 `secrets.env` 만 바꾸고 DB 역할은 그대로 | §6 — 역할 비밀번호도 같이 바꾼다 |
| `invalid integer value "IF" for connection option "port"` | `\c lia` 와 SQL 을 한꺼번에 붙여 넣음 | 메타 명령은 한 줄씩, 또는 heredoc |
| 배치가 JSON 파싱 오류 `Unexpected character ('<' (code 60))` | 법제처 OPEN API 에 서버 IP 미등록 — HTML("사용자 정보 검증에 실패")이 옴 | open.law.go.kr 신청 정보(로그인 필요)에 서버 IP 추가 |
| `lia up` 의 pull 실패(manifest unknown) | 그 SHA 에 CI 이미지가 없음(문서·ops 만 바꾼 머지) | `ci-core` 가 돈 마지막 커밋 SHA 로 |
| 웹 `/api` 가 502 | Vercel `LIA_API_ORIGIN` 변경이 재배포 전 | Vercel 에서 Redeploy |
| 구글 로그인 `invalid_client` | `GOOGLE_CLIENT_ID` 오타 | `/etc/lia/secrets.env` 수정 후 `lia up <현재 SHA>` |
| DBeaver `password authentication failed`(값이 맞는데) | 포트가 5432 라 로컬 docker DB 로 감 | 포트 `15432`, 터널 창이 열려 있는지 |
| cron 이 돌지 않은 것 같음 | 설치 시각이 그날 04:00 이후 / 로그 폴더 없음 / cron 이 UTC 로 예약 계산 | §4 의 설치 시각·cron 시작 시각·실행 요약 줄·`ls /var/log/lia`·`date` |
| cron 이 04:00 이 아니라 13:00 KST 에 돈다 | cron 이 시간대 변경 전에 떠서 UTC 기준으로 돈다 | `sudo systemctl restart cron` — §4 시간대 함정 |
| `Deploy` 가 `Host key verification failed` | 서버를 다시 만들었거나 `LIA_DOMAIN` 을 바꿨는데 `cd/known_hosts` 가 그대로 | [[cloud-infra]] 런북 5 — 서버를 만든 적이 없다면 접속하지 말고 원인부터 |
| `Deploy` 가 `Permission denied (publickey)` | secret `DEPLOY_SSH_KEY` 와 서버의 공개 키가 다름 | §2.1 |
| `Deploy` 가 `요청 형식 오류` | 태그가 SHA 40자·`current` 가 아님 | 이미지가 있는 커밋의 전체 SHA 로 |
| "DB 백업 끊김" 경보 | 덤프·업로드 실패, cron 미동작, Pushgateway 재시작 | `sudo tail /var/log/lia/backup.log` → `lia backup` 을 직접 실행 |
| 서버 단계가 `git pull --ff-only` 에서 실패 | `/opt/lia` 에 손으로 고친 파일이 있음 | SSH 로 `cd /opt/lia && sudo git status` 확인·정리 후 `Deploy` 수동 실행 |
| 서버 단계가 "배치·평가가 60분 넘게 실행 중" | 백필·`--full`·`eval` 이 길게 돎 | 끝난 뒤 `Deploy` 수동 실행(같은 SHA) |
| 서버 단계가 "다른 배포가 10분 넘게 진행 중" | 앞선 배포의 `lia up` 이 멈춤(이미지 pull 지연 등) 또는 손으로 잡은 잠금 | `sudo /opt/lia/ops/deploy/lia ps`·`logs core` 확인 후 `Deploy` 수동 실행(같은 SHA) |
| 헬스체크 3분 초과 | 새 core 기동 실패(설정 누락·마이그레이션 오류) | `sudo /opt/lia/ops/deploy/lia logs core` 확인 → 이전 SHA 로 수동 실행 |
