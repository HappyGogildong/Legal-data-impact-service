---
title: "001 · 배치 작업 큐 모델 검사 (TLA+)"
status: Done
date: 2026-12-01
tags: [verification, formal-verification, tla, concurrency, batch]
related:
  - "troubleshooting/011-batch-queue-cross-run-same-law.md"
  - "backend/concurrency-and-reliability.md"
  - "adr/decision-log.md"
---

# 001 · 배치 작업 큐 모델 검사 (TLA+)

| | |
|---|---|
| 대상 | `TaskQueue.java`(claim·complete·fail·recoverAbandoned) · `IngestJob.java`(execute·drain·workLoop) · `JobLock.java` · `IngestJobRunner.java` · `LiaCoreApplication.java`(System.exit) — `core/src/main/java/com/lia/core/` 아래 |
| 코드 시점 | `2c25a09` (2026-12-01) |
| 도구 | TLA+ TLC `tla2tools.jar` v1.7.4 · JDK 21 |
| 결과 | 성질 5개 중 4개 통과, 1개 위반([[011-batch-queue-cross-run-same-law\|011]]) |
| 재실행 | `bash .claude/skills/verify-batch-queue/scripts/check.sh`(상시) · `bash tools/repro/011-batch-queue-cross-run/run.sh`(이 기록 고정본) |

## 1. 대상을 고른 이유

후보를 "깨지면 피해가 크고, 테스트로 그 경우를 만들기 어려운가"로 비교했다.

| 후보 | 깨지면 | 테스트로 닿기 | 판단 |
|---|---|---|---|
| **배치 작업 큐** | 같은 법령 중복 처리(DB 쓰기 경합·유료 요약 중복), 작업 유실, 무한 재시도 | 어렵다 — 워커 끼어들기 + 프로세스 죽음 + 잠금 경합의 조합 | **선택** |
| 배포 순서(`cd-deploy.sh`) | 옛 빌드가 새 버전을 덮음 | 어렵다 — flock 비 FIFO + 동시 실행 | 다음 후보 |
| 그라운딩·인용 검증 | 근거 없는 답 | 평가셋·단위 테스트가 이미 닿는다 | 제외 |

배치 큐는 워커 여럿이 같은 DB 큐를 나눠 쓰고, 죽은 실행의 흔적을 다음 실행이 복구하며, 재시도·격리(DEAD) 상태가 엮여 있다. Testcontainers 테스트는 각 SQL 문장의 결과를 보지만, "워커 1 이 죽는 순간 워커 2 가 가져가고 그사이 다른 프로세스가 잠금을 잡는" 같은 순서는 만들지 못한다.

## 2. 도구를 고른 이유

질문이 "사건이 나쁜 순서로 일어날 수 있는가"다 — 함수 하나의 입력 공간이 아니라 여러 주체의 끼어들기다.

| 도구 | 맞는 질문 | 판단 |
|---|---|---|
| **TLA+ 모델 검사(TLC)** | 유한 범위의 모든 실행 순서 | **선택** — 설계 수준 순서 문제, JDK 만으로 돈다 |
| 증명(Coq·Isabelle 등) | 모든 크기에서 성립 | 과하다 — 범위 한정으로 충분한 질문 |
| 코드 수준 검증기(JBMC 등) | 한 함수의 모든 입력 | 순서는 SQL·프로세스 경계에 있어 코드 하나로 안 잡힌다 |
| 동시성 스트레스 테스트 | 운 좋게 걸린 순서 | 재현성이 없다 |

## 3. 모델이 코드를 따르게 한 방법

- **한 동작 = 코드에서 원자적인 한 덩어리.** SQL 한 문장(`claim` 의 CTE, `complete`, `fail`, `recoverAbandoned`) 또는 `synchronized (claimLock)` 블록. 코드에서 원자적이지 않은 것을 합치지 않는다 — 그래서 "워커 실패 → 메인 스레드가 `aborted` 를 세우기 전" 같은 틈이 모델에 남는다.
- **동작마다 대응 코드를 주석으로.** `model/BatchQueue.tla` 의 각 동작 위에 파일·메서드·SQL 조건.
- **장치는 플래그로.** 소유권 조건(`OwnershipFence`), 실행당 1회(`OncePerRun`), 처리 중 법령 제외(`BusyLaws`), 시도 한도(`RetryLimit`), 워커 종료 대기 포기(`DrainTimeout`). TRUE = 지금 코드.
- **낡음 감지 — 코드 앵커.** 모델이 기대는 코드 조각 17개와 나와야 하는 횟수(`anchors.tsv`). 검사 전에 먼저 보고, 하나라도 다르면 `STALE` 로 실패한다.
- **동기화 커밋.** skill 에 "모델이 코드를 설명한다고 마지막으로 확인한 커밋"을 적고, 대상 파일이 그 뒤 바뀌면 다시 확인한다.

## 4. 성질과 결과

범위: 프로세스 2(실행 2) · 워커 2 · 작업 3(법령 2 — 한 법령에 종류 둘) · `MaxAttempts` 2(코드 3). 이 범위의 모든 순서를 검사했다.

| 성질 | 한 줄 | 깨지면 | 결과 |
|---|---|---|---|
| `SameLawExclusiveInRun` | 한 실행 안에서 같은 법령은 한 워커만 처리한다 | DB 쓰기 경합·유료 호출 중복 | ✅ 통과 |
| `OnceAttemptPerRun` | 한 작업은 한 실행에서 한 번만 시도된다 | 실패 작업을 곧바로 다시 잡아 한도를 한 번에 소진 | ✅ 통과 |
| `AttemptsBounded` · `ReadyBelowLimit` | 시도는 한도를 넘지 않고, 한도에 닿으면 DEAD | 영구 실패 작업을 매일 재시도 — 유료 호출 반복 | ✅ 통과 |
| `OwnerKeepsTask` | 옛 실행의 늦은 완료·실패가 지금 실행이 처리 중인 작업을 덮지 못한다 | 처리 중 작업이 DONE/READY 로 바뀌어 결과 유실·중복 | ✅ 통과 |
| `SameLawExclusive` | 실행이 달라도 같은 법령은 한 워커만 처리한다 | 위와 같음 | ❌ **위반** — 반례 11단계 |

| 검사 | 상태 수 |
|---|---|
| 지금 코드 — 위 4행(`SameLawExclusive` 제외) | 10,537,224, 통과 |
| 지금 코드 — `SameLawExclusive` | 반례 발견(11단계) |
| 대조 — `DrainTimeout = FALSE` 에서 `SameLawExclusive` | 8,944,360, 통과 |

세 검사를 묶은 `check.sh` 한 번이 약 1분 40초, 재현 고정본(위 표 둘째·셋째 줄)이 약 40초 걸렸다.

위반의 반례와 원인·해결 방안은 [[011-batch-queue-cross-run-same-law|011]]. 대조 실행이 통과하므로 원인은 "워커 종료 대기(30초)를 포기한 뒤 잠금을 푸는 경로" 하나로 좁혀진다.

## 5. 검사가 실패할 수 있다는 증거

통과만 본 검사는 아무것도 증명하지 않는다. 두 가지로 확인했다.

**장치를 뺀 변형(`check.sh --mutants`)** — 장치 하나를 끄면 그 장치가 지키는 성질이 깨져야 한다.

| 변형 | 깨져야 할 성질 | 결과 |
|---|---|---|
| 소유권 조건 제거(`OwnershipFence = FALSE`) | `OwnerKeepsTask` | ✅ 깨짐 |
| 실행당 1회 조건 제거(`OncePerRun = FALSE`) | `OnceAttemptPerRun` | ✅ 깨짐 |
| 처리 중 법령 제외 제거(`BusyLaws = FALSE`) | `SameLawExclusiveInRun` | ✅ 깨짐 |
| 시도 한도 제거(`RetryLimit = FALSE`) | `ReadyBelowLimit` | ✅ 깨짐 |

**실제 코드를 깨뜨린 실행** — skill 을 처음 쓰는 사람처럼 따라 했다.

| 깨뜨린 코드 | 1차 결과 | 조치 | 2차 결과 |
|---|---|---|---|
| `complete` 의 `AND status = 'RUNNING' AND last_attempt_run = :runId` 삭제 | ❌ **놓침** — 같은 조각이 `fail` 에도 있어 검색이 여전히 맞았다 | 앵커에 "나와야 하는 횟수"를 더함(2회) | ✅ `STALE OwnershipFence — 2번 있어야 하는데 1번` |
| `workLoop` 의 `busy.add(task.lawId());` 삭제 | — | — | ✅ `STALE BusyLaws — 1번 있어야 하는데 0번` |

되돌린 뒤 모든 검사가 기대대로(앵커 ok · 지금 코드 통과 · 위반 1건 유지 · 대조 통과 · 변형 4개 깨짐).

1차에서 놓친 것이 이 과정의 핵심이다. 앵커를 "있다/없다"로만 보면 같은 조각이 여러 곳에 있을 때 한 곳의 삭제를 못 잡는다. 검사를 직접 깨 보지 않았다면 그대로 넘겼을 결함이다. 이어서 앵커 파일의 줄바꿈(CRLF) 때문에 횟수 비교가 `2번 ≠ 2번` 으로 어긋나는 문제도 같은 실행에서 드러나 고쳤다.

## 6. 사람과 AI 의 역할

| 결정·작업 | 누가 |
|---|---|
| 형식 검증 skill 을 만들지, 돌려서 확인할지 | 사용자 |
| 검사 도구(`tla2tools.jar`) 다운로드 승인 | 사용자 |
| 대상 후보 비교·선정, 성질 정의, 모델 작성, 코드 앵커 설계 | AI(Claude Code) |
| 변형·코드 파괴 실행, 놓친 경우의 원인 분석·수정 | AI |
| 반례를 코드의 말로 풀이, 가설 판정 | AI |
| 버전 표기(구간 + PR), 재현 스크립트 위치(`tools/repro/`), 이 기록의 위치(`docs/verification/`) | 사용자(AI 가 안과 트레이드오프 제시) |
| 위반을 고칠지·방식 | 사용자(미정) |

AI 의 결과를 그대로 받지 않고 검증한 지점: 반례를 실제 코드 경로(`IngestJob.drain` 의 `finally` → `IngestJobRunner.execute` 의 `finally` → `LiaCoreApplication.main` 의 `System.exit`)에 하나씩 대어 가능한 순서인지 확인했고, 검사 자체를 깨뜨려 실패하는지 봤다.

## 7. 범위·가정·재실행

- **보장:** 위 범위(프로세스 2 · 워커 2 · 작업 3)의 모든 실행 순서. 더 큰 크기는 보지 않았다 — 위반 반례는 이 크기에서 이미 나오고, 통과한 성질은 크기에 따라 새 메커니즘이 생기지 않는 구조(행 단위 잠금·실행별 토큰)라 판단했다.
- **가정:** SQL 한 문장은 원자적, `FOR UPDATE SKIP LOCKED` 는 한 행을 한 문장에만 준다, advisory lock 은 커넥션이 끊기면 풀린다, runId 는 실행마다 다르다.
- **빠진 것:** 핸들러 내부 DB 쓰기, `enqueue` 중복 방지, `requeueDead`·`purgeDoneBefore`, 종료 신호(`requestStop`), `ingest_runs`, 알림 단계, 실제 시간(30초·50초는 "기다리다 포기할 수 있다"로만).
- **재실행:** 상시 `bash .claude/skills/verify-batch-queue/scripts/check.sh`(약 2분) · 변형 `--mutants`(약 10초) · 이 기록 고정본 `bash tools/repro/011-batch-queue-cross-run/run.sh`(약 1분). 결과 파일은 `.verify/`(gitignore).
