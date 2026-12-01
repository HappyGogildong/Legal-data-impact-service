# 011 재현 — 다른 실행이 같은 법령을 동시에 처리

사례: [`docs/troubleshooting/011-batch-queue-cross-run-same-law.md`](../../../docs/troubleshooting/011-batch-queue-cross-run-same-law.md)

```bash
bash tools/repro/011-batch-queue-cross-run/run.sh   # 약 1분
```

| 검사 | 기대 | 뜻 |
|---|---|---|
| `with-timeout` | 깨짐, 반례 11단계(`Acquire → Recover → Die → Claim → Abort → AbortDone → Unlock → Acquire → Recover → Claim`) | 지금 코드에서 두 실행이 같은 법령을 동시에 처리하는 순서가 있다 |
| `without-timeout` | 통과(약 894만 상태) | 워커 종료 대기를 포기하지 않으면(`DrainTimeout = FALSE`) 그런 순서가 없다 — 원인이 시간 초과 경로다 |

- 파일: `BatchQueue.tla` 는 `.claude/skills/verify-batch-queue/model/BatchQueue.tla` 를 커밋 `032c9ba` 시점 그대로 복사한 고정본이다. skill 쪽은 코드와 함께 바뀌므로 이 사례는 이 사본으로 재현한다.
- 모델이 설명하는 코드: `2c25a09` 의 `TaskQueue.java` · `IngestJob.java` · `JobLock.java` · `IngestJobRunner.java` · `LiaCoreApplication.java`.
- 도구: TLA+ TLC `tla2tools.jar` v1.7.4(`~/.cache/tla/tla2tools-1.7.4.jar`, 없으면 스크립트가 받는 명령을 알려 준다) · JDK 11+.
- 크기: 프로세스 2 · 워커 2 · 작업 3(법령 2) · `MaxAttempts` 2.
- 결과 파일: `.verify/repro/011/<검사>/tlc.out`(gitignore).
