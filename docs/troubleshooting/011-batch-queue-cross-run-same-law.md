---
title: "011 · 다른 배치 실행이 같은 법령을 동시에 처리할 수 있다"
status: Open
date: 2026-12-01
tags: [troubleshooting, concurrency, batch, formal-verification, tla]
---

# 011 · 다른 배치 실행이 같은 법령을 동시에 처리할 수 있다

| | |
|---|---|
| 유형 | 동시성 · 배치 |
| 영향 버전 | 도입 `251bea7`(2026-10-19, "배치 종료 신호 대기 + 워커 종료 대기", #40) → main 반영 `c5fa251`(PR #42, 2026-10-21) ~ 확인 `2c25a09`(2026-12-01) · **미수정**. 운영 이미지 태그 = 커밋 SHA |
| 발견 | 2026-12-01, TLA+ 모델 검사(운영 관측 아님) |
| 관련 | 검증 기록 [[001-batch-queue-model-check\|verification/001]] · D62 · 파일 `core/src/main/java/com/lia/core/ingest/task/TaskQueue.java` · `ingest/job/IngestJob.java` · `ingest/job/JobLock.java` · `ingest/job/IngestJobRunner.java` · 재현 `tools/repro/011-batch-queue-cross-run/` · skill `.claude/skills/verify-batch-queue/` |

## 1. 문제 정의

배치는 같은 법령의 작업을 동시에 하나만 처리해야 한다 — 같은 법령 동기화·색인·요약이 겹치면 DB 쓰기가 경합하고 유료 호출(요약·임베딩)이 중복된다. 한 실행 안에서는 `busy`(처리 중 법령 집합)가, 실행 사이에서는 advisory lock(`JobLock`)이 이를 막는다고 가정했다.

모델 검사에서 이 가정이 깨지는 순서가 나왔다. 운영에서 관측된 적은 없다 — 조건이 겹쳐야 하는 좁은 창이라 테스트·운영 로그로는 드러나기 어렵다.

## 2. 가설

실행 사이 배타성을 깰 수 있는 후보:

1. **잠금 해제 뒤 살아 남은 워커** — `drain` 이 워커를 기다리다 포기하면 잠금이 풀린 뒤에도 워커가 핸들러를 돌린다.
2. **프로세스 비정상 종료** — SIGKILL 로 커넥션이 끊겨 잠금이 풀린 뒤 워커가 남는다.
3. **복구의 소유권 무시** — `recoverAbandoned` 가 살아 있는 실행의 RUNNING 작업까지 READY 로 돌린다.

## 3. 메트릭/실측 기반 원인 확인 (근거)

배치 큐의 실행 순서를 TLA+ 로 모델링하고 TLC 로 모든 순서를 검사했다(프로세스 2 · 워커 2 · 작업 3(법령 2) · 시도 한도 2). 모델의 한 단계 = 코드의 한 SQL 문장 또는 `claimLock` 안 한 덩어리.

재현: `bash tools/repro/011-batch-queue-cross-run/run.sh`

| 검사 | 결과 |
|---|---|
| 지금 코드, `SameLawExclusive`(실행이 달라도 같은 법령은 한 워커) | **깨짐** — 반례 11단계 |
| 워커 종료 대기를 포기하지 않는 변형(`DrainTimeout = FALSE`) | 통과(약 894만 상태) |
| 지금 코드, 한 실행 안 배타성·실행당 1회 시도·시도 한도·옛 작업자 덮어쓰기 금지 | 통과(약 1,054만 상태) |

반례(코드의 말로):

1. 실행 A 가 잠금을 잡고(`JobLock.tryAcquire`) 복구(`recoverAbandoned`) 뒤 워커 둘을 띄운다.
2. 워커 1 이 DB 오류로 `workLoop` 밖으로 죽는다.
3. 메인 스레드가 그 실패를 받아 `aborted` 를 세우기 전에 워커 2 가 법령 l1 작업을 가져간다.
4. `drain` 의 `finally` 가 `aborted = true` · `shutdownNow` 후 `awaitTermination(WORKER_TERMINATION_TIMEOUT = 30초)` 을 기다리지만, 워커 2 의 핸들러(HTTP·LLM 호출)는 인터럽트로 끝나지 않는다 — 기다림을 포기한다.
5. `IngestJobRunner.execute` 의 `finally` 가 잠금을 푼다. `System.exit` 전이라 워커 2 가 살아 있다.
6. 실행 B 가 잠금을 잡고 `recoverAbandoned` 로 워커 2 의 작업(RUNNING)을 READY 로 돌린 뒤, 같은 법령 작업을 가져간다 — 워커 2 와 B 의 워커가 동시에 l1 을 처리한다.

가설 판정:

- 1 — **확인.** 시간 초과 경로를 빼면 위반이 사라진다.
- 2 — 아님. SIGKILL 은 워커도 함께 죽인다(모델 `Crash`).
- 3 — 원인이 아니라 결과. 복구는 "잠금을 잡았으면 RUNNING 은 모두 죽은 실행의 것"을 전제하는데(`IngestJob.execute` 주석), 1 이 그 전제를 깬다.

옛 워커 2 의 늦은 완료·실패는 소유권 조건(`status = 'RUNNING' AND last_attempt_run = :runId`) 때문에 큐 상태를 덮지 못한다(`OwnerKeepsTask` 통과). 겹치는 것은 핸들러의 DB 쓰기와 유료 호출이다.

창의 크기: 실행 A 의 잠금 해제 ~ 프로세스 종료 사이. 실행 B 가 그 사이에 시작해야 한다(다음 정기 실행이 아니라면 수동 `lia` 명령이 겹칠 때).

## 4. 해결 방안 비교

| 안 | 방법 | 장점 | 단점 |
|---|---|---|---|
| A | 워커가 남아 있으면 잠금을 풀지 않는다 — 시간 초과 뒤 `System.exit` 으로 프로세스째 끝내 커넥션과 함께 잠금이 풀리게 | 창이 사라진다. 변경이 `IngestJobRunner` 한 곳 | 실행 기록(`runs.finish`)이 남지 않을 수 있다 — 다음 실행이 `closeAbandoned` 로 닫는다 |
| B | 복구가 "살아 있는 실행"의 작업은 건드리지 않게 — 실행별 하트비트·임대 시간 | 프로세스 여럿을 허용하는 구조로 확장 가능 | 스키마·시간 설정이 늘고 시계에 기댄다 |
| C | 핸들러를 인터럽트 가능하게(HTTP·LLM 호출 타임아웃 < 30초) | 남는 워커 자체를 줄인다 | 요약(Opus)은 30초를 넘기도 해 보장이 안 된다 |
| D | 두고 본다 — 창이 좁고 운영 관측 없음 | 변경 없음 | 중복 유료 호출 가능성이 남는다 |

## 5. 최종 적용·검증

미정 — 고칠지와 방식은 결정이 필요하다. 고치면:

- 모델의 해당 동작(`Unlock`·`AbortDone`)을 바꾼 코드에 맞춰 고치고 `bash .claude/skills/verify-batch-queue/scripts/check.sh` 로 `SameLawExclusive` 가 통과하는지 확인한다(skill 의 F1 기대값을 통과로 바꾼다).
- 이 문서의 상태를 Resolved 로, 영향 버전에 수정 커밋을 적는다.
