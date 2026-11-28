package com.lia.core.ingest.job;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.util.EnumMap;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.CompletionService;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;

import com.lia.core.domain.law.Law;
import com.lia.core.ingest.handler.LayerATargets;
import com.lia.core.ingest.scan.Discoverer;
import com.lia.core.ingest.scan.ScanResult;
import com.lia.core.ingest.task.Task;
import com.lia.core.ingest.task.TaskHandler;
import com.lia.core.ingest.task.TaskKind;
import com.lia.core.ingest.task.TaskQueue;
import com.lia.core.ingest.task.TaskStatus;
import com.lia.core.lawdata.LawDiffs;
import com.lia.core.lawdata.LawStore;
import com.lia.core.lawdata.LawSummaries;
import com.lia.core.lawdata.PendingVersion;
import com.lia.core.observability.Obs;

/**
 * 배치 실행 한 번(D62) — 정리(열린 실행 닫기·중단된 작업 복구·DONE 정리) → 명령별 작업 등록(탐색 등) →
 * 워커 풀로 큐 소진 → 기록. run 은 끝으로 구독 알림을 만든다 — 그날 시행 전환된 버전도 포함하고, 이 단계의 실패는 실행 결과를 바꾸지 않고 {@code notify.failed} 로만 남긴다(D74). 완료·실패는 이번 실행이 소유한 작업에만 반영된다({@link TaskQueue}).
 *
 * <p>소진: 워커가 {@link TaskQueue#claim}으로 작업을 가져가 종류별 {@link TaskHandler}에 맡긴다. 같은 법령의
 * 작업이 동시에 돌지 않도록 처리 중 법령 집합을 들고 가져가기에서 제외하며, "가져가기 + 집합 등록"은 직렬로 한다.
 * 가져갈 작업이 없어도 진행 중 작업이 있으면 기다렸다 다시 가져가고(새 작업이 생길 수 있음), 둘 다 없으면 끝낸다.
 * 실행 잠금(단일 실행)은 호출자({@code IngestJobRunner})가 잡는다. 설계: docs/components/batch/IngestJob.md
 */
public class IngestJob {

    private static final Logger log = LoggerFactory.getLogger(IngestJob.class);

    /** 소진을 끝낼 때(워커 실패 포함) 남은 워커를 기다리는 최대 시간 — 실행 기록·잠금 해제 뒤에 워커가 남지 않게. */
    private static final Duration WORKER_TERMINATION_TIMEOUT = Duration.ofSeconds(30);

    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");

    private final TaskQueue queue;
    private final IngestRunStore runs;
    private final Discoverer discoverer;
    private final LawStore lawStore;
    private final LawSummaries summaries;
    private final LawDiffs diffs;
    private final DueNotifications dueNotifications;
    private final Map<TaskKind, TaskHandler> handlers = new EnumMap<>(TaskKind.class);
    private final int workers;
    private final boolean indexEnabled;
    private final boolean summaryEnabled;
    private final Duration idlePoll;
    private final Duration doneRetention;
    private final Clock clock;
    private final ObservationRegistry observations;
    private volatile boolean stopping;

    /**
     * @param indexEnabled false 면 자동 경로({@code run})가 INDEX 를 가져가지 않는다 — 수집은 계속, 색인은 큐에 남김.
     *                     직접 명령({@code index}·{@code reindex-all}·{@code sync})은 이 값과 무관
     * @param summaryEnabled true 일 때만 run 이 SUMMARIZE(유료 Opus)를 처리 — 다른 수동 명령은 처리하지 않고 summarize 명령만(D67).
     *                       summarize 명령은 모든 시행예정본에 SUMMARIZE 를 등록해 요약이 없거나 낡은 것을 채운다
     * @param diffs          {@code summarize --dry-run}이 변경점 대상을 셀 때 쓴다(D80)
     * @param summaries      {@code summarize --dry-run}이 요약이 필요한 시행예정본 수를 셀 때 쓴다(핸들러와 같은 유효 기준)
     * @param dueNotifications 구독 알림 생성(D74) — run 끝 단계와 notify 명령이 부른다
     */
    public IngestJob(TaskQueue queue, IngestRunStore runs, Discoverer discoverer, LawStore lawStore,
                     LawSummaries summaries, LawDiffs diffs, DueNotifications dueNotifications, List<TaskHandler> handlers,
                     int workers, boolean indexEnabled, boolean summaryEnabled, Duration idlePoll,
                     Duration doneRetention, Clock clock, ObservationRegistry observations) {
        this.queue = queue;
        this.runs = runs;
        this.discoverer = discoverer;
        this.lawStore = lawStore;
        this.summaries = summaries;
        this.diffs = diffs;
        this.dueNotifications = dueNotifications;
        handlers.forEach(h -> this.handlers.put(h.kind(), h));
        for (TaskKind kind : TaskKind.values()) {
            if (!this.handlers.containsKey(kind)) {
                throw new IllegalArgumentException("핸들러 없음: " + kind);
            }
        }
        if (workers < 1) {
            throw new IllegalArgumentException("워커는 1개 이상: " + workers);
        }
        this.workers = workers;
        this.indexEnabled = indexEnabled;
        this.summaryEnabled = summaryEnabled;
        this.idlePoll = idlePoll;
        this.doneRetention = doneRetention;
        this.clock = clock;
        this.observations = observations == null ? ObservationRegistry.NOOP : observations;
    }

    /**
     * 종료 신호 — 새 작업을 가져가지 않고, 진행 중 작업만 마치고 소진을 끝낸다(실행 기록은 그대로 남긴다).
     * 실행이 끝날 때까지 기다리는 것은 호출자({@code IngestJobRunner#destroy})의 몫.
     */
    public void requestStop() {
        stopping = true;
    }

    public RunReport run(JobCommand command) {
        return Observation.createNotStarted(Obs.BATCH_RUN, observations).observe(() -> execute(command));
    }

    private RunReport execute(JobCommand command) {
        // 정리 — 실행 잠금을 잡았으므로 열린 실행·RUNNING·미종료 시도는 모두 죽은 실행의 흔적이다
        int abandonedRuns = runs.closeAbandoned();
        int recovered = queue.recoverAbandoned();
        queue.purgeDoneBefore(OffsetDateTime.now(clock).minus(doneRetention));
        if (abandonedRuns > 0 || recovered > 0) {
            log.warn("[batch] 중단된 실행 {}건 닫음, 중단된 작업 {}건 복구", abandonedRuns, recovered);
        }

        long runId = runs.start(command.label());
        Map<String, Integer> counts = new LinkedHashMap<>();
        if (recovered > 0) counts.put("recovered", recovered);
        Boolean listComplete = null;
        try {
            switch (command.type()) {
                case RUN -> {
                    ScanResult discovery = discoverer.discover(command.full(), command.dryRun());
                    listComplete = discovery.listComplete();
                    counts.put("listed", discovery.listed());
                    counts.put("markedMissing", discovery.markedMissing());
                    counts.put("mergedKeys", discovery.mergedKeys());
                    counts.put("malformedRows", discovery.malformedRows());
                    discovery.planned().forEach((kind, n) -> counts.put("planned." + kind, n));
                    discovery.enqueued().forEach((kind, n) -> counts.put("enqueued." + kind, n));
                    if (command.dryRun()) {
                        return finish(runId, outcome(0, 0, listComplete, Set.of()), listComplete, counts);
                    }
                }
                case SYNC -> queue.enqueue(TaskKind.SYNC, command.lawId(), command.effectiveDate(), mstFor(command));
                case REINDEX_ALL -> {
                    int enqueued = 0;
                    for (PendingVersion version : lawStore.listPendingVersions()) {
                        if (queue.enqueue(TaskKind.INDEX, version.lawId(), version.effectiveDate(), null)) enqueued++;
                    }
                    counts.put("enqueued.INDEX", enqueued);
                }
                case REQUEUE_DEAD -> counts.put("requeued", queue.requeueDead());
                case INDEX -> { }   // 등록 없음 — 쌓여 있는 INDEX 만 소진
                case NOTIFY -> {   // 구독 알림만 — 등록·소진 없음, LLM 없음(D74)
                    if (command.dryRun()) counts.put("planned.notified", dueNotifications.countDue(todaySeoul()));
                    else counts.put("notified", dueNotifications.createDue(todaySeoul()));
                    return finish(runId, RunOutcome.SUCCESS, null, counts);
                }
                case SUMMARIZE -> {   // 모든 시행예정본에 등록 — 요약·변경점이 없거나 낡은 것을 채운다(유효한 요약은 핸들러가 건너뜀)
                    if (command.dryRun()) {   // 대상 수만 — 등록·소진(유료 호출) 없음
                        planSummaries(counts);
                        return finish(runId, outcome(0, 0, null, Set.of()), null, counts);
                    }
                    int enqueued = 0;
                    for (PendingVersion version : lawStore.listPendingVersions()) {
                        if (queue.enqueue(TaskKind.SUMMARIZE, version.lawId(), version.effectiveDate(), null)) enqueued++;
                    }
                    counts.put("enqueued.SUMMARIZE", enqueued);
                }
            }

            Set<TaskKind> kinds = kindsFor(command);
            int[] drained = drain(runId, kinds);
            counts.put("done", drained[0]);
            counts.put("failed", drained[1]);
            counts.put("dead", drained[2]);
            counts.put("deferred.INDEX", queue.countDeferred(TaskKind.INDEX, runId));   // 색인 지연 — 미룬 것은 결과에 넣지 않는다
            counts.put("deferred.SUMMARIZE", queue.countDeferred(TaskKind.SUMMARIZE, runId));
            if (command.type() == JobCommand.Type.RUN) {   // 끝 단계 — 오늘 동기화된 시행예정본과 그날 시행 전환된 버전까지 보고 알린다(D74)
                try {
                    counts.put("notified", dueNotifications.createDue(todaySeoul()));
                } catch (RuntimeException e) {   // 수집은 이미 끝났다 — 알림 실패로 실행을 FAILED 로 만들지 않고 다음 실행이 보충한다
                    log.warn("[batch] 구독 알림 생성 실패", e);
                    counts.put("notify.failed", 1);
                }
            }
            return finish(runId, outcome(drained[1], drained[2], listComplete, kinds), listComplete, counts);
        } catch (RuntimeException | Error e) {
            log.error("[batch] 실행 {} 실패", runId, e);
            try {
                runs.finish(runId, RunOutcome.FAILED, listComplete, counts);   // SIGKILL 등으로 여기도 못 오면 다음 실행이 닫는다
            } catch (RuntimeException | Error finishFailure) {
                e.addSuppressed(finishFailure);                        // 원래 실패를 덮지 않는다
            }
            throw e;
        }
    }

    /** 서울 오늘 — 알림 시점 판정 기준(D74). */
    private LocalDate todaySeoul() {
        return LocalDate.ofInstant(clock.instant(), SEOUL);
    }

    /** 채울 차원이 있는 시행예정본 수와 유료 호출 수(재생성 제외) — SummarizeHandler 와 같은 기준({@link LayerATargets}). */
    private void planSummaries(Map<String, Integer> counts) {
        int versions = 0;
        int calls = 0;
        for (PendingVersion version : lawStore.listPendingVersions()) {
            Optional<Law> law = lawStore.find(version.lawId(), version.effectiveDate());
            if (law.isEmpty() || !law.get().pending()) continue;
            Law baseline = lawStore.findBaseline(version.lawId()).orElse(null);
            int missing = LayerATargets.missing(law.get(), baseline, summaries, diffs).size();
            if (missing > 0) versions++;
            calls += missing;
        }
        counts.put("planned.SUMMARIZE", versions);
        counts.put("planned.SUMMARIZE.calls", calls);
    }

    /**
     * 실행 결과 판정(IngestJob.md §실행 모델) — 이번 실행의 실패·격리 ≥1, 목록 미완주, 종료 신호로 멈춰
     * READY 가 남음 → PARTIAL. 이전 실행부터 있던 DEAD 는 따지지 않는다(별도 신호). 남은 READY 는 이번
     * 실행이 처리하는 종류({@code kinds})만 센다 — 색인을 꺼 둬 미룬 INDEX 는 종료 신호와 무관하다.
     */
    private RunOutcome outcome(int failed, int dead, Boolean listComplete, Set<TaskKind> kinds) {
        boolean stoppedEarly = stopping && kinds.stream().anyMatch(kind -> queue.countReady(kind) > 0);
        boolean partial = failed > 0 || dead > 0 || Boolean.FALSE.equals(listComplete) || stoppedEarly;
        return partial ? RunOutcome.PARTIAL : RunOutcome.SUCCESS;
    }

    /**
     * 이번 실행이 처리하는 작업 종류 — 색인 꺼짐은 자동 경로(run)에만, index 명령은 INDEX 만.
     * SUMMARIZE(유료 Opus, D67)는 run(요약 켜짐)과 summarize 명령에서만 — 다른 수동 명령은 건드리지 않는다.
     */
    private Set<TaskKind> kindsFor(JobCommand command) {
        return switch (command.type()) {
            case INDEX -> EnumSet.of(TaskKind.INDEX);
            case SUMMARIZE -> EnumSet.of(TaskKind.SUMMARIZE);
            case RUN -> {
                Set<TaskKind> kinds = EnumSet.allOf(TaskKind.class);
                if (!indexEnabled) kinds.remove(TaskKind.INDEX);
                if (!summaryEnabled) kinds.remove(TaskKind.SUMMARIZE);
                yield kinds;
            }
            default -> EnumSet.complementOf(EnumSet.of(TaskKind.SUMMARIZE));
        };
    }

    /** sync 명령의 MST — 지정값, 없으면 저장된 시행예정본의 mst. 둘 다 없으면 거부. */
    private String mstFor(JobCommand command) {
        if (command.mst() != null) return command.mst();
        return lawStore.findPendingVersions(command.lawId()).stream()
                .filter(v -> v.effectiveDate().equals(command.effectiveDate()))
                .map(PendingVersion::mst)
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException(
                        "저장된 시행예정본이 없어 MST 를 알 수 없습니다 — sync <lawId> <efYd> <mst> 로 지정하세요."));
    }

    private RunReport finish(long runId, RunOutcome outcome, Boolean listComplete, Map<String, Integer> counts) {
        runs.finish(runId, outcome, listComplete, counts);
        log.info("[batch] 실행 {} {} — {}", runId, outcome, counts);
        return new RunReport(runId, outcome, Map.copyOf(counts));
    }

    /**
     * 큐 소진({@code kinds} 종류만). 반환: {완료, 실패(다음 실행 재시도), 격리}.
     * 워커는 <b>끝난 순서대로</b> 기다린다 — 워커 하나가 예외로 죽으면 제출 순서와 무관하게 그 즉시 나머지에
     * 중단을 알린다(새 작업을 가져가지 않음 + interrupt). 어느 경우든 워커가 모두 끝날 때까지(제한 시간) 기다린 뒤
     * 돌아간다 — 실행 기록·잠금 해제 뒤에 워커가 살아 남아 단일 실행 불변식을 깨지 않게.
     */
    private int[] drain(long runId, Set<TaskKind> kinds) {
        AtomicInteger done = new AtomicInteger();
        AtomicInteger failed = new AtomicInteger();
        AtomicInteger dead = new AtomicInteger();
        Set<String> busy = ConcurrentHashMap.newKeySet();
        AtomicInteger inFlight = new AtomicInteger();
        AtomicBoolean aborted = new AtomicBoolean();
        Object claimLock = new Object();

        Observation runObservation = observations.getCurrentObservation();   // 워커 스레드엔 현재 관측이 없다 — 작업 span 의 부모로 넘긴다
        ExecutorService pool = Executors.newFixedThreadPool(workers);
        CompletionService<Void> completed = new ExecutorCompletionService<>(pool);
        try {
            for (int i = 0; i < workers; i++) {
                completed.submit(() -> workLoop(runId, runObservation, kinds, busy, inFlight, claimLock, aborted,
                        done, failed, dead), null);
            }
            for (int i = 0; i < workers; i++) {
                completed.take().get();   // 먼저 끝난(또는 죽은) 워커부터 — 실패는 바로 finally 의 중단으로
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("소진 중 중단", e);
        } catch (ExecutionException e) {
            throw new IllegalStateException("워커 실패", e.getCause());
        } finally {
            aborted.set(true);       // 남은 워커는 새 작업을 가져가지 않는다(정상 종료면 이미 모두 끝났다)
            pool.shutdownNow();
            awaitTermination(pool);
        }
        return new int[] {done.get(), failed.get(), dead.get()};
    }

    private static void awaitTermination(ExecutorService pool) {
        try {
            if (!pool.awaitTermination(WORKER_TERMINATION_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)) {
                log.warn("[batch] 워커가 {} 안에 끝나지 않음 — 남은 워커를 두고 실행을 마친다", WORKER_TERMINATION_TIMEOUT);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log.warn("[batch] 워커 종료 대기 중 중단됨");
        }
    }

    private void workLoop(long runId, Observation runObservation, Set<TaskKind> kinds, Set<String> busy,
                          AtomicInteger inFlight, Object claimLock, AtomicBoolean aborted, AtomicInteger done,
                          AtomicInteger failed, AtomicInteger dead) {
        while (!stopping && !aborted.get()) {
            Optional<Task> claimed;
            synchronized (claimLock) {
                claimed = queue.claim(runId, Set.copyOf(busy), kinds);
                claimed.ifPresent(task -> {
                    busy.add(task.lawId());
                    inFlight.incrementAndGet();
                });
            }
            if (claimed.isEmpty()) {
                if (inFlight.get() == 0) return;
                sleep(idlePoll);
                continue;
            }
            Task task = claimed.get();
            try {
                Observation.createNotStarted(Obs.BATCH_TASK, observations)
                        .parentObservation(runObservation)
                        .lowCardinalityKeyValue(Obs.TAG_KIND, task.kind().name())
                        .observe(() -> handlers.get(task.kind()).handle(task));
                if (queue.complete(task, runId)) {
                    done.incrementAndGet();
                    log.info("[batch] {} {}@{} 완료(시도 {})", task.kind(), task.lawId(), task.effectiveDate(),
                            task.attempts());
                } else {
                    log.warn("[batch] {} {}@{} 소유권 상실 — 완료를 반영하지 않음", task.kind(), task.lawId(),
                            task.effectiveDate());
                }
            } catch (RuntimeException e) {
                Optional<TaskStatus> status = queue.fail(task, runId, ErrorClassifier.isPermanent(e), e);
                if (status.isEmpty()) {
                    log.warn("[batch] {} {}@{} 소유권 상실 — 실패를 반영하지 않음: {}", task.kind(), task.lawId(),
                            task.effectiveDate(), e.toString());
                } else {
                    (status.get() == TaskStatus.DEAD ? dead : failed).incrementAndGet();
                    log.warn("[batch] {} {}@{} 실패(시도 {}) → {}: {}", task.kind(), task.lawId(),
                            task.effectiveDate(), task.attempts(), status.get(), e.toString());
                }
            } finally {
                busy.remove(task.lawId());
                inFlight.decrementAndGet();
            }
        }
    }

    private static void sleep(Duration duration) {
        try {
            Thread.sleep(duration);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("대기 중 중단", e);
        }
    }
}
