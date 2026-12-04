package com.lia.core.observability;

/**
 * 관측 지표·태그 이름. 계측 지점은 이 상수만 쓴다 — 대시보드·알림과 이름이 어긋나지 않게.
 * 명세: docs/backend/observability.md §1.
 */
public final class Obs {

    private Obs() {}

    public static final String CONNECTOR_FETCH = "lia.connector.fetch";
    public static final String NORMALIZE = "lia.normalize";
    public static final String DIFF = "lia.diff";
    public static final String RESOLVE = "lia.resolve";
    public static final String INGEST = "lia.ingest";
    public static final String BATCH_RUN = "lia.batch.run";
    public static final String BATCH_TASK = "lia.batch.task";
    public static final String DIMENSION = "lia.dimension";
    public static final String RECORDS_DROPPED = "lia.records.dropped";

    public static final String TAG_TARGET = "target";
    public static final String TAG_KIND = "kind";
    public static final String TAG_STATE = "state";
    public static final String TAG_REASON = "reason";
    public static final String TAG_RECORD = "record";
    public static final String TAG_DIMENSION = "dimension";
    public static final String TAG_OUTCOME = "outcome";
}
