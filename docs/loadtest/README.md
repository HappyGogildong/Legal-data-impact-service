---
title: 부하 테스트 기록
status: Living
date: 2026-12-06
tags: [load-test, performance, k6]
related:
  - "backend/observability.md"
  - "verification/README.md"
---

# 부하 테스트 (k6)

서버 한 대가 **목표 부하를 견디는지**, 목표를 넘기면 **몇 명에서 느려지기 시작하고(무릎) 몇 명에서 무너지는지(한계점)**, 그때 **어느 자원이 먼저 막히는지**를 남긴다. 부하 스택·mock·로그인·부하 모델은 [[backend/observability|관측성]] §5 에 있다.

숫자는 모두 `ops/loadtest/k6/targets.json` 한 곳에 있고 k6 임계가 그 파일을 읽는다. 아래 표는 그 값의 근거다.

## 목표 부하 — 1,000명에서 100 VU 로

| 항목 | 값 | 근거 |
|---|---|---|
| 전체 사용자 | 1,000 | 가정 |
| 일간 활성(DAU) | 200 | 전체의 20% 가정 |
| 목표 동시 사용자 | **100 VU** | 전체의 10% — 일부러 넉넉하게 잡았다. DAU 로 셈하면 첨두 ≈7명(예: 세션 20분 · 하루 활동 10시간이면 200 × 20 / 600 ≈ 7) |
| VU 한 명의 요청률 | ≈0.09 req/s | 요청 한 건마다 생각 시간 한 번. 0.3 / 5.5초(둘러보기) + 0.7 / 20초(분석·로그인) ≈ 0.0895 |
| 목표 처리량 | **≈9 TPS** | 100 × 0.0895. 응답 시간(특히 Layer B ≈23.7초)만큼 실제 요청률은 이보다 낮다 |

사용자 유형 30:40:30 · 생각 시간 · 질의 15:80:5 는 observability.md §5.4 의 가정을 그대로 쓴다. VU 번호를 `(번호 − 1) × 37 mod 100` 으로 흩어 유형을 정하므로 VU 10명이어도 3:4:3 이 정확히 나온다. 로그인 사용자 VU 는 `user-<VU 번호>` 계정으로 들어간다(1,000명을 넘으면 계정을 다시 쓴다).

## 통과 기준 — 100 VU 로 10분

| 기준 | 임계 | k6 지표 |
|---|---|---|
| 읽기 API 지연 | p95 ≤ 500ms, p99 ≤ 1s | `http_req_duration{kind:read}` |
| 분석 API 서버 몫 | p95 ≤ 500ms | `analysis_overhead` |
| 오류율 | < 1% | `http_req_failed{target:core}` |
| 메모리 | 계속 늘지 않는다 | Prometheus(보고서의 힙 바닥 쿼리) |

- **읽기 API** 는 LLM 을 부르지 않는 core API 전부다. 조회 신호 POST·북마크·구독 PUT 처럼 가벼운 쓰기도 넣는다. 로그인 흐름은 VU 마다 한 번뿐이라 기준에서 빼고 경로별 표에만 싣는다.
- **분석 API 서버 몫** = 응답 시간 − 그 요청이 기다린 모의 LLM 지연의 합. mock 의 출력 토큰 수를 고정해(`targets.json` 의 `mockLlm`) 지연을 상수로 만들고, setup 이 mock 에서 그 값을 읽어 요청 종류별 기대 지연을 계산한다. 요청 종류와 그 종류가 부르는 LLM 경로는 실측으로 정했다(`analysisClasses`).

  | 요청 종류 | 부르는 경로 | 기대 지연 |
  |---|---|---|
  | 법령 지정 · 익명 | CLASSIFY | 1,750ms |
  | 탐색 · 거부(익명·로그인) | CLASSIFY → EMBED | 2,070ms |
  | 법령 지정 · 로그인(Layer B) | CLASSIFY → PERSONALIZED | 23,650ms |

  k6 가 이 분류로 센 기대 호출 수와 mock 이 받은 호출 수를 보고서에 나란히 둔다. 둘이 다르면 분류가 틀렸으니 그 실행의 overhead 는 믿지 않는다.
- **메모리:** 끝 2분의 힙 바닥(`min_over_time` 으로 본 GC 직후 사용량)이 시작 2분의 1.1배 이하이고 `jvm_gc_live_data_size_bytes` 가 계속 오르지 않으면 통과다.

## 무릎과 한계점 — 단계 부하

`capacity` 는 100 → 200 → 400 → 800 → 1,600 VU 로 올린다. 단계마다 30초 램프 후 3분 유지하고, 요청에 `step` 태그를 붙여 단계마다 위 기준을 따로 판정한다.

- **무릎** = 기준을 처음 못 지킨 단계.
- **한계점** = 오류율 5% 초과가 1분 넘게 이어지거나 서버가 응답하지 않을 때(OOM 포함). 단계별 `http_req_failed` 에 `abortOnFail` 임계를 걸고, `delayAbortEval` 을 그 단계 유지 시작 + 60초로 둔다. `delayAbortEval` 은 시험 시작 기준이라 단계마다 값이 다르다. 그 단계의 누적 오류율이 1분 치 표본 위에서 5% 를 넘으면 k6 가 스스로 멈추고 종료 코드 99 를 낸다. 서버가 멈추면 요청이 시간 초과(60초)로 실패해 같은 임계에 걸린다.
- **최대 안정 처리량(MST)** = 무릎 전까지 기준을 모두 지킨 마지막 단계의 core 요청/s. 결과의 첫 줄로 쓴다. VU 수가 아니라 처리량으로 남겨야 생각 시간 가정이 바뀌어도 비교할 수 있다. 닫힌 모델(`ramping-vus`)이라 VU 가 늘어도 응답이 느려지면 요청/s 가 더 오르지 않는다. 그 꺾임이 포화다.
- **먼저 막힌 자원:** 보고서의 Prometheus 표(core CPU, GC 정지, Non-Heap, Hikari 대기·타임아웃, Tomcat 바쁜 스레드, 힙, SUT VM CPU)와 CloudWatch(RDS CPU·연결·메모리·IOPS, t4g 크레딧), Performance Insights(쿼리별 시간·잠금 대기)를 무릎·한계점 단계의 구간으로 읽는다.
- **부하 발생기가 먼저 막히지 않았는지:** 부하 발생기 VM CPU 가 80% 를 넘긴 구간은 k6 가 병목일 수 있어 결과에서 뺀다. k6 `dropped_iterations` 는 도착률 실행기에서만 생겨 닫힌 모델인 여기서는 항상 0 이라 쓰지 않는다. 반복 소요시간(`iteration_duration`)도 생각 시간이 들어 있어 성능 지표로 쓰지 않는다.

## "서버 한 대"와 환경의 한계

운영은 EC2 t4g.medium(2 vCPU · 4 GiB) 한 대에 core(`-Xmx512m`)가 돌고, DB 는 RDS db.t4g.micro(2 vCPU · 1 GiB)다. 로컬 부하 스택(`docker-compose.loadtest.yml`)은 core 를 CPU 2 · 메모리 4g, db 를 CPU 2 · 메모리 1g 로 묶어 흉내 낸다.

결과는 아래 차이를 안고 읽는다.

- **CPU 종류:** 로컬은 x86(Ryzen 5 5600), 운영은 arm64(Graviton2)다. 코어 하나의 속도가 달라 절대값보다 단계 간 비율로 본다.
- **버스트 인스턴스:** t4g 는 vCPU 당 기준 성능이 20% 이고 그 위는 CPU 크레딧을 쓴다. 로컬 상한은 크레딧 없이 2 CPU 를 계속 준다. 그래서 오래 이어지는 부하는 로컬이 낙관적이다.
- **같은 인스턴스의 이웃:** 운영은 core 옆에 caddy·Prometheus·Grafana·Tempo 가 같은 2 vCPU · 4 GiB 를 나눈다. 로컬은 각자 따로 상한을 받는다.
- **네트워크:** localhost 라 네트워크 왕복·TLS 가 없다.
- **LLM 지연:** mock 의 고정값이다(P0 실측 1~2회 근처 — observability.md §5.1). 실제 꼬리 지연은 모른다.
- **k6 가 같은 호스트에 있다:** 아래 CPU 분리를 본다.

### CPU 분리 — 되는 것과 안 되는 것

| 방법 | 효과 | 판단 |
|---|---|---|
| compose `cpuset` | Docker Desktop VM 의 vCPU 에 묶을 뿐이다. VM vCPU 는 Hyper-V 가 호스트 논리 CPU 어디에나 올린다 | 호스트 코어 분리가 안 된다 |
| k6 프로세스 affinity(Windows) | k6 만 몇 개 코어에 묶는다. VM 은 그 코어에도 올라온다 | 분리가 안 된다 |
| `.wslconfig` `processors=N` | VM vCPU 수를 줄여 컨테이너 전체 몫을 줄인다. 위치는 여전히 떠다닌다 | 사용자 전역 설정이고 WSL·Docker 재시작이 필요해 쓰지 않았다 |
| **컨테이너 CPU 상한 합** | 상한 합 8.25 < 호스트 논리 CPU 12. 총량으로 k6·Windows 몫 3.75 이상을 남긴다 | **채택** |

남는 한계: 같은 물리 코어의 SMT 형제를 나눠 쓸 수 있고, 위치를 고정하지 못한다. 실행 중 `typeperf "\Processor(_Total)\% Processor Time" -si 5` 로 호스트 전체 CPU 를 보고, 80% 를 넘긴 구간의 수치는 k6·호스트가 병목일 수 있다고 적는다. 측정마다 3회 실행해 단계별 p95·처리량의 중앙값과 범위(최소~최대)를 적는다.

## 실행

```bash
F="-p lia-loadtest -f docker-compose.yml -f docker-compose.observability.yml -f docker-compose.loadtest.yml"
docker compose $F up -d --wait db mock-llm mock-oauth core prometheus grafana tempo postgres-exporter cadvisor
# 매 실행 전 — 사용자 1,000명과 그 북마크·구독·이력·최근 30일 조회 수를 같은 상태로 되돌린다
docker exec -i lia-loadtest-db-1 psql -U lia -d lia -v ON_ERROR_STOP=1 < ops/loadtest/seed/seed.sql
node ops/loadtest/k6/run.mjs smoke      # 10 VU · 1분
node ops/loadtest/k6/run.mjs target     # 100 VU · 10분
node ops/loadtest/k6/run.mjs capacity   # 100 → 1,600 VU, 한계점에서 스스로 멈춘다
node ops/loadtest/k6/run.mjs stampede   # 로그인 20명이 같은 Layer B 질의를 한 순간에
```

`run.mjs` 는 다음 보고서 번호를 정하고 커밋·컨테이너 id 를 넣어 k6 를 Prometheus 원격 쓰기(`testid=<번호>` 태그)와 함께 돌린다. k6 `handleSummary` 가 `docs/loadtest/reports/NNN-<시나리오>-<날짜>.md`(초안)와 `.json`(요약 원본)을 쓴다. 초안의 Prometheus 값·`llm_calls` 행 수·해석은 실행한 사람이 채운다.

- **시험용 축소:** `STEPS=10,20 RAMP_SECONDS=5 HOLD_SECONDS=40 SUSTAIN_SECONDS=20` 로 단계·시간을 줄인다. `MOCK_LLM='{"*":{"errorRate":1}}'` 이면 분석이 500 으로 실패해 중단 경로를 확인할 수 있다. `REPORT_DIR` 로 보고서를 다른 곳에 쓴다.
- **스탬피드:** `STAMPEDE_VUS` 로 인원을 바꾼다. 보고서의 PERSONALIZED 기대 수(=요청 수)와 mock 수신·`llm_calls` 행 수가 같으면 중복 호출이 그대로 나간 것이다(single-flight 없음).
- **경로 이름:** k6 `name` 태그는 Spring `uri` 라벨과 같다. 로그인 시작·콜백은 Spring 에선 `REDIRECTION`, CSRF 첫 쓰기 403 은 `UNKNOWN` 으로 잡힌다.

### AWS 에서 — 본 측정

본 측정은 운영과 같은 사양의 AWS 환경에서 한다. 위 환경 한계 중 CPU 종류·버스트 크레딧·이웃 컨테이너·k6 호스트 공유가 사라진다. 로컬 스택은 스크립트 개발과 smoke 용으로 남긴다.

| 인스턴스 | 사양 | 담는 것 |
|---|---|---|
| `lia-loadtest-sut` | EC2 t4g.medium, 크레딧 unlimited, ap-northeast-2b(운영과 같음) | 운영 compose 그대로(caddy·core·Prometheus·Pushgateway·Tempo·Grafana) + `ops/loadtest/aws/sut.override.yml` |
| `lia-loadtest-db` | RDS PostgreSQL 16 db.t4g.micro, gp3 20GB, ap-northeast-2c(운영과 같음) | 로컬 부하 DB 덤프 + 시드 |
| `lia-loadtest-loadgen` | EC2 c7g.xlarge, 같은 AZ | k6 · mock-llm · mock-oauth · Prometheus(k6 원격 쓰기 + core 수집) |

```bash
ops/loadtest/aws/stack.sh up            # 만들기·적재·기동(과금 시작). 이미지 태그 기본 main
ops/loadtest/aws/stack.sh run target    # 부하 발생기에서 run.mjs — 보고서는 버킷 reports/
ops/loadtest/aws/stack.sh reports       # 보고서를 docs/loadtest/reports 로
ops/loadtest/aws/stack.sh down          # 전부 삭제(과금 끝) — reports 먼저
```

- 접속은 SSM 이다. `stack.sh grafana` 가 부하 발생기 Grafana 를 `localhost:13000` 에 연다(대시보드 `LIA · 부하 테스트`, 보고서 번호로 거른다). 대시보드는 `ops/loadtest/grafana/dashboard.mjs` 로 만든다.

  | 줄 | 패널 | 출처 |
  |---|---|---|
  | k6 | VU, core 요청/s(MST), 오류율, 상태별 실패, 경로별 읽기 p95, 분석 서버 몫 p95·p99, Checks 통과율, 같은 경로의 k6 vs 서버 p95, 부하 발생기 CPU·메모리 | k6 원격 쓰기, node-exporter |
  | core | 프로세스 CPU · SUT VM CPU, 힙 · Non-Heap, GC 정지 최대·평균·횟수, uri 별 p95, 상태별 요청/s, Tomcat busy/max · JVM 스레드 | core actuator, node-exporter |
  | DB | Hikari active·idle·pending·max, 획득 시간·타임아웃, RDS CPU·연결 수·여유 메모리·IOPS·디스크 지연 | core actuator, CloudWatch |
  | SUT | EC2 CPU, CPU 크레딧 잔량·초과 사용, 네트워크 | CloudWatch(1분 상세 모니터링) |

- 운영 구성과의 차이로 SUT 에 node-exporter 하나를 더 띄운다(VM 전체 CPU·메모리). 쿼리별 실행시간과 잠금 대기는 RDS Performance Insights 에서 본다.
- 운영 자원과 이름·보안 그룹·IAM 역할을 나눈다. core 는 DB 마스터 계정으로 붙고, 경보 웹훅은 닿지 않는 주소다.
- 첫 실행은 JVM 워밍업·DB 캐시 때문에 느리다. 2026-12-06 smoke 첫 회는 읽기 p95 227ms · 분석 overhead p95 1,771ms 로 불통과, 바로 다음 회는 58ms · 259ms 로 통과했다. 본 측정 전에 smoke 를 한 번 돌려 데운다.
- AWS smoke 의 V1 은 k6 94 = Prometheus 94 였다.

## 측정 도구 확인(2026-12-06)

smoke 는 커밋 ca38d2c 로, 스탬피드·단계 축소 시험은 같은 부하 로직의 커밋 전 작업본으로 돌렸다.

- **V1 요청 수:** smoke(10 VU · 1분)에서 k6 `http_reqs{target:core}` 94건, Prometheus `sum(http_server_requests_seconds_count{job="lia-core",uri!~"/actuator.*"} @ 끝+10초) − sum(… @ 시작−1초)` 94건. 스탬피드(5명)에서 30 = 30. 구간 끝 값에서 시작 값을 빼는 방식이라 `increase()` 의 외삽 오차가 없다.
- **V4 LLM 호출:** smoke 에서 CLASSIFY 12 · EMBED 8 · PERSONALIZED 1 이 k6 기대 · mock 수신 · `llm_calls` 행(EMBED 는 DISCOVERY_EMBED) 모두 같았다. 스탬피드 5명은 CLASSIFY 5 · PERSONALIZED 5 로 셋이 같았다(요청 5 → Opus 호출 5).
- **단계·중단:** `capacity` 를 10 → 20 VU 로 줄여 돌리면 단계마다 기준이 따로 판정된다. mock 오류율 100% 에서는 첫 단계 유지 20초 뒤 오류율 10.7% 로 k6 가 종료 코드 99 로 멈췄고, 닿지 못한 단계는 "도달 못 함"·"표본 없음"으로 남았다.

## 보고서

| # | 날짜 | 커밋 | 시나리오 | 판정 |
|---|---|---|---|---|
