---
title: 검증 기록
status: Living
date: 2026-12-01
tags: [verification, formal-verification, testing]
related:
  - "troubleshooting/README.md"
  - "backend/concurrency-and-reliability.md"
---

# 검증 (Verification)

테스트가 닿지 않는 곳을 **어떻게 증명했는지**를 남긴다. 무엇이 잘못됐는지는 [[troubleshooting/README|트러블슈팅]]에, 여기에는 검증 대상·성질·도구·범위·결과와, 그 검증이 실제로 실패할 수 있음을 보인 과정을 적는다.

각 기록은 다음을 담는다.

- **대상과 고른 이유** — 깨지면 피해가 크고 테스트가 잘 닿지 않는 곳
- **성질** — 한 줄로 쓴 약속과 깨졌을 때의 피해
- **도구와 고른 이유** — 질문(순서·모든 입력·모든 크기)에 맞는 도구
- **코드와 맞추는 방법** — 모델·명세가 코드를 따르는지, 낡았을 때 어떻게 아는지
- **검사가 실패할 수 있다는 증거** — 장치를 뺀 변형·실제 코드를 깨뜨린 실행
- **결과·범위·가정** — 무엇을 어디까지 보장하나
- **재실행** — 명령 하나

## 기록

| # | 대상 | 방식 | 결과 |
|---|---|---|---|
| [001](001-batch-queue-model-check.md) | 배치 작업 큐(동시 워커·복구·잠금) | TLA+ 모델 검사(TLC) | 성질 5개 중 4개 통과, 1개 위반 → [[011-batch-queue-cross-run-same-law\|011]] |

## 상시 검사 수단

| 수단 | 무엇을 | 위치 |
|---|---|---|
| `verify-batch-queue` skill | 배치 큐 실행 순서 — 코드가 바뀌면 다시 돌린다 | `.claude/skills/verify-batch-queue/` |
| `verify-lia` skill | 실제 core·DB 로 웹을 사용자처럼 몰아 화면·DB 부작용 증거 | `.claude/skills/verify-lia/` |
| 테스트 | 단위·Testcontainers·웹 슬라이스·E2E(모의 API) | `core/src/test/` · `web/` |
