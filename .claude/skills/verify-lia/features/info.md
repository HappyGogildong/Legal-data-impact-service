# 안내 — 데이터 현황

## Sub-features

- 데이터 현황(법령 정보 갱신 시각 · 수록 시행예정 법령 수 · 출처)
- 서비스 설명·개인정보처리방침 요약

## How to get to it (user POV)

머리 메뉴 "안내" 또는 `/info`.

## Driving it with drive.mjs

`node .claude/skills/verify-lia/scripts/drive.mjs info` — `GET /api/v1/data-status` 의 `pendingLawCount` 가 `region "데이터 현황"` 안에 `N건` 으로 보이는지 본다. 끝 상태: `1-info.png`.

## Gotchas

- 갱신 시각은 KST 로 표시되고 API 는 UTC(`lawsUpdatedAt`)라 문자열로 바로 비교하지 않는다.
