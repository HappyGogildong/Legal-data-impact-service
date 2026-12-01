---
name: verify-lia
description: LIA(입법 영향 분석) 웹 UI 를 실제 core 백엔드·로컬 Postgres 와 함께 띄워 사용자처럼 몰고 증거(스크린샷·DB 부작용)를 남긴다. web/ 이나 core/ 의 화면·API 동작을 바꾼 뒤 "실제로 되는가"를 증명할 때 쓴다. E2E(모의 API)와 달리 진짜 core 와 DB 를 쓴다.
---

# verify-lia

사용자 개발 서버(core 8080, web 3000)와 겹치지 않게 **core 18080 + web 3300** 으로 띄운다. 스크립트는 레포 어디서든 Git Bash 로 실행한다.

## 유료 호출

core 는 기본으로 `--spring.ai.anthropic.api-key=verify-disabled --spring.ai.openai.api-key=verify-disabled` 로 뜬다 — 질문·분석(`/ask`, `POST /api/v1/analyses`)이 실제 Anthropic·OpenAI 를 부르지 못하고 실패한다. 이 경로를 증명해야 하면 **매번 사용자 승인을 받은 뒤** `LIA_VERIFY_PAID=1` 로 launch 한다.

## Launch

```bash
bash .claude/skills/verify-lia/scripts/launch.sh
```

- 하는 일: db(`docker compose up -d --wait db`, 이미 떠 있으면 건드리지 않음) → JDK 21 로 `core` bootJar → `java -jar --server.port=18080` → `/api/v1/data-status` 200 대기 → `LIA_API_ORIGIN=http://localhost:18080 pnpm exec next dev -p 3300` → `/laws` 200 대기.
- 준비 완료 표시: 마지막 줄 `READY core=http://localhost:18080 web=http://localhost:3300`.
- 포트는 `CORE_PORT`·`WEB_PORT` 로 바꾼다. 상태(PID·포트·HEAD·로그)는 `.verify/run/`.
- 데이터는 로컬 Postgres 에 이미 적재된 것을 쓴다(법령 버전 1400여 건). 빈 DB 면 Flyway 가 스키마만 만들고 화면은 빈 목록이 된다 — 적재는 유료 임베딩이 섞여 있어 이 skill 범위 밖이다(`docs/backend/ops-manual.md` §3).
- 사용자가 `web/` 에서 `next dev` 를 돌리는 중이면 같은 `.next` 를 두 dev 서버가 쓰게 되어 launch 가 멈춘다. 사용자에게 묻는다.

## Doctor

```bash
bash .claude/skills/verify-lia/scripts/doctor.sh
```

읽기 전용. core 프로세스·포트 소유·health UP·법령 데이터·web→core 프록시·**launch 이후 HEAD 변경 없음**·유료 차단 여부를 본다. 이상하면 먼저 돌린다. HEAD 가 바뀌었으면 core 가 옛 코드다 — cleanup 후 다시 launch.

## Drive

```bash
node .claude/skills/verify-lia/scripts/drive.mjs <home|laws|law-detail|info|ask>
```

Playwright(`web/node_modules/@playwright/test`)로 headless Chromium 을 띄워 여정 하나를 몬다. 기대값은 하드코딩하지 않고 **같은 순간의 core API** 에서 읽는다(법령 목록이 날짜에 따라 바뀐다). 핸들은 ARIA 이름이다(`region "곧 시행되는 법령"`, `heading level 1`, `link "3개월"`, `region /^바뀐 조문/`). 여정별 상세는 `features/`.

새 여정은 `drive.mjs` 의 `journeys` 에 함수 하나로 더한다 — `shot(name, note)` 로 화면, `steps.push` 로 부작용, `sql(query)` 로 DB 를 확인한다.

## Evidence

- 위치: `.verify/evidence/<시각>-<여정>/` — `N-<단계>.png`(전체 페이지), `steps.json`(단계·URL·메모·`consoleErrors`·`failure`). `.gitignore` 에 있다.
- 끝줄 `PASS|FAIL <여정> — evidence <경로>`, 종료 코드 0/1.
- 증명 기준: 사용자 경로(클릭·입력)로 도달한다, 테스트용 엔드포인트로 상태를 만들지 않는다. 화면과 함께 부작용을 확인한다(예: 상세를 열면 `law_views_daily.views` +1). `consoleErrors` 가 비어 있지 않으면 PASS 여도 보고한다.

## Cleanup

```bash
bash .claude/skills/verify-lia/scripts/cleanup.sh
```

`.verify/run/*.winpid` 로 기록한 프로세스 트리만 `taskkill /T` 로 내린다(이름으로 죽이지 않는다). db 는 launch 가 띄웠을 때만 멈춘다. `.verify/evidence/` 는 지우지 않는다.

## Helpers

| 스크립트 | 용도 |
|---|---|
| `scripts/launch.sh` | 위 Launch |
| `scripts/doctor.sh` | 위 Doctor, 실패 시 종료 코드 1 |
| `scripts/drive.mjs <여정>` | 위 Drive |
| `scripts/cleanup.sh` | 위 Cleanup |
