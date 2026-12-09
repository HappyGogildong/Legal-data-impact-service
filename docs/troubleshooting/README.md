---
title: 트러블슈팅 사례
status: Living
date: 2026-08-14
tags: [troubleshooting, debugging, postmortem]
related:
  - "backend/observability.md"
  - "adr/decision-log.md"
---

# 트러블슈팅 (Troubleshooting)

실제로 부딪힌 문제를 **[문제 → 원인 추적 → 해결 → 검증 → 재발 방지·후속]** 5단계로 기록한다. 각 사례는 **재현·근거·검증**이 있어야 한다 — 추정이나 각색은 쓰지 않는다([[observability|측정 선행]] 원칙, D48). 추정이 섞이면 그 문장에 "(추정)"을 붙인다.

형식: [`_template.md`](_template.md). 해당 없는 칸은 지운다. 시간 순 기록이 원인 이해에 필요한 장애형 사례(예: 010)는 1장에 타임라인을 덧붙인다.

### 상태

| `status` | 뜻 |
|---|---|
| `Investigating` | 재현·근거는 있고 원인을 찾는 중 |
| `Diagnosed` | 원인 확정, 아직 고치지 않음 |
| `Resolved` | 수정하고 검증까지 마침 |
| `Accepted` | 고치지 않기로 함 — 3장에 이유·완화책·다시 볼 조건 |

### 심각도

| `severity` | 기준 |
|---|---|
| `S1` | 데이터 손상·유실, 서비스 중단, 보안 |
| `S2` | 기능이 틀린 결과를 냄(조용한 실패 포함) |
| `S3` | 성능·관측·배포 문제, 결과는 맞음 |
| `S4` | 잠재 위험 — 운영에서 아직 관측되지 않음 |

### 절차

1. 재현이나 근거를 확보하면 바로 `NNN-kebab-요약.md`로 만든다(`status: Investigating`). 재현 스크립트는 `tools/repro/NNN-…/`.
2. 원인·해결·검증이 진행될 때마다 `status`를 바꾼다.
3. 아래 사례 표에 한 줄을 추가한다.
4. 사례 문서는 코드 수정과 다른 커밋으로 올리고, 사례 문서와 수정 PR이 서로 링크한다.
5. 머지 뒤 Obsidian에 동기화한다.

2026-12 이전 사례(001~011)는 이전 형식 그대로 둔다.

## 사례

| # | 사례 | 유형 | 핵심 |
|---|---|---|---|
| [001](001-lawapi-display1-single-object.md) | 국가법령정보 `display=1` 단일 객체 함정 | API 통합 | 예외 없이 **조용한 0건** → 응답 구조가 건수에 따라 달라짐 |
| [002](002-delegation-regex-korean-morphology.md) | 위임조항 정규식 한글 형태소 누락 | 파싱 | `정한다` ≠ `정하는` — 단위 테스트가 포착 |
| [003](003-boot4-tracing-autoconfig-moved.md) | Boot 4.0 트레이스가 Tempo에 안 뜸 | 관측·Spring 4 | 자동설정이 starter-actuator에서 분리 → `starter-opentelemetry` 필요 |
| [004](004-jejeong-law-no-baseline-english-envelope.md) | 제정 법령 현행본 부재 → 영문 `Law` 봉투 | 커넥터·도메인 | "환경 차이"로 보인 간헐 실패가 실은 **날짜 의존 데이터** |
| [005](005-article-text-number-duplication.md) | 조문 본문에 항·호·목 번호가 두 번 | 파싱·RAG 청킹 | 번호 필드까지 평탄화 → 줄의 46.7%가 번호만 → 청킹 **줄 경계·오버랩 붕괴**, 포함 검사 테스트는 통과 |
| [006](006-current-law-by-promulgation-date.md) | 현행본이 미래본 — `target=law` 는 공포일 기준 | 커넥터·도메인 | 같은 "현행"도 **기준 시점이 다르다**(공포일 vs 시행일) |
| [007](007-eflaw-list-needs-nw.md) | 시행예정 목록이 `nw` 없이 조용히 0건 | API 통합 | API **기본값 변화**가 정상 봉투의 0건으로 — 0건이 "완주"로 판정되면 철회까지 |
| [008](008-same-day-promulgations.md) | 같은 시행일 공포본 여럿 — 첫 행만 쓰면 바뀐 조문이 0 | API 통합·도메인 | 식별 키 가정(D43)이 깨진 경고를 **첫 운영 dry-run** 에서 발견 — 변경 표시가 공포본 하나에만 붙는다 |
| [009](009-batch-metrics-not-scraped.md) | 배치 지표 패널이 늘 비어 있음 | 관측 · 수집 경로 | 웹 서버 없는 일회성 배치는 **긁힐 곳이 없다** → Pushgateway. 두 방식 모두 실행마다 카운터가 리셋돼 `increase()` 가 틀림(3 → 1.1) |
| [010](010-first-auto-deploy-failures.md) | 수동 배포 자동화와 첫 자동 배포 실패 2건 | 배포 자동화 · CI | 제약(권한·배치·옛 빌드·가시성)을 장치로. `workflow_call` 은 secret 을 **넘겨야** 읽힘, 헬스는 문자열 아닌 JSON 판정 |
| [011](011-batch-queue-cross-run-same-law.md) | 다른 배치 실행이 같은 법령을 동시에 처리 | 동시성·형식 검증 | 워커 종료 대기를 포기한 뒤 잠금이 풀려 다음 실행이 같은 법령을 가져간다 — **TLA+ 모델 검사**로 발견, 미수정 |

## 부하 테스트 시 추가 예정 (감지 신호 매핑)

아직 런타임 부하를 걸지 않아 아래 성능·동시성 유형은 **미발생**이다. 발생하면 이 폴더에 5단계로 기록한다. 각 유형의 1차 감지 신호는 이미 [[observability]]·[[concurrency-and-reliability]]에 정의돼 있다 — *어떻게 진단할지*는 이미 준비됐고, *무엇이 일어났는지*만 실측으로 채운다.

| 유형 | 1차 감지 신호(계획) | 관련 |
|---|---|---|
| 캐시 스탬피드 (중복 LLM 호출) | 같은 질의 동시 요청 수 vs `llm_calls` 행 수 + k6 100:100 | concurrency §1 |
| Connection Pool starvation | HikariCP `active`/`pending`, `http_server_requests_seconds` p99 | observability §2 |
| Lock / Deadlock | postgres_exporter `deadlocks`(로컬만 — 운영 RDS 는 CloudWatch), `ingest.upsert.conflict`(미구현) | concurrency §2 |
| GC Pause / Memory | JVM gc pause, heap, `http_server_requests_seconds` p99 | observability §2 |

> **측정 선행(D48).** 신호 없이 기법을 넣지 않듯, 사례도 재현·근거 없이 쓰지 않는다. 이 표는 "예상 진단 경로"이지 "발생 기록"이 아니다.
