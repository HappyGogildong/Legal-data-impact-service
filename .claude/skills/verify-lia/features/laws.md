# 법령 목록 — 기간 탭

## Sub-features

- 기간 탭(기본 · `3개월` → `?range=quarter`)
- 법령 이름 → 상세

## How to get to it (user POV)

홈 "전체 보기" 또는 `/laws`. 탭을 눌러 기간을 넓힌다.

## Driving it with drive.mjs

`node .claude/skills/verify-lia/scripts/drive.mjs laws` — `/laws` 를 찍고 `link "3개월"` 을 누른 뒤 URL 에 `range=quarter` 가 붙고, `GET /api/v1/laws?range=quarter` 의 마지막 항목이 화면에 보이는지 본다. 끝 상태: `2-laws-quarter.png`, `steps.json` 메모에 건수.

## Gotchas

- 마지막 항목은 기본 기간 밖이라 탭이 실제로 범위를 바꿨다는 증거가 된다. 기본 기간 안에 들어 있으면 증거가 약하다 — 그날 데이터를 보고 판단한다.
