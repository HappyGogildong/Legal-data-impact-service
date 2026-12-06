---
title: 관측성·성능 측정 환경 (Observability)
status: Draft
version: 0.6
date: 2026-11-29
tags: [backend, observability, metrics, tracing, load-test, performance]
related:
  - "backend/concurrency-and-reliability.md"
  - "adr/decision-log.md"
  - "adr/ADR-001-knowledge-store-sizing.md"
---

# 관측성·성능 측정 환경 (Observability)

**관련:** [[concurrency-and-reliability|백엔드 동시성·신뢰성]] · [[ADR-001-knowledge-store-sizing|ADR-001]] (비용 동인) · [[decision-log|D48]]

## 0. 원칙 — 측정이 최적화에 선행한다

동시성·신뢰성 기법(single-flight, 격리수준 상향, outbox)은 **speculative하게 넣지 않는다.** 근거 없이 락을 넣으면 *없는 병목을 만들고* 복잡도만 늘린다. 각 기법은 세 가지를 갖춰야 도입한다:

1. **신호(signal)** — 문제를 드러내는 지표
2. **임계(trigger)** — 도입을 촉발하는 값
3. **재현(reproduce)** — 부하 테스트로 문제를 만들고 수정 전/후를 측정

> 이는 [[concurrency-and-reliability]]의 각 항목이 *문제 → 신호 → 기법 → 트리거* 순서로 서술되는 이유다. 코드보다 **계기판이 먼저**다.

---

## 1. 스택

우리 런타임(Spring Boot 4.0)에 이미 붙는 표준 조합. 로컬은 도커 오버레이로, 운영은 EC2 한 대의 compose 로 띄운다(D63, [[cloud-infra]] §4).

| 층 | 도구 | 상태 | 비고 |
|---|---|---|---|
| **지표** | Spring Boot Actuator + **Micrometer**(Boot 내장) → **Prometheus** scrape → **Grafana** | ✅ 로컬·운영 | `/actuator/prometheus` 노출. 운영 Caddy 는 `/actuator/health` 만 외부 허용. 일회성 배치는 **Pushgateway** 로 밀어 넣는다(§2). 운영 보존 15일 |
| **추적** | **Micrometer Tracing** + **OpenTelemetry**(OTLP) → **Tempo** | ✅ 로컬·운영 | 요청당 분산 트레이스. 운영 샘플링 10%, 보존 72시간. ⚠️ Boot 4.0은 `spring-boot-starter-opentelemetry` + `management.opentelemetry.tracing.export.otlp.*` 필요([[003-boot4-tracing-autoconfig-moved\|003]]) |
| **DB 기록** | 배치 실행·LLM 호출·질의 이벤트를 테이블에 쓰고 Grafana `lia-postgres` 로 조회 | ✅ 로컬·운영 | §1.2·§2(D83) |
| **로그** | 구조화 JSON(Logback) → **Grafana Loki** · trace-id 상관 | ⬜ 미착수 | §4. 지금은 컨테이너 표준 출력과 배치 로그 파일뿐 |
| **DB 지표** | **postgres_exporter** | 🟡 로컬만 | lock wait·deadlock·트랜잭션·커넥션. 운영 RDS 는 수집하지 않는다(RDS 기본 지표는 CloudWatch) |
| **컨테이너 자원** | **cAdvisor** | 🟡 로컬만 | 컨테이너별 CPU·스로틀링(`container_cpu_cfs_throttled_periods_total`)·메모리(`container_memory_working_set_bytes`) — 부하 테스트에서 core 컨테이너 한도를 본다. 라벨은 `id="/docker/<컨테이너 ID>"` 뿐이다(서비스 이름 없음 — `docker inspect -f '{{.Id}}'` 로 거른다). cgroup v2 는 컨테이너마다 cgroup 네임스페이스를 따로 줘 다른 컨테이너가 안 보이므로 `cgroup: host` 로 띄운다 |
| **부하** | **k6** | ⬜ 미착수 | 시나리오 재현, before/after(§5) |

**로컬 구성:** 기존 `docker-compose.yml`(Postgres) 위에 `docker-compose.observability.yml` **오버레이** — `prometheus`·`pushgateway`·`grafana`·`tempo`·`postgres-exporter`·`cadvisor`(`:8088`). core 는 호스트 bootRun, 계기판은 컨테이너:

```bash
docker compose -f docker-compose.yml -f docker-compose.observability.yml up -d db prometheus pushgateway grafana tempo postgres-exporter cadvisor
cd core && ./gradlew bootRun --args='--spring.profiles.active=demo'
```

로컬 Grafana `http://localhost:3001`(익명 Admin) · Prometheus `:9090` · Tempo `:3200`. 설정: `ops/observability/`. 운영 Grafana 는 EC2 `127.0.0.1:3001` 에만 열리고 SSM 포트 포워딩으로 접속한다(익명 끔, [[ops-manual]] §1.3).

### 1.1 증분 1 — 구축 범위·상태 (2026-08-18)

**측정·추적 대상을 먼저 정의하고(§2·§3.1) 그에 맞춘 스택만 세운다.** 증분 1 당시엔 온라인 답변 경로(dispatch·LLM·RAG)가 없어 **오프라인 파이프라인**을 실측했다. 온라인 경로는 이후 들어왔고, 그 계측은 Prometheus 지표가 아니라 DB 기록(`llm_calls`·`query_events`, D83)으로 한다(§1 아래 행·[[QueryEventRecorder]]).

| 구성 | 이번 증분 | 비고 |
|---|---|---|
| Actuator+Micrometer→Prometheus | ✅ | `/actuator/prometheus` 라이브 검증 |
| Micrometer Tracing→OTel→**Tempo** | ✅ | Jaeger 대신 Grafana-native |
| postgres-exporter | ✅ 로컬만 | DB lock/tx/conn. 운영 compose 에는 없다 |
| **오프라인 파이프라인 계측** | ✅ | fetch·normalize·diff·resolve·ingest (§2 live) |
| Grafana 대시보드(`lia-overview`) | ✅ | 파이프라인 지연·JVM·HTTP. LLM 호출·비용은 `LIA · Token & Cost`, 분석 결과는 `LIA · Requests` 로 안내 |
| 데모 러너(`@Profile("demo")`) | ✅ | 번들 fixture → normalize→diff, 베이스라인 생성 |
| **Loki**(로그)·**k6**(부하) | ⬜ 증분 2 | 아직 착수 안 함 — 배포 스택에 없다 |
| LLM 호출·토큰·비용 | ✅ DB 기록 | 호출 1회 = `llm_calls` 1행, 대시보드 `LIA · Token & Cost`(D83) — Prometheus 카운터 대신 |

---

### 1.2 배치 대시보드·경보 (D63)
1회성 배치는 Prometheus가 긁지 못하므로 Grafana가 Postgres 데이터 소스 `lia-postgres`로 실행 기록(`ingest_runs`·`ingest_tasks`)을 직접 조회한다. 대시보드 `LIA · Batch`(마지막 실행·성공 후 경과·최근 실행·작업 상태·DEAD 목록·색인 지연·일별 추이 — `lia-batch.json`, 로컬에서도 동작)와 경보(배치 6개 — DEAD≥1·26시간 완료 실행 없음·목록 미완주 연속·비정상 종료·목록 이상 행·색인 지연. 서비스 5개 — 수집 대상 다운·5xx 비율·API 지연 p99·기록 누락·배치 지표 푸시 끊김. Discord — `ops/observability/grafana/alerting/lia-alerts.yaml`, 운영에서만 마운트, 조건은 [[cloud-infra]] §4). 같은 대시보드 아래쪽 "마지막 실행 지표" 줄은 Prometheus(Pushgateway)로 마지막 실행의 소요 시간·작업 종류별 처리 수와 평균 소요·적재 단계별 평균 지연·기록 누락·푸시 후 경과를 보여 준다(§2). 운영에서 Grafana DB 계정 `grafana_reader` 는 `ingest_*`·`llm_*`·`query_events` 읽기 전용([[cloud-infra]] §2). 상세: [[cloud-infra]] §4. #44 에 적힌 경보 중 `abandoned` 실행·`duplicateKeys`·`malformedRows > 0`·색인 지연 경보는 아직 없다.

## 2. 도메인 지표 (우리가 실제로 봐야 할 것)

프레임워크 기본 지표(JVM·HTTP·HikariCP 풀) 위에, **결정에 쓰이는** 커스텀 지표를 둔다.

**live (증분 1) — 오프라인 파이프라인 단계.** `Observation` 으로 감싸 <b>타이머 + span</b> 동시 생성(코드: `Obs` 상수 · `PipelineConfig` 주입).

| 지표 | 타입 | 태그 | 무엇을 결정하나 |
|---|---|---|---|
| `lia.connector.fetch` | timer | `target` | 외부 API 지연(네트워크+응답+파싱) |
| `lia.normalize` | timer | — | 파싱 순수 CPU — 큰 법령이 병목인가 |
| `lia.diff` | timer | — | 대조 순수 CPU |
| `lia.resolve` | timer | `state` | 해소 지연(명칭매칭+의미검색) |
| `lia.ingest` | timer | — | 적재 1건 end-to-end |
| `lia.batch.run` · `lia.batch.task` | timer | `kind` | 배치 실행 한 번 · 작업 하나(D62). 작업 span 은 워커 스레드에서도 실행 span 의 자식 |
| `lia.records.dropped` | counter | `record`·`reason` | 남기지 못한 DB 기록(아래 토큰·비용·질의 이벤트) |
| `executor.queued` · `executor.active` · `executor.queue.remaining` | gauge | `name=records`·`record` | 웹 기록 대기열 깊이 — 버리기(`queue_full`) 전에 얼마나 쌓이는지 |
| `tomcat.threads.busy` · `tomcat.threads.config.max` | gauge | — | 요청 스레드 포화(`server.tomcat.mbeanregistry.enabled`) |
| `lia.dimension` | timer | `dimension`·`outcome` | 온라인 질의의 차원 하나 처리 지연 — Layer A 핸들러 1회, Layer B 호출 1회(`dimension=IMPACT_ACTION` 처럼 요청 차원을 `_` 로 잇는다). `outcome` 은 `FILLED`, 못 채운 사유(`NOT_PRECOMPUTED` 등), 어느 쪽에도 없으면 `NONE`, 예상 밖 예외면 `ERROR`. 입장 전에 막힌 개인화는 남기지 않는다. 지연 분해는 §3.1 |

**배치 지표 — Pushgateway.** 적재 단계(`lia.connector.fetch`·`lia.normalize`·`lia.diff`·`lia.ingest`)와 `lia.batch.*` 는 일회성 `ingest` 컨테이너에서 생겨 Prometheus 가 긁을 틈이 없다. 그래서 batch 프로파일이 Boot 내장 `PrometheusPushGatewayManager` 로 30초마다, 그리고 종료할 때 Pushgateway 에 `job=lia-ingest` 로 밀어 넣고(`shutdown-operation: put` — 다음 실행이 덮어쓸 때까지 마지막 값이 남는다), Prometheus 가 `honor_labels` 로 긁는다. 지표 이름은 `core` 에서 긁은 것과 같다.
- **실행별 값으로만 읽는다.** 실행마다 프로세스가 새로 떠 카운터가 0부터 다시 센다. 새 값이 이전보다 크면 Prometheus 가 리셋을 알아채지 못해 실행을 넘는 `rate()`·`increase()` 는 틀린다(2026-11-29 실측 — 실제 3건이 1.1로). 패널은 마지막 실행의 `sum/count` 로 계산하고, 여러 실행의 누적은 `ingest_runs` 로 본다.
- **신선도는 `push_time_seconds`.** Pushgateway 는 마지막 값을 계속 내주므로 "지표 푸시 후 경과" 패널로 오래된 값인지 본다.
- **푸시가 실패해도 배치는 계속한다.** Pushgateway 가 없으면 연결 실패 예외가 로그에 남을 뿐 실행 결과·종료 코드는 그대로다(2026-11-29 로컬 확인).
- 배치 트레이스는 샘플링 100%(운영 compose `ingest`). 하루 한 번 실행이라 10% 로 두면 거의 남지 않는다.
- 배치도 JVM 지표를 같은 이름으로 밀어 넣으므로 `core` 를 보는 패널은 `job="lia-core"` 로 거른다. `LIA · Overview` 는 질의 경로의 `lia.resolve` 와 `core` 의 JVM·HTTP 만 보여 준다. 로컬 데모 러너(`demo` 프로파일)의 적재 지표는 `core` 에서 나오므로 Explore 에서 본다.

**계획(미구현).** 온라인 경로 지연은 내장 관측과 `lia.dimension` 으로 본다(§3.1). 처음 계획한 지연 지표는 내장 관측으로 대체했다.
- `lia.query.latency` → `http.server.requests`
- `lia.translate.latency` → `spring.ai.chat.client`
- `lia.rag.retrieve.latency` → `db.vector.client.operation`

| 지표 | 타입 | 태그 | 무엇을 결정하나 |
|---|---|---|---|
| `lia.ingest.upsert.conflict` | counter | — | **적재 동시성 신호**(feature 2) |
| `lia.notify.delivery.lag` | timer | — | 통지 지연 |
| `lia.notify.duplicate` | counter | — | **정확히 한 번 위반 감지**(feature 3). 인앱 알림은 `notifications` 의 UNIQUE 가 막는다(D74) — 외부 채널(⑦c) 때 필요 |

> **폐지(2026-11-17)** — `lia.analysis.llm.calls` · `lia.analysis.cache.hit`/`.miss` · `lia.analysis.inflight.duplicate`. 이름만 정해 두고 발화하지 않던 hook 이었다. LLM 호출은 지표가 아니라 `llm_calls` 행으로 남기고(목적·모델·토큰·재시도·인용 검증 통과 — D83), **답변 캐시는 두지 않는다** — Layer A 는 배치가 미리 만든 저장본을 읽고(D67·D80, 저장본 유무는 `LIA · Requests` 의 "Layer A 저장본 없음 비율"), Layer B 는 저장하지 않는다(D69). 파사드 `LiaMetrics` 와 Overview 의 해당 패널을 지웠다.

**원칙:** 지표는 *가설을 검증할 수 있게* 태깅한다. "Opus 호출이 많다"가 아니라 "어느 `dimension`의 Opus 호출이 캐시 miss와 함께 늘었나"를 볼 수 있어야 한다.

**토큰·비용(D83).** 토큰은 Prometheus 지표가 아니라 **호출마다 DB 한 행**으로 남긴다. 일회성 배치는 긁히지 않는데 가장 큰 지출이 `summarize`이고 Prometheus 보존도 15일이기 때문이다. 필드와 지표는 [[rag-evaluation-framework]] §2.4·§8, 기록 경로는 [[LlmCallRecorder]]. 대시보드 `LIA · Token & Cost`(`lia-token-cost.json`)가 `lia-postgres` 로 `llm_call_costs` 를 읽는다. 기록하지 못한 호출은 `lia.records.dropped{record=llm_call, reason}`(queue_full · write_failed)로 센다.

**질의 이벤트(D83).** 분석·재생성 요청 1건마다 결과의 모양(상태·미해소 사유·차원별 못 채운 사유·후보 수)을 `query_events` 한 행으로 남긴다. 원문·`user_id`·법령ID 는 없다. 대시보드 `LIA · Requests`(`lia-requests.json`)가 거부율·Layer A 저장본 없음 비율·발견 후보 0건 비율·한도 도달을 보여 준다. 누락은 `lia.records.dropped{record=query_event}`. 계약: [[QueryEventRecorder]].

---

## 3. 트레이싱 — 시간이 어디로 가나

요청 1건의 분산 트레이스 — **목표 모양**이다. 지금 생기는 span 은 HTTP 요청, `lia.resolve`, 차원별 `lia.dimension`, Spring AI `ChatClient`(`spring.ai.chat.client`·`spring.ai.advisor`)와 그 아래 모델 호출(`gen_ai.client.operation`)·HTTP(`okhttp.requests`), 벡터 검색(`db.vector.client.operation`)이다. 인용검증 span 은 아직 없다.

```
POST /analyses
 └─ classify (Haiku)         ← span
 └─ resolve / discover       ← span
 └─ dispatch
     ├─ SUMMARY (저장본)      ← span (짧아야 정상)
     ├─ DIFF (저장본)         ← span
     ├─ IMPACT (RAG→Opus)    ← span (여기가 대개 p99 주범)
     └─ verify (인용검증)     ← span
```

p99가 튀면 **어느 span인지** 바로 보인다 — Haiku 번역인지, RAG 검색인지, Opus 추론인지, DB인지. "느리다"를 "무엇이 느리다"로 바꾸는 것이 트레이싱의 값이다.

---

## 3.1 지연 분해 — 추론 시간 vs API 응답 시간

"느리다"의 층을 나누지 않으면 반드시 오독한다. 지연은 **세 층**이며, 두 층까지는 우리가 직접 측정하지만 **순수 추론(모델 compute)은 프로바이더 내부라 직접 측정할 수 없다.**

```
[ 총 API 응답 지연 ]  ← 사용자 체감
   = 우리 오버헤드 + [ LLM 호출 구간 ]
                       = 네트워크 + 프로바이더 큐 + [ 순수 추론 ]  ← Anthropic 내부
```

| 층 | 무엇 | 측정 |
|---|---|---|
| **총 API 응답 지연** | 웹→REST→파이프라인 전체 왕복 | ✅ request span |
| **LLM 호출 구간** | `ChatClient` 호출을 감싼 span (네트워크+큐+추론) | ✅ 별도 span — **"추론 계열"을 나머지와 분리** |
| **순수 추론**(서버 compute) | 모델이 토큰을 계산하는 시간만 | ❌ 직접 불가 — Anthropic 응답에 server compute 필드 없음 |

**읽는 법 — 지금 있는 지표로 뺀다.** 같은 요청의 트레이스나 같은 구간의 합으로 뺀다.

| 차 | 무엇 |
|---|---|
| `http.server.requests` − Σ `gen_ai.client.operation{gen_ai.operation.name=chat}` − Σ `db.vector.client.operation` | ≈ 우리 처리. JDBC 조회도 여기 섞인다(JDBC span 없음). 질의 임베딩은 `db.vector` 안에서 돌므로 `gen_ai` 는 chat 만 뺀다 |
| `spring.ai.chat.client` − `gen_ai.client.operation` | 구조화 출력 파싱·advisor |
| `gen_ai.client.operation` − `okhttp.requests` | SDK 직렬화·재시도 대기 |
| `okhttp.requests` | 네트워크 + 프로바이더 큐·추론 — 프로세스 안에서는 못 나눈다(SDK 클라이언트가 OkHttp `EventListener` 를 열어 두지 않음). 네트워크 왕복은 따로 `curl -w` 로 잰다 |

차원별로는 `lia.dimension{dimension}` 이 그 차원의 `gen_ai`·`db.vector` span 을 품는다.

p95·p99 는 `_bucket` 이 있어야 나온다. 그래서 `http.server.requests`·`gen_ai.client.operation`·`okhttp.requests`·`spring.ai.chat.client`·`lia.dimension` 에 `management.metrics.distribution.slo` 로 버킷 경계를 둔다. 기본 히스토그램은 버킷이 70여 개라 쓰지 않는다.

**순수 추론 근사 — 스트리밍(미구현).** `.stream()`(Spring AI `ChatClient` Flux)을 쓰면 LLM 호출 구간을 둘로 쪼갠다. 최종 응답은 버퍼링해 구조화 JSON으로 돌려주더라도 **내부 스트리밍으로 TTFT를 계측**한다.

- **TTFT**(첫 토큰까지) ≈ 네트워크 + 큐 + **prefill**(프롬프트 처리)
- **생성 시간**(첫~마지막 토큰) ≈ 실제 토큰 생성. `생성시간 / output_tokens` = **토큰/초 처리량**

**우리 오버헤드는 자동으로 갈린다:** `총 − LLM span = RAG 검색 + 프롬프트 조립 + 인용검증`. `dimension` 태그로 Layer A(저장본, **추론 0**) vs Layer B(Opus) 구분. 포괄 질문은 `추론 계열 = Σ(llm.call span)`(IMPACT+ACTION).

> **⚠️ 대기시간 ≠ 추론시간.** single-flight로 99요청이 1계산을 기다리면 그 99개의 *API 지연*은 크지만 *추론은 0*이다 — 그냥 기다린 것. 집계 지표(`query.latency`)만 보면 "느리다"로 오독한다. **`llm.singleflight.wait` span/지표를 `llm.call`과 분리**해야 "기다린 거지 추론이 느린 게 아니다"가 보인다.

**분해용 지표(계획 — 미구현):**

| 지표 | 의미 |
|---|---|
| ~~`query.latency{endpoint,dimension}`~~ | 총 API 지연 → `http.server.requests` · 차원별 `lia.dimension` |
| ~~`llm.call.latency{model,dimension}`~~ | LLM 호출 구간 → `gen_ai.client.operation` |
| `llm.ttft{model}` | 스트리밍 시 TTFT — prefill+큐 근사 |
| `llm.singleflight.wait` | 병합 대기(추론 아님, 별도) |
| ~~`rag.retrieve.latency{namespace}`~~ | 벡터 검색 → `db.vector.client.operation` |

항상 `query.latency = 우리 오버헤드(RAG+조립+검증+대기) + Σ llm.call.latency` 로 분해된다.

---

## 4. 로그 (Logs) — Grafana Loki

> **상태: 미착수(⬜ 증분 2).** 지금 로그는 컨테이너 표준 출력(`docker compose logs core`)과 cron 이 남기는 배치 파일 `/var/log/lia/ingest.log`(logrotate 주 1회·8주 보관)뿐이다. JSON 구조화·trace-id 상관·Grafana 조회·도메인 이벤트 로그는 없다. 아래는 계획이다.

세 기둥에서 로그의 역할은 다르다. **지표**=집계 숫자, **추적**=요청 경로, **로그**=이벤트 원본("무슨 일이 있었나"의 상세). 셋을 **Grafana 한 UI**에서 `trace-id`로 오간다 — Prometheus(지표) · Loki(로그) · Tempo(추적).

**스택.** 구조화 JSON 로그(Logback) → **Loki** 적재 → Grafana 조회. Loki는 로그 *본문*을 색인하지 않고 **라벨만 색인**해 경량이다(ELK/Elasticsearch 대비 운영 부담↓ — 우리 규모엔 이게 맞다). AWS 배포 시 관리형 대안은 CloudWatch Logs.

**상관(correlation).** MDC에 `trace-id`·`span-id`를 주입해 로그 라인이 추적과 연결된다. Grafana에서 느린 span → 그 요청의 로그로 원클릭.

**레벨·이벤트 정책.** 도메인 사건을 *구조화 이벤트*로 남긴다:
- `resolution=NOT_FOUND_YET/UNVERIFIED`(fail-closed) — WARN
- `grounding.blocked`(인용 없는 주장 차단)·`regenerate`(재생성) — INFO/WARN
- `ingest.upsert.conflict`·`notify.duplicate` — WARN/ERROR → Grafana 알림 연동

**운영 로그 · 감사 로그 · 평가 기록 — 분리한다.**
- **운영 로그**(Loki): 디버깅·성능. 보존 TTL(예: 30일), 휘발.
- **감사 로그**(미구현): 법률 서비스 책임성 — 답변의 인용·모델·프롬프트 버전을 **append-only 영구** 기록. 상세: [[concurrency-and-reliability]] §4 감사 로그.
- **평가 기록**(D83): 품질 측정 — DB 에 비동기로 쓰고 일회성 `eval` 컨테이너가 집계한다. 원문은 마스킹한 표본만 30일. 규칙: [[rag-evaluation-framework]] §7.

> **⚠️ D41 — 로그가 최소수집의 뒷문이 되지 않게.** ① 로그에 `userId`·프로필 원본을 남기지 않는다 — **프로필 해시·trace-id만**. ② 자연어 질의 원문에 개인정보가 섞일 수 있다 → 질의 전문을 기본 로깅하지 않거나 마스킹, 보존을 짧게. ③ 감사 로그도 근거·인용만, 개인 식별 최소.

---

## 5. 부하 테스트 (k6) — before/after로 증명

> **상태: 도구 준비 완료, 결과 없음.** 모의 LLM 서버(§5.1)·로컬 부하 스택(§5.2)·로그인(§5.3)·부하 모델(§5.4)에 k6 시나리오(지속 부하·단계 부하·스탬피드)와 사용자 시드가 있다. 목표·기준·실행법·결과 기록은 [[loadtest/README|부하 테스트 기록]]. 적재 중 조회·알림 팬아웃 시나리오와 아래 `ingest.upsert.conflict`·`notify.*` 지표는 미구현(§2 계획)이다.

각 동시성 결정은 **가설 → k6 재현 → 지표 확인 → 기법 적용 → 재측정** 루프를 거친다.

| 시나리오 | 재현 | 측정 | 판정 |
|---|---|---|---|
| **동일 요청 스탬피드** | M VU가 **동일 Layer B 질의**를 동시 발사(답변 캐시는 없다 — D69) | `llm_calls` 행 수 vs 요청 수 | 100요청→100호출이면 스탬피드 확정. single-flight 후 100→1이어야 함 |
| **지속 부하** | 목표 RPS 유지 | `http_server_requests_seconds` p99, `llm_call_costs` 비용 | SLO 내인가 |
| **적재 중 조회** | 배치 실행 중 조회 병행 | 조회 정확성·`upsert.conflict` | 읽기 일관성·경합 |
| **알림 팬아웃** | 시행일 도래 이벤트에 대량 구독 | `notify.duplicate`·`delivery.lag` | 정확히 한 번 지켜지나 |

**핵심:** single-flight를 "넣으면 좋겠지"로 넣지 않는다. 스탬피드 시나리오로 **100:100을 먼저 관측**하고, 적용 후 **100:1을 증명**한다. 그게 이 기법이 정당한 유일한 근거다.

### 5.1 모의 LLM 서버 (`ops/loadtest/mock-llm/`)

부하 중 실제 Anthropic·OpenAI 는 부르지 않는다 — 비용, 제공사 속도 제한, 결과 재현성 때문. core 는 base-url 만 mock 으로 돌린다(키도 더미로 덮어 실제 과금 경로를 막는다).

```bash
docker compose exec -T db psql -U lia -d lia -At < ops/loadtest/mock-llm/export-vectors.sql > ops/loadtest/mock-llm/vectors.txt
node ops/loadtest/mock-llm/server.mjs                     # :8090
node --test "ops/loadtest/mock-llm/*.test.mjs"
# core: --spring.ai.anthropic.base-url=http://localhost:8090 --spring.ai.openai.base-url=http://localhost:8090/v1
#       --spring.ai.anthropic.api-key=mock --spring.ai.openai.api-key=mock
```

mock 과 core 가 떠 있으면 `ops/loadtest/mock-llm/verify.ps1` 이 정상 경로(REFERENCE·DISCOVERY)와 오류 주입(CLASSIFY 50%)을 돌리고, 각각 mock 카운터와 `llm_calls` 를 나란히 찍는다(PowerShell).

- **질의 규칙:** 「법령명」이 있으면 REFERENCE(그 제목으로 해소), 없으면 DISCOVERY. 정확한 제목은 `GET /api/v1/laws` 에서.
- **임베딩:** 로컬 DB 실제 벡터 64개 중 입력 해시로 고른다. 랜덤 벡터면 코사인≈0 이라 발견 후보가 0건이다.
- **지연:** `fixedMs + 출력 토큰 × msPerOutputToken`. Opus 지연은 출력 토큰 수가 거의 정한다(P0 실측 — 아래 표).
- **조건 설정:** `POST /__mock/reset` 본문으로 실행마다 정한다(예: `{"*":{"errorRate":0.05},"PERSONALIZED":{"fixedMs":5000}}`). 오류는 요청 번호 기반이라 5%면 정확히 20건당 1건이고, `X-Should-Retry: false` 로 SDK 재시도가 건수를 불리지 않는다.

| 경로(`llm_calls.purpose`) | P0 실측(실제 API, 1~2회) | mock 기본값 |
|---|---|---|
| CLASSIFY (Haiku) | POST 1.5~2.1s, 출력 120~170 토큰 | 0.3s + 10ms/토큰 |
| PERSONALIZED (Opus) | POST 22.05s, 출력 2674 토큰(thinking 포함) | 0.3s + 8ms/토큰, 2000~3400 토큰 |
| DISCOVERY_EMBED | POST 0.32s(첫 호출 2.36s) | 0.32s |
| ACTION_REVISION·SUMMARY·DIFF | 미측정 | 추정값 |

P0 는 표본이 1~2회라 평균 근처일 뿐 꼬리 지연(p99)은 모른다. 결과는 "지연 N초 가정에서"처럼 조건과 함께 적는다.

**정합성(V4·V5):** `GET /__mock/counters` 의 경로별 값과 `llm_calls WHERE called_at >= startedAt` 를 맞춘다 — `requests − retries` = 행 수, `ok` = `succeeded` 행 수, `inputTokens`·`outputTokens` = 토큰 합(EMBED 는 DISCOVERY_EMBED 와). `lia_records_dropped_total{record="llm_call"}` 이 0 이어야 비교가 성립한다.

### 5.2 로컬 부하 스택 (`docker-compose.loadtest.yml`)

개발 스택과 **프로젝트·DB 볼륨·포트를 모두 나눈** 별도 스택이다. 부하로 쌓이는 `llm_calls`·분석 기록이 개발 DB 를 더럽히지 않고, 두 스택을 동시에 띄울 수 있다.

```bash
F="-p lia-loadtest -f docker-compose.yml -f docker-compose.observability.yml -f docker-compose.loadtest.yml"
docker compose $F up -d db
# 개발 DB 를 복제한다(처음 한 번, 또는 초기 상태로 되돌릴 때)
docker exec legislativeimpactanalyzer-db-1 pg_dump -U lia -Fc lia \
  | docker exec -i lia-loadtest-db-1 pg_restore -U lia -d lia --clean --if-exists --no-owner
docker compose $F up -d --build --wait mock-llm mock-oauth core prometheus grafana tempo postgres-exporter cadvisor
powershell -File ops/loadtest/mock-llm/verify.ps1 -CoreUrl http://localhost:18080 -MockUrl http://localhost:18090 -DbContainer lia-loadtest-db-1
docker compose $F down        # 볼륨(lia-loadtest_lia_pgdata)은 남는다
```

| 서비스 | 호스트 포트 | 비고 |
|---|---|---|
| core | 18080 | CPU 2 · 메모리 4g 제한, `-Xmx512m`, 키는 `mock`, 일일 한도 해제 |
| mock-llm | 18090 | `ops/loadtest/mock-llm` 을 읽기 전용으로 마운트 — `vectors.txt` 가 있어야 한다 |
| mock-oauth | 18091 | 로그인용 모의 OAuth2 제공사(§5.3) |
| db | 15432 | CPU 2 · 메모리 1g 제한(RDS db.t4g.micro) |
| Prometheus | 19090 | 원격 쓰기 수신 켬 — k6 `K6_PROMETHEUS_RW_SERVER_URL=http://localhost:19090/api/v1/write` |
| Grafana | 13001 | |
| Tempo | 13200 | |

- **Prometheus 설정은 `ops/loadtest/prometheus.yml`** 을 쓴다. 개발용은 `core:8080` 과 `host.docker.internal:8080` 을 함께 수집해, core 가 컨테이너로 뜨면 요청 수(V1)가 두 배로 잡힌다.
- **core 제한값**은 운영 인스턴스 크기에 맞춘 출발점이다. 바꾸면 결과에 함께 적는다.

### 5.3 부하 스택 로그인 (`ops/loadtest/mock-oauth/`)

Layer B 는 로그인 사용자만 탄다. 부하 스택은 core 의 `google` 등록을 mock-oauth 로 돌려, VU 마다 다른 계정으로 **실제 OAuth2 로그인 흐름**을 밟는다(성공 핸들러·세션 쿠키·CSRF 그대로, core 코드 변경 없음). scope 에서 `openid` 를 빼 OIDC 대신 user-info 경로로 로그인한다.

1. `GET :18080/oauth2/authorization/google` → 302 (Location 은 `:18091/oauth/authorize?...`)
2. 그 주소에 `login_hint=<subject>` 를 붙여 요청 → 302 로 core 콜백(`code=<subject>`)
3. 콜백 요청 → `JSESSIONID` 발급, 302 `{frontend-url}/login/done` (따라가지 않는다)

subject(`user-<숫자>`)가 곧 code·access token 이라 mock 은 상태가 없다. 숫자뿐인 실제 구글 sub 는 거부해, 개발 DB 에서 복제된 실제 계정으로는 로그인할 수 없다. core·mock-oauth 포트는 `127.0.0.1` 에만 연다. kakao·naver 등록은 `.env` 에 키가 있어도 끈다. 같은 subject 는 언제나 같은 계정(`accounts.provider_id`)이다. 쓰기 요청은 `XSRF-TOKEN` 쿠키 값을 `X-XSRF-TOKEN` 헤더로 보낸다. 쿠키가 없으면 첫 쓰기가 403 을 받으면서 발급된다.

```bash
node --test "ops/loadtest/mock-oauth/*.test.mjs"
node ops/loadtest/mock-oauth/verify.mjs http://localhost:18080 lia-loadtest-db-1   # 로그인·계정 분리·재로그인 멱등·CSRF·PERSONALIZED 기록 — k6 와 동시에 돌리지 않는다(PERSONALIZED 를 시각으로만 센다)
```

### 5.4 부하 모델 — VU 가 누구로, 무엇을, 얼마나 자주

운영 트래픽 기록이 아직 없어 비율·생각 시간은 **가정**이다. 결과는 "사용자 30:40:30 · 질의 15:80:5 가정에서"처럼 조건과 함께 적는다.

| 사용자 유형 | 비율 | 행동 | 생각 시간 |
|---|---|---|---|
| 둘러보기(익명) | 30 | `/data-status` → `/laws/trending` → `/laws` → `/laws/{id}/{efYd}` → `POST …/views` | 3~8초 |
| 익명 분석 | 40 | 법령 상세 → `POST /analyses` 1~2회 | 10~30초 |
| 로그인 사용자 | 30 | 로그인(§5.3) → `POST /analyses`(Layer B) → 북마크·구독 PUT → 기록·알림 GET | 10~30초 |

질의는 `ops/loadtest/k6/queries.json` 에서 고른다. 정답 라벨이 없는 부하 전용 풀이다(RAG 평가 세트 `offline-gold.json` 과 별개).

| 종류 | 비율 | 풀 | 내용 |
|---|---|---|---|
| 법령 지정 `named` | 15 | 30 | 「법령명」 + 변경·요약·영향·준비 질문. 시행예정본과 시행중본이 함께 적재된 법령만(기준선이 없으면 Layer B 가 `BASELINE_NOT_LOADED`) |
| 탐색 `discovery` | 80 | 70 | 평가 세트의 탐색 14 + 프로필 목적 8개에 7개씩 |
| 거부·무관 `refuse` | 5 | 11 | 평가 세트의 REFUSE·NO_MATCH |

- mock 은 「」 유무로만 분류하므로 `refuse` 도 mock 에선 탐색 경로를 탄다 — 거부 처리 비용은 재현하지 않고 입력 분포만 맞춘다.
- 풀을 고치면 `node ops/loadtest/k6/check-queries.mjs` 로 확인한다: `named` 는 그 법령으로 RESOLVED, `discovery` 는 후보 1건 이상, `refuse` 는 200.

---

## 6. 트리거 임계 (초기값 — 실측으로 조정)

| 기법 | 신호 | 초기 임계 |
|---|---|---|
| **single-flight** | 같은 질의·법령·프로필의 동시 요청(`query_events`·`llm_calls` 시각 겹침 — 측정 방법은 도입할 때 정한다) | 동일 키 동시요청이 관측되고 중복 비율 > 5% |
| **격리수준 상향** | `ingest.upsert.conflict` | 경합 > N/일 또는 이상 데이터 1건이라도 |
| **outbox 강화** | `notify.duplicate` | > 0 (정확히 한 번은 타협 없음) |
| **모델 티어 조정** | `llm_call_costs`(Opus) · 비용 | 예산 초과 추세 |

임계는 **가정이지 규정이 아니다.** 계기판이 서고 실측이 쌓이면 이 표를 갱신한다.

---

## 7. 단계

1. ✅ Actuator + Micrometer + Prometheus 지표 노출(Boot 기본 + 커스텀).
2. ✅ `docker-compose.observability.yml` — Prometheus·Grafana·Tempo·postgres-exporter(로컬). 운영은 `ops/deploy/docker-compose.prod.yml`(postgres-exporter 없음).
3. ✅ Grafana 대시보드 4개: `LIA · Overview`(지연·JVM), `LIA · Requests`·`LIA · Token & Cost`(D83), `LIA · Batch`(D63). 경보 11개(배치 6·서비스 5, Discord).
4. 🟡 Micrometer Tracing + OTLP → Tempo ✅. 구조화 JSON 로그 → **Loki**(trace-id 상관) ⬜.
5. 🟡 k6 스탬피드 시나리오 ✅(`stampede`) — 스탬피드 **관측** ⬜(기법 적용은 그 다음).

> 관측이 서기 전에는 [[concurrency-and-reliability]]의 기법을 **넣지 않는다.** 이 문서가 그 순서를 강제한다.
