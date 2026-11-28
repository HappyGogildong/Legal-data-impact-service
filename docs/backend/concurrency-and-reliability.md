---
title: 백엔드 동시성·신뢰성 (Backend Concurrency & Reliability)
status: Draft
version: 0.2
date: 2026-11-29
tags: [backend, concurrency, transaction, idempotency, outbox, reliability]
related:
  - "backend/observability.md"
  - "mvp/service-api-spec.md"
  - "adr/decision-log.md"
---

# 백엔드 동시성·신뢰성 (Backend Concurrency & Reliability)

**관련:** [[observability|관측성·측정 환경]] · [[service-api-spec|서비스 API]] · [[decision-log|D48·D49]]

이 문서는 **API 계약이 아닌 내부 백엔드 로직** — 동시성·트랜잭션·신뢰 전송을 다룬다. 격리수준·락·멱등은 사용자에게 노출되지 않으므로 [[service-api-spec]]가 아니라 여기에 둔다.

> **측정 선행(D48).** 아래 각 항목은 *문제 → 신호 → 기법 → 트리거* 순서다. 신호를 관측하기 전에는 기법을 넣지 않는다 — 계기판은 [[observability]]. speculative한 락은 없는 병목을 만든다.

---

## 1. 분석 캐시 스탬피드 — Single-Flight

> **상태: 미도입.** 답변 캐시는 두지 않는다(Layer A 선계산 D80, Layer B 미저장 D69) — 해당하는 것은 동시에 들어온 동일 Layer B 요청의 중복 생성뿐이다. 트리거(아래)를 관측하는 k6 시나리오도 아직 없다.

**문제.** 인기 법령에 **완전 동일 질의**(같은 답변 캐시 키 §3.4 — 질문·법령·프로필 모두 동일)가 **미캐시** 상태로 N명 동시에 오면, 같은 Opus 생성이 **N번** 돈다. 비용은 정확히 N배 — ADR-001의 "런타임 LLM 호출이 비용 동인"과 정면으로 충돌한다.

**신호.** 동일 키 동시요청 — `query_events`·`llm_calls` 의 같은 질의 시각 겹침으로 본다(지표 `inflight.duplicate`·`cache.miss` 는 2026-11-17 폐지, [[observability]] §2).

**기법 — Single-Flight(요청 병합).**
- 캐시 키(`profileHash + law_ref + dimension`)마다 **첫 요청만 계산**하고, 진행 중이면 나머지는 그 결과를 **공유**한다.
- 단일 인스턴스: 인프로세스 `ConcurrentHashMap<Key, CompletableFuture<Result>>`. 계산 시작 시 future 등록, 완료 시 캐시 쓰고 제거.
- 다중 인스턴스: 분산 락(Redis `SET NX PX`) 또는 인스턴스별 허용(소량 over-compute 감수 — 비용 대비 단순성).

**적용 범위.** **완전 동일 질의**의 콜드-중복만(§3.4 답변 캐시). Layer B 생성 대상. **서로 다른 질의는 병합하지 않는다**(D51). context 재사용은 prompt caching이 담당하므로 스탬피드가 아니고, Layer A(SUMMARY·DIFF)는 선계산이라 조회뿐.

**트리거.** [[observability]] §5 — 동일 키 동시요청 관측 + 중복 비율 > 5%. **k6 스탬피드 시나리오로 100:100을 먼저 증명**한 뒤 도입, 적용 후 100:1 재측정.

---

## 2. 적재 멱등성·동시성

**문제.** 스케줄러가 `eflaw`를 재수집할 때:
1. 같은 `(lawId, effectiveDate)` **upsert 경합**(동시 실행·재시도)
2. 사용자가 **읽는 중** 배치가 갱신
3. **재실행 중복**(같은 배치 두 번 → 중복·오염)
4. **부분 실패**(한 건 실패가 전체를 롤백)

**기법.**
- **Upsert 원자화:** `INSERT … ON CONFLICT (law_id, effective_date) DO UPDATE …`(Postgres). 유니크 키는 `(lawId, effectiveDate)` — `lawId` 단독 불가(D43, 시행예정본 복수).
- **멱등 — revision CAS:** 새 `revision` 해시가 기존과 같으면 **skip**한다. 불필요한 쓰기·캐시 무효화를 막는다(두 번 돌아도 결과 동일).
- **읽기 중 갱신:** Postgres MVCC 기본(Read Committed)로 읽기는 스냅샷을 본다. 분석은 특정 `(lawId, efYd, revision)`를 **고정 참조**하므로, 진행 중 분석은 갱신과 무관하게 일관된다.
- **격리수준:** 기본 **Read Committed로 충분**하다. Serializable/명시 락은 `upsert.conflict` **실측 후에만** — 예단하지 않는다(D48).
- **부분 실패:** 배치를 **법령 단위 트랜잭션**으로 쪼갠다. 한 건 실패가 나머지를 롤백하지 않고, 실패분만 다음 주기에 재시도.

**구현 — [[IngestJob]](D62).** 위 원칙을 DB 작업 큐(`ingest_tasks`)로 구현한다.
- **동시 실행·재실행 중복:** 실행 전체에 Postgres advisory lock → 배치는 한 번에 하나. 같은 `(종류, 법령 버전)`의 미완료 작업은 부분 유니크 인덱스로 하나만.
- **멱등:** 2단 증분 — 목록의 `MST`가 같으면 fetch 생략, 본문의 `revision`이 같으면 저장·색인 생략([[IngestService]]). 두 번 연속 실행해도 두 번째는 쓰기가 없다.
- **부분 실패:** 작업(법령 × 종류) 단위로 격리. 실패 작업은 다음 실행에서 재시도, 일시적 오류 3회 연속 또는 영구 오류는 격리(`DEAD`).
- **같은 법령 동시 처리 금지:** 시행예정본이 여럿인 법령(D43)은 시행 전환과 형제 재수집이 같은 기준선 행을 건드리므로 법령 단위로 직렬화한다.
- **색인 교체:** 삭제+삽입을 한 트랜잭션으로 — 읽는 쪽은 커밋 전까지 이전 청크를 본다([[ChunkStore]]).
- **저장과 후속 등록의 원자성:** `SYNC`는 정본 저장과 `INDEX` 등록을 한 트랜잭션으로 — 저장만 되고 등록이 빠지면 재시도 때 revision이 같아 영영 색인되지 않는다. 외부 API 호출은 트랜잭션 밖.
- **프로세스 중단 복구:** 잠금이 단일 프로세스를 보장하므로 lease 없이 다음 실행 시작 시 `RUNNING`·열린 실행을 일괄 정리하고, 완료·실패 기록은 실행 토큰(`last_attempt_run`)으로 소유권을 확인한다. 시도마다의 이력은 `ingest_task_attempts`.

**신호.** `ingest_runs` 기록(실행별 결과·건수 — 1회성 잡이라 Prometheus 대신 테이블이 기준 출처)·`DEAD` 수·마지막 성공 실행 시각·색인 지연·`ingest.upsert.conflict`.

**트리거.** upsert는 처음부터(원자성 기본). 격리수준 상향은 경합 실측 시.

---

## 3. 시행 임박 알림 — Outbox · 정확히 한 번

> D74 구현은 이 절 끝 — 인앱 단계는 `notifications` 테이블 하나가 알림함이자 Outbox 다(아래 `outbox` 테이블·릴레이·dedup 키 설명은 일반 설계).

**문제.** 시행일 도래/임박(D-N) 배치가 구독자에게 **팬아웃** 통지한다. 중복·누락 없이(**정확히 한 번**), 도메인 트랜잭션과 **원자적**으로.

**⚠️ D41 긴장 — 연락처를 수집하지 않는다(D49).** 우리는 이메일·전화를 받지 않으므로 외부 발송이 불가하다. **MVP는 인앱 알림함**(로그인 시 표시, PII 불필요). 외부 채널(이메일 등)은 **명시적 별도 동의 opt-in**으로만(post-MVP) — D41 최소수집 원칙 유지.

**기법.**
- **Outbox 패턴:** 알림 이벤트를 도메인 변경(시행일 전이·분석)과 **같은 DB 트랜잭션**에 `outbox` 테이블로 커밋 → 별도 릴레이가 인앱 알림함에 적재. "상태는 바뀌었는데 알림은 유실" 을 원천 차단.
- **정확히 한 번:** dedup 키 = `(subscriptionId, lawRef, eventType)` 유니크 제약. 중복 삽입 무시.
- **팬아웃:** 시행일 배치가 구독 매칭 → outbox insert(대량이면 페이징). at-least-once 전송 + **멱등 소비** = 실무상 effectively-once.

**신호.** `notify.delivery.lag`·`notify.duplicate`(> 0이면 정확히 한 번 위반).

**트리거.** 구독 기능 도입 시 **outbox부터**(신뢰성 기본값). 여기선 예단이 아니라 정확성 요건이다.

**구현(D74).** 인앱 알림만 있는 동안은 `notifications` 테이블이 알림함이자 Outbox 다 — 배치 `notify` 가 구독×시행예정 버전을 `INSERT … ON CONFLICT DO NOTHING` 하고 `UNIQUE(user_id, law_id, effective_date, notify_before)` 가 중복을 막는다. 외부 채널(⑦c 이메일)은 이 테이블에 발송 표시 열을 더해 릴레이가 읽어 간다.

---

## 4. 감사 로그 — 그라운딩 책임성

> **상태: 미구현.** 지금 남는 것은 `query_events`(결과의 모양)와 `llm_calls`(호출·토큰)뿐이고, 답변과 인용은 영구 기록되지 않는다.

**문제.** 법률 정보 서비스는 사후에 *"이 답이 무슨 근거였나"* 를 재현·설명해야 한다(분쟁·규제 대응). 휘발성 운영 로그로는 부족하다.

**기법.** 답변마다 **append-only 감사 레코드**를 남긴다:
```
{ answerId, lawRef, citations[source_id], model, promptVersion, ts }
```
- 운영 로그(Loki, TTL 휘발)와 **분리** — 영구 보존.
- 저장: RDS append-only 테이블. 쓰기 집약이면 **월 단위 파티셔닝** + 보존정책.
- 그라운딩(D08)과 직결 — 모든 주장이 조문 `source_id`로 역추적됨을 기록으로 증명.

**⚠️ D41.** 인용·근거만 남기고 `userId` 대신 **프로필 해시**. 질의 원문은 감사에 넣지 않거나 마스킹. 로그·감사가 최소수집의 뒷문이 되지 않게(=[[observability]] §4).

**트리거.** 규제·분쟁 요건. MVP는 최소 필드부터, 보존·파티셔닝은 볼륨 실측 후.

---

## 5. 공통 원칙

- **읽기 경로는 락을 피한다.** 분석은 불변 스냅샷(`revision` 고정)을 참조 — 쓰기(적재·전이)와 읽기(분석)를 시점으로 분리한다(오프라인/온라인 모드 분리, v0.8~v0.9와 정합).
- **캐시 무효화는 키 설계로.** 프로필 변경 시 Layer B 캐시는 **프로필 해시가 바뀌어 자연스레 miss**된다 — 명시적 무효화 불필요(D41 캐시 키 설계의 부수 이득).
- **각 기법은 관측 뒤에.** 이 문서의 어떤 항목도 [[observability]] 계기판 없이 먼저 구현하지 않는다.
