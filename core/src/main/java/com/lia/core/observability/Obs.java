package com.lia.core.observability;

/**
 * 관측 지표·태그 이름을 <b>한곳에 고정</b>한다(D48).
 *
 * <p>이름이 코드 곳곳에 흩어지면 대시보드·알림과 어긋난다. 계측 지점은 이 상수만 쓴다.
 * 지표 명세: docs/backend/observability.md §1 대상 카탈로그.
 *
 * <ul>
 *   <li><b>live-now</b> — 오프라인 파이프라인 단계. {@code Observation} 으로 감싸 <i>타이머 + span</i> 동시 생성.</li>
 *   <li><b>기록</b> — LLM 호출·질의 이벤트는 지표가 아니라 DB 행으로 남기고(D83), 남기지 못한 건수만 지표로 센다.</li>
 * </ul>
 */
public final class Obs {

    private Obs() {}

    // --- live-now: 오프라인 파이프라인 단계 (Observation = timer + span) ---
    /** LawConnector 본문 fetch — 네트워크+API+파싱. 태그 {@link #TAG_TARGET}. */
    public static final String CONNECTOR_FETCH = "lia.connector.fetch";
    /** Normalizer.normalize — 순수 CPU(조문 병합·부칙 필터·revision). */
    public static final String NORMALIZE = "lia.normalize";
    /** DiffBuilder.build — 순수 CPU(변경조문↔시행중본 대조). */
    public static final String DIFF = "lia.diff";
    /** SourceAnalyzer.resolve — 법령명 매칭(+의미검색). 태그 {@link #TAG_STATE}. */
    public static final String RESOLVE = "lia.resolve";
    /** 적재 1건 end-to-end(데모 러너/배치). */
    public static final String INGEST = "lia.ingest";
    public static final String BATCH_RUN = "lia.batch.run";       // 배치 실행 한 번(D62)
    public static final String BATCH_TASK = "lia.batch.task";     // 작업 하나 — kind 태그
    // 임베딩 계측은 Spring AI 내장(gen_ai.client.operation, GenAI 컨벤션)에 위임 — lia.embed 두지 않음.

    // --- live-now: 온라인 질의 경로 ---
    /** 차원 하나의 실제 처리(Layer A 핸들러 · Layer B 호출 1회). 태그 {@link #TAG_DIMENSION}, {@link #TAG_OUTCOME}. */
    public static final String DIMENSION = "lia.dimension";

    // --- 관측 기록(D83 호출 기록·질의 이벤트) ---
    /** 남기지 못한 기록 — 태그 {@link #TAG_RECORD}(llm_call | query_event), {@link #TAG_REASON}(queue_full | write_failed). */
    public static final String RECORDS_DROPPED = "lia.records.dropped";

    // --- 태그 키 (저카디널리티만) ---
    public static final String TAG_TARGET = "target";       // eflaw | current(현행 기준선, D76)
    public static final String TAG_KIND = "kind";           // SYNC | INDEX | TRANSITION | PURGE
    public static final String TAG_STATE = "state";         // 해소 4상태
    public static final String TAG_REASON = "reason";       // queue_full | write_failed
    public static final String TAG_RECORD = "record";       // llm_call | query_event
    public static final String TAG_DIMENSION = "dimension"; // QueryType 이름 · Layer B 는 요청 차원을 _ 로 이음(IMPACT_ACTION)
    public static final String TAG_OUTCOME = "outcome";     // FILLED | Unmet.Reason 이름 | NONE | ERROR
}
