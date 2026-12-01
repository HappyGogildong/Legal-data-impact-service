---------------------------- MODULE BatchQueue ----------------------------
(***************************************************************************)
(* 배치 작업 큐(D62)의 실행 순서 모델. 한 단계 = 코드에서 한 SQL 문장 또는 *)
(* claimLock 안의 한 블록. 각 단계 위의 주석이 대응 코드다.                *)
(*   TaskQueue.java   core/src/main/java/com/lia/core/ingest/task/         *)
(*   IngestJob.java · JobLock.java · IngestJobRunner.java                  *)
(*                    core/src/main/java/com/lia/core/ingest/job/          *)
(* 플래그가 TRUE 면 지금 코드, FALSE 면 그 장치를 뺀 변형(검사가 실패할 수  *)
(* 있음을 보이는 데 쓴다).                                                 *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,          \* 배치 프로세스(ingest 컨테이너 1회 실행) — 각자 실행 하나, runId 를 겸한다
  Workers,        \* IngestJob.drain 의 워커 스레드
  MaxAttempts,    \* TaskQueue.MAX_ATTEMPTS
  OwnershipFence, \* complete·fail 의 WHERE status = 'RUNNING' AND last_attempt_run = :runId
  OncePerRun,     \* claim 의 last_attempt_run IS DISTINCT FROM :runId
  BusyLaws,       \* claim 의 law_id <> ALL(:busy) + workLoop 의 busy.add (synchronized claimLock)
  RetryLimit,     \* fail·recoverAbandoned 의 attempts >= :max → DEAD
  DrainTimeout    \* drain 의 awaitTermination(WORKER_TERMINATION_TIMEOUT) — 기다리다 워커를 두고 끝난다

\* 같은 법령에 작업 종류가 둘(예: SYNC·SUMMARIZE) — busy 가 막아야 하는 경우를 만든다
Tasks == {"t1", "t2", "t3"}
LawOf == [t \in Tasks |-> IF t = "t3" THEN "l2" ELSE "l1"]
NONE == "none"

VARIABLES
  status,   \* ingest_tasks.status
  attempts, \* ingest_tasks.attempts
  lastRun,  \* ingest_tasks.last_attempt_run
  tries,    \* ingest_task_attempts 행 수 — (작업, 실행)별
  lock,     \* pg_try_advisory_lock(hashtext('lia-ingest-job')) 보유 프로세스
  pc,       \* 프로세스 단계
  wpc,      \* 워커 단계
  wtask,    \* 워커가 쥔 작업
  busy,     \* IngestJob.drain 의 busy(프로세스 메모리)
  aborted   \* IngestJob.drain 의 aborted

vars == <<status, attempts, lastRun, tries, lock, pc, wpc, wtask, busy, aborted>>

Init ==
  /\ status = [t \in Tasks |-> "READY"]
  /\ attempts = [t \in Tasks |-> 0]
  /\ lastRun = [t \in Tasks |-> NONE]
  /\ tries = [t \in Tasks |-> [p \in Procs |-> 0]]
  /\ lock = NONE
  /\ pc = [p \in Procs |-> "init"]
  /\ wpc = [p \in Procs |-> [w \in Workers |-> "off"]]
  /\ wtask = [p \in Procs |-> [w \in Workers |-> NONE]]
  /\ busy = [p \in Procs |-> {}]
  /\ aborted = [p \in Procs |-> FALSE]

Live(p) == pc[p] \notin {"init", "exited"}
InFlight(p) == {w \in Workers : wpc[p][w] = "handling"}
Claimable(p) ==
  {t \in Tasks : /\ status[t] = "READY"
                 /\ OncePerRun => lastRun[t] # p
                 /\ BusyLaws => LawOf[t] \notin busy[p]}
Owns(p, t) == ~OwnershipFence \/ (status[t] = "RUNNING" /\ lastRun[t] = p)
KillWorkers(p) ==
  /\ wpc' = [wpc EXCEPT ![p] = [w \in Workers |-> "dead"]]
  /\ busy' = [busy EXCEPT ![p] = {}]

\* IngestJobRunner.execute — JobLock.tryAcquire
Acquire(p) ==
  /\ pc[p] = "init" /\ lock = NONE
  /\ lock' = p /\ pc' = [pc EXCEPT ![p] = "locked"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, wpc, wtask, busy, aborted>>

\* 잠금 경합 — "이미 다른 실행이 진행 중 — 종료"
Skip(p) ==
  /\ pc[p] = "init" /\ lock # NONE
  /\ pc' = [pc EXCEPT ![p] = "exited"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, wpc, wtask, busy, aborted>>

\* IngestJob.execute — queue.recoverAbandoned() (한 문장), 이어 drain 이 워커를 띄운다
Recover(p) ==
  /\ pc[p] = "locked"
  /\ status' = [t \in Tasks |->
       IF status[t] = "RUNNING"
       THEN IF RetryLimit /\ attempts[t] >= MaxAttempts THEN "DEAD" ELSE "READY"
       ELSE status[t]]
  /\ pc' = [pc EXCEPT ![p] = "draining"]
  /\ wpc' = [wpc EXCEPT ![p] = [w \in Workers |-> "idle"]]
  /\ UNCHANGED <<attempts, lastRun, tries, lock, wtask, busy, aborted>>

\* IngestJob.workLoop — synchronized (claimLock) { queue.claim(...); busy.add(...) }
Claim(p, w, t) ==
  /\ pc[p] = "draining" /\ ~aborted[p] /\ wpc[p][w] = "idle"
  /\ t \in Claimable(p)
  /\ status' = [status EXCEPT ![t] = "RUNNING"]
  /\ attempts' = [attempts EXCEPT ![t] = @ + 1]
  /\ lastRun' = [lastRun EXCEPT ![t] = p]
  /\ tries' = [tries EXCEPT ![t][p] = @ + 1]
  /\ busy' = [busy EXCEPT ![p] = @ \cup {LawOf[t]}]
  /\ wpc' = [wpc EXCEPT ![p][w] = "handling"]
  /\ wtask' = [wtask EXCEPT ![p][w] = t]
  /\ UNCHANGED <<lock, pc, aborted>>

\* IngestJob.workLoop — while (!stopping && !aborted) / claimed.isEmpty() && inFlight == 0 → return
Quit(p, w) ==
  /\ Live(p) /\ wpc[p][w] = "idle"
  /\ aborted[p] \/ (Claimable(p) = {} /\ InFlight(p) = {})
  /\ wpc' = [wpc EXCEPT ![p][w] = "done"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, pc, wtask, busy, aborted>>

\* 핸들러 성공 → queue.complete(task, runId), finally busy.remove
Complete(p, w) ==
  LET t == wtask[p][w] IN
  /\ Live(p) /\ wpc[p][w] = "handling"
  /\ status' = IF Owns(p, t) THEN [status EXCEPT ![t] = "DONE"] ELSE status
  /\ busy' = [busy EXCEPT ![p] = @ \ {LawOf[t]}]
  /\ wpc' = [wpc EXCEPT ![p][w] = "idle"]
  /\ UNCHANGED <<attempts, lastRun, tries, lock, pc, wtask, aborted>>

\* 핸들러 예외(인터럽트 포함) → queue.fail(task, runId, permanent, e), finally busy.remove
Fail(p, w, permanent) ==
  LET t == wtask[p][w] IN
  /\ Live(p) /\ wpc[p][w] = "handling"
  /\ status' = IF Owns(p, t)
               THEN [status EXCEPT ![t] =
                       IF permanent \/ (RetryLimit /\ attempts[t] >= MaxAttempts) THEN "DEAD" ELSE "READY"]
               ELSE status
  /\ busy' = [busy EXCEPT ![p] = @ \ {LawOf[t]}]
  /\ wpc' = [wpc EXCEPT ![p][w] = "idle"]
  /\ UNCHANGED <<attempts, lastRun, tries, lock, pc, wtask, aborted>>

\* claim·complete·fail 이 DB 오류로 던져 workLoop 밖으로 나감 — 쥔 작업은 RUNNING 으로 남는다
Die(p, w) ==
  /\ pc[p] = "draining" /\ wpc[p][w] \in {"idle", "handling"}
  /\ busy' = IF wpc[p][w] = "handling" THEN [busy EXCEPT ![p] = @ \ {LawOf[wtask[p][w]]}] ELSE busy
  /\ wpc' = [wpc EXCEPT ![p][w] = "dead"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, pc, wtask, aborted>>

\* drain — completed.take().get() 이 모두 정상으로 돌아옴
DrainDone(p) ==
  /\ pc[p] = "draining" /\ \A w \in Workers : wpc[p][w] = "done"
  /\ pc' = [pc EXCEPT ![p] = "finishing"]
  /\ aborted' = [aborted EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, wpc, wtask, busy>>

\* drain — 워커 실패(ExecutionException) → finally: aborted = true, shutdownNow
Abort(p) ==
  /\ pc[p] = "draining" /\ \E w \in Workers : wpc[p][w] = "dead"
  /\ pc' = [pc EXCEPT ![p] = "aborting"]
  /\ aborted' = [aborted EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, wpc, wtask, busy>>

\* drain — awaitTermination: 워커가 모두 끝남, 또는 제한 시간이 지나 남은 워커를 두고 끝냄
AbortDone(p) ==
  /\ pc[p] = "aborting"
  /\ InFlight(p) = {} \/ DrainTimeout
  /\ pc' = [pc EXCEPT ![p] = "finishing"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, wpc, wtask, busy, aborted>>

\* IngestJobRunner.execute finally — unlock(lock)
Unlock(p) ==
  /\ pc[p] = "finishing"
  /\ lock' = NONE /\ pc' = [pc EXCEPT ![p] = "unlocked"]
  /\ UNCHANGED <<status, attempts, lastRun, tries, wpc, wtask, busy, aborted>>

\* LiaCoreApplication.main — System.exit: 남은 워커 스레드도 함께 끝난다
Exit(p) ==
  /\ pc[p] = "unlocked"
  /\ pc' = [pc EXCEPT ![p] = "exited"]
  /\ KillWorkers(p)
  /\ UNCHANGED <<status, attempts, lastRun, tries, lock, wtask, aborted>>

\* SIGKILL·OOM — 커넥션이 끊겨 advisory lock 도 풀린다
Crash(p) ==
  /\ Live(p)
  /\ pc' = [pc EXCEPT ![p] = "exited"]
  /\ lock' = IF lock = p THEN NONE ELSE lock
  /\ KillWorkers(p)
  /\ UNCHANGED <<status, attempts, lastRun, tries, wtask, aborted>>

Next ==
  \E p \in Procs :
    \/ Acquire(p) \/ Skip(p) \/ Recover(p)
    \/ DrainDone(p) \/ Abort(p) \/ AbortDone(p) \/ Unlock(p) \/ Exit(p) \/ Crash(p)
    \/ \E w \in Workers :
         \/ Quit(p, w) \/ Complete(p, w) \/ Die(p, w)
         \/ \E permanent \in BOOLEAN : Fail(p, w, permanent)
         \/ \E t \in Tasks : Claim(p, w, t)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
Handling == {<<p, w>> \in Procs \X Workers : wpc[p][w] = "handling"}

TypeOK ==
  /\ status \in [Tasks -> {"READY", "RUNNING", "DONE", "DEAD"}]
  /\ attempts \in [Tasks -> Nat]
  /\ lock \in Procs \cup {NONE}

\* 같은 실행 안에서 한 법령은 한 워커만 처리한다(busy)
SameLawExclusiveInRun ==
  \A p \in Procs, w1, w2 \in Workers :
    (w1 # w2 /\ <<p, w1>> \in Handling /\ <<p, w2>> \in Handling)
      => LawOf[wtask[p][w1]] # LawOf[wtask[p][w2]]

\* 실행이 달라도 한 법령은 한 워커만 처리한다
SameLawExclusive ==
  \A h1, h2 \in Handling :
    h1 # h2 => LawOf[wtask[h1[1]][h1[2]]] # LawOf[wtask[h2[1]][h2[2]]]

\* 한 작업은 한 실행에서 한 번만 시도된다
OnceAttemptPerRun == \A t \in Tasks, p \in Procs : tries[t][p] <= 1

\* 시도 횟수는 한도를 넘지 않고, 한도에 닿은 작업은 READY 로 남지 않는다
AttemptsBounded == \A t \in Tasks : attempts[t] <= MaxAttempts
ReadyBelowLimit == \A t \in Tasks : status[t] = "READY" => attempts[t] < MaxAttempts

\* 잠금을 쥔 실행이 처리 중인 자기 작업은 RUNNING 그대로다 — 옛 실행의 늦은 완료·실패가 덮지 못한다
OwnerKeepsTask ==
  \A p \in Procs, w \in Workers :
    (wpc[p][w] = "handling" /\ lock = p /\ lastRun[wtask[p][w]] = p)
      => status[wtask[p][w]] = "RUNNING"
=============================================================================
