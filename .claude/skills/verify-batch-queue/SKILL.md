---
name: verify-batch-queue
description: 배치 작업 큐(TaskQueue·JobLock·IngestJob 의 drain/workLoop·IngestJobRunner)의 동시성 성질을 TLA+ 모델 검사(TLC)로 확인한다. 이 파일들의 가져가기·완료·실패·복구·잠금·워커 종료 순서를 바꿨거나, "같은 법령 중복 처리·재시도 한도·옛 작업자 덮어쓰기"가 걱정될 때 쓴다.
---

# verify-batch-queue

테스트는 누군가 떠올린 실행 순서만 본다. 이 검사는 아래 범위 안의 **모든** 실행 순서(워커 끼어들기·프로세스 죽음·잠금 경합)를 본다.

## 성질 — 한 줄씩

| 불변식 | 지켜야 할 것 | 깨지면 |
|---|---|---|
| `SameLawExclusiveInRun` | 한 실행 안에서 같은 법령은 한 워커만 처리한다 | 같은 법령 동기화·요약이 겹쳐 쓰기 경합·유료 호출 중복 |
| `OnceAttemptPerRun` | 한 작업은 한 실행에서 한 번만 시도된다 | 실패 작업을 같은 실행이 곧바로 다시 잡아 한도를 한 번에 소진 |
| `AttemptsBounded` · `ReadyBelowLimit` | 시도는 `MAX_ATTEMPTS` 를 넘지 않고, 한도에 닿으면 READY 로 남지 않는다(DEAD) | 영구 실패 작업을 매일 다시 시도 — 유료 호출 반복 |
| `OwnerKeepsTask` | 잠금을 쥔 실행이 처리 중인 작업을 옛 실행의 늦은 완료·실패가 덮지 못한다 | 처리 중인 작업이 DONE/READY 로 바뀌어 결과 유실·중복 처리 |
| `SameLawExclusive` | 실행이 달라도 같은 법령은 한 워커만 처리한다 | 위와 같음 — **지금 코드는 깨진다(F1)** |

## 실행

```bash
bash .claude/skills/verify-batch-queue/scripts/check.sh            # 약 2분
bash .claude/skills/verify-batch-queue/scripts/check.sh --mutants  # 약 10초
```

- 도구: TLA+ TLC `tla2tools.jar` **v1.7.4**, `~/.cache/tla/tla2tools-1.7.4.jar`(레포에 넣지 않는다). 없으면 스크립트가 받는 명령을 알려 주고 멈춘다 — 받기 전에 사용자 승인을 받는다. JDK 11+ 필요(없으면 `~/.jdks/corretto-21*`).
- 결과·반례: `.verify/tla/<검사 이름>/tlc.out`(gitignore).
- 종료 코드 0 = 아래 기대와 모두 같음.

| 줄 | 기대 | 뜻 |
|---|---|---|
| `코드 앵커 전부 있음` | ok | 모델이 기대는 코드 조각(`anchors.tsv`)이 그대로 있다 |
| `current` | 통과 | 지금 코드 모델이 `SameLawExclusive` 를 뺀 모든 불변식을 지킨다 |
| `f1-cross-run-law` | 깨짐(기대대로) | 알려진 발견 F1 이 아직 있다 |
| `f1-without-timeout` | 통과 | F1 은 워커 종료 시간 초과 경로에서만 생긴다 |
| `--mutants` 4줄 | 깨짐(기대대로) | 장치(소유권·실행당 1회·busy·한도)를 하나씩 빼면 해당 불변식이 실제로 깨진다 — 검사가 실패할 수 있다는 증거 |

반례를 읽을 때는 pstack `/statechart` skill 로 `tlc.out` 을 연다 — 위반까지의 최단 경로를 평이한 말로, 통과면 상태 전이도를 보여 준다.

## 이 skill 을 써야 할 때

아래 파일의 해당 부분을 바꾼 변경이면 돌린다. 앵커 검사가 바뀐 줄을 잡지만, 앵커에 없는 순서 변경(예: `busy.add` 를 `synchronized` 밖으로 옮김)은 잡지 못하므로 diff 를 직접 대조한다.

| 파일 | 모델 단계 |
|---|---|
| `core/src/main/java/com/lia/core/ingest/task/TaskQueue.java` — `claim` · `complete` · `fail` · `recoverAbandoned` · `MAX_ATTEMPTS` | `Claim` · `Complete` · `Fail` · `Recover` |
| `core/src/main/java/com/lia/core/ingest/job/IngestJob.java` — `execute`(복구 호출) · `drain` · `awaitTermination` · `workLoop` | `Recover` · `DrainDone` · `Abort` · `AbortDone` · `Quit` · `Die` |
| `core/src/main/java/com/lia/core/ingest/job/JobLock.java` | `Acquire` · `Crash`(커넥션과 함께 풀림) |
| `core/src/main/java/com/lia/core/ingest/job/IngestJobRunner.java` — `execute` 의 잠금·해제 | `Acquire` · `Skip` · `Unlock` |
| `core/src/main/java/com/lia/core/LiaCoreApplication.java` — `main` 의 `System.exit` | `Exit` |

**동기화 커밋: `2c25a090228bf890be9cca76d111575fdc8dcc01` (2026-12-01).** 위 파일이 이 커밋 이후 바뀌었으면(`git diff 2c25a09 -- <파일>`) 모델이 아직 코드를 설명하는지 확인한다. 확인한 뒤에만 이 줄의 커밋을 새 HEAD 로 올린다.

## 실패를 읽는 법

- **`STALE <플래그>`** — 코드 조각이 바뀌었다. 의도한 변경이면 모델 갱신(아래), 실수면 코드를 되돌린다. 장치를 뺀 변경(예: 소유권 조건 삭제)의 결과는 `--mutants` 의 해당 줄이 이미 보여 준다 — 그 불변식이 깨지는 반례가 곧 이 변경이 만드는 버그다.
- **`current` 가 깨짐** — 새 실행 순서 버그거나 모델을 잘못 고친 것이다. `tlc.out` 의 반례를 `/statechart` 로 읽고, 각 단계를 위 표의 코드 위치에 대어 본다. 코드에서 그 순서가 실제로 가능하면 버그(사용자에게 보고, 성질·모델을 약하게 고쳐 통과시키지 않는다), 코드에선 불가능한 순서면 모델 오류다.
- **`f1-cross-run-law` 가 통과로 바뀜** — F1 이 고쳐졌거나 모델이 그 경로를 잃었다. 코드 변경으로 고쳤다면 `check.sh` 의 F1 두 줄을 `current` 의 불변식 목록(`SAFETY`)에 `SameLawExclusive` 를 더하는 것으로 바꾸고 아래 발견 목록을 지운다.
- **`TLC 가 끝나지 않음`** — 문법·타입 오류. `tlc.out` 위쪽을 본다.

## 모델 갱신

`model/BatchQueue.tla` 의 각 동작 위 주석이 대응 코드다. 한 동작 = 코드의 한 SQL 문장 또는 `claimLock` 안 한 덩어리 — 코드에서 원자적이지 않은 것을 한 동작으로 합치지 않는다. 장치를 더하면 플래그를 만들고(`CONSTANTS`), `check.sh` 의 기본 플래그·`--mutants` 에 빼는 변형을 하나 더하고, `anchors.tsv` 에 그 코드 조각과 나와야 하는 횟수를 적는다. 갱신 뒤 `check.sh` 와 `--mutants` 가 모두 기대대로인지 보고 동기화 커밋을 올린다.

## 범위·가정

- 크기: 프로세스 2(실행 2), 워커 2, 작업 3(법령 2 — 한 법령에 종류 둘), `MaxAttempts` 2(코드는 3 — 한도 논리는 같고 상태 수를 줄인다). 이 크기에서 모든 순서를 본다.
- 가정: SQL 한 문장은 원자적이고 `FOR UPDATE SKIP LOCKED` 는 한 행을 한 문장에만 준다(PostgreSQL). advisory lock 은 커넥션이 끊기면 풀린다. 각 실행의 runId 는 서로 다르다.
- 빠진 것: 핸들러 내부(동기화·색인·요약의 DB 쓰기), `enqueue` 중복 방지, `requeueDead`·`purgeDoneBefore`, 종료 신호(`requestStop`), `ingest_runs`(`closeAbandoned`), 알림 단계, 시간(30초·50초는 "기다리다 포기할 수 있다"로만).

## 발견

**F1 — 다른 실행이 같은 법령을 동시에 처리할 수 있다.** 반례(`f1-cross-run-law`, 11단계):

1. 실행 A 가 잠금을 잡고 복구한 뒤 워커 둘을 띄운다.
2. 워커 1 이 DB 오류로 `workLoop` 밖으로 죽는다.
3. 메인 스레드가 그 실패를 받아 `aborted` 를 세우기 전에 워커 2 가 법령 l1 작업을 가져간다.
4. `drain` 이 `aborted = true` · `shutdownNow` 후 `awaitTermination` 30초를 기다리지만, 워커 2 의 핸들러(HTTP·LLM 호출)는 끝나지 않는다 — 기다림을 포기한다.
5. `IngestJobRunner` 가 잠금을 푼다. 프로세스는 아직 `System.exit` 전이라 워커 2 가 살아 있다.
6. 실행 B(다음 정기 실행·수동 `lia` 명령)가 잠금을 잡고 `recoverAbandoned` 로 그 작업을 RUNNING → READY 로 돌린 뒤 같은 법령 작업을 가져간다 — 워커 2 와 동시에 l1 을 처리한다.

소유권 조건 덕에 워커 2 의 늦은 완료는 큐 상태를 덮지 못하지만(`OwnerKeepsTask` 통과), 핸들러의 DB 쓰기·유료 호출은 겹친다. 창은 "A 의 잠금 해제 ~ A 의 프로세스 종료" 사이로 좁다. 고치지 않았다 — 고칠지는 사용자가 정한다.
