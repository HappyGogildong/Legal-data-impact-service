---
title: "009 · 배치 지표 패널이 늘 비어 있음 — 일회성 배치는 긁히지 않는다"
status: Resolved
date: 2026-11-28
tags: [troubleshooting, observability, prometheus, batch]
---

# 009 · 배치 지표 패널이 늘 비어 있음 — 일회성 배치는 긁히지 않는다

| | |
|---|---|
| 유형 | 관측 · 수집 경로 |
| 발생 시점 | 2026-11-28 (운영 Grafana 점검) |
| 관련 | PR #110 · #112 · 파일 `core/src/main/resources/application-batch.yml` · `ops/deploy/docker-compose.prod.yml` · `ops/observability/grafana/provisioning/dashboards/lia-batch.json` · [[observability]] |

## 1. 문제 정의

운영 Grafana `LIA · Batch` 의 적재 단계별 지연 패널(`lia_normalize_seconds` 등)이 **한 번도 값을 그린 적이 없었다**. 오류는 없다 — 쿼리는 정상이고 결과만 비어 있다. 배치 트레이스도 서비스 요청과 같은 10% 샘플링이라, 하루 한 번 도는 배치의 기록은 대부분 남지 않았다.

조용한 이유: 배치 실행 기록(`ingest_runs`)은 Postgres 로 따로 보이고 있어 "배치는 관측되고 있다"고 여겼다. 비어 있던 건 Prometheus 쪽 지표뿐이었다.

## 2. 가설

1. **지표 이름이 다르다** — 대시보드 쿼리와 코드의 `Observation` 이름이 어긋났다
2. **수집 경로가 없다** — 배치 프로세스에서 Prometheus 가 지표를 가져갈 곳이 없다
3. **수집 주기보다 짧게 끝난다** — 긁을 곳이 있어도 15초 안에 끝나는 명령은 최종값을 잃는다

## 3. 메트릭/실측 기반 원인 확인 (근거)

- `application-batch.yml` — `spring.main.web-application-type: none`. 배치는 웹 서버 없이 뜨므로 `/actuator/prometheus` 가 없다 → **가설 2 확인**.
- 운영 Prometheus 수집 대상(`prometheus.prod.yml`)은 `lia-core`(서비스)뿐, 수집 간격 15초. 배치는 cron 이 `compose run --rm ingest` 로 띄우는 일회성 컨테이너다 → 엔드포인트를 열어도 대상 목록·주기 모두 맞지 않는다 → **가설 3 확인**.
- 같은 이름을 서비스 쪽에서 긁으면 값이 있다 → 가설 1 기각(이름은 맞다, 배치에서 나가지 않을 뿐).

해결 후보 둘을 운영과 같은 버전(Prometheus 2.55.1·Pushgateway 1.10.0·Micrometer 1.16.0)으로 로컬에 띄워, **같은 지표를 두 경로로 동시에** 보냈다. 실험 코드는 배치와 같은 방식(`Observation` → 타이머, 카운터)이고 "배치 실행 두 번"(카운터 1 → 2)을 흉내 냈다.

| 항목 | Pushgateway | OTLP 수신(Boot 기본) | OTLP(초 단위 설정) |
|---|---|---|---|
| 타이머 이름 | `lia_normalize_seconds_*` — 지금과 같음 | `lia_normalize_milliseconds_*` | `_seconds_sum`·`_count`, `_max` 없음 |
| `job` 라벨 | 설정한 이름 | `service.name`, `target_info` 추가 | 같음 |
| 두 실행에 걸친 `increase()` — 실제 3건 | **1.1** | **1.8** | 1.8 |
| 마지막 실행 평균(`sum/count`) | 0.0322초 | — | 0.0322초 |
| 안정성 | 정식 | 기동 로그 "Experimental OTLP write receiver enabled" | 같음 |

**두 방식 공통 함정:** 실행마다 프로세스가 새로 떠 카운터가 0부터 다시 센다. 새 값이 이전 값보다 크면 Prometheus 가 리셋을 알아채지 못해, 실행을 넘는 `rate()`·`increase()` 가 틀린다(3 → 1.1·1.8).

## 4. 해결 방안 비교

| 안 | 내용 | 판단 |
|---|---|---|
| A. 배치에 엔드포인트를 열고 긁기 | 배치를 웹으로 띄움 | ✗ 15초 안에 끝나는 명령은 최종값을 잃는다. 일회성 컨테이너라 대상 주소도 매번 다르다 |
| B. OTLP 수신 | 배치가 Prometheus 로 직접 밀어 넣음 | ✗ 지표 이름이 바뀐다(문서·대시보드 수정), 해당 버전에서 실험 기능 |
| **C. Pushgateway** | 배치가 Pushgateway 에 밀고, Prometheus 가 그것을 긁음 | ✓ 채택. 이름 그대로, 정식 기능. 종료 시 `put` 으로 마지막 실행 값이 남는다 |
| D. DB 실행 기록만 | `ingest_runs`·`ingest_task_attempts` 로 대신 | 누적 통계는 이미 여기 있다 — 유지하되 단계별 지연·기록 누락은 지표로만 보인다 |

누적 통계(일별 처리 수·실패율)는 DB 를 기준 출처로 두고, Prometheus 대시보드는 **마지막 실행 값(`sum/count`)** 으로 설계한다 — 카운터 리셋 함정을 피한다.

## 5. 최종 적용·검증

- PR #110 — `prometheus-metrics-exporter-pushgateway` 의존성, `management.prometheus.metrics.export.pushgateway`(`job: lia-ingest`·`push-rate: 30s`·`shutdown-operation: put`), compose 에 `pushgateway`, Prometheus 수집에 `honor_labels: true`. 배치 트레이스 샘플링 1.0. 대시보드에 "마지막 실행 지표" 줄(푸시 후 경과·실행 소요·기록 누락·작업 종류별 처리 수와 평균·단계별 평균 지연).
- 검증 중 함께 찾은 결함:
  - 배치가 같은 이름의 JVM 지표를 밀어 서비스 패널에 섞임 → `job="lia-core"` 필터.
  - 배포 때 Prometheus 가 바뀐 마운트 설정을 다시 읽지 않음 → `lia up` 이 `SIGHUP` 을 보냄.
  - PR #112 — 작업 span 이 실행 span 아래로 묶이지 않음(`parentObservation`), 실패 기록의 `list_complete` 누락, 미룬 작업 집계 오류.

**검증:**
- 로컬 `ingest notify --dry-run`(외부 호출 없음) — 종료 시 `lia_batch_run_seconds_*`·`push_time_seconds` 가 Pushgateway 에 들어오고 `job=lia-ingest` 로 긁힘. 새 패널이 값을 그림(실행 소요 50.7ms·기록 누락 0).
- Pushgateway 를 끈 채 실행 — 푸시 실패가 로그에 남을 뿐 종료 코드 0, 실행 기록 SUCCESS.
- 통합 테스트 `IngestJobIntegrationTest`(작업 span 부모·실패 기록 목록 완주)·`TaskQueueIntegrationTest`(미룬 작업 집계).
- 운영 값은 배포 뒤 첫 04:00 배치에서 확인한다.
