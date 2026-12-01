# 홈 — 곧 시행되는 법령

## Sub-features

- 질문 입력(`search "질문"`) — [ask.md](ask.md)
- 예시 질문 버튼(`list "예시 질문"`) — 누르면 유료 분석
- 곧 시행되는 법령 목록과 D-day, "전체 보기" → `/laws`

## How to get to it (user POV)

`/` 를 연다. "곧 시행되는 법령" 칸에서 법령 이름을 누르면 그 시행본 상세로 간다.

## Driving it with drive.mjs

`node .claude/skills/verify-lia/scripts/drive.mjs home` — `GET /api/v1/laws` 첫 항목 제목이 `region "곧 시행되는 법령"` 안 링크로 보이는지 확인하고 눌러 `heading level 1` 이 같은 제목인지 본다. 끝 상태: 상세 화면(`2-detail.png`).

## Gotchas

- 목록은 오늘 날짜 기준이라 날마다 바뀐다. 제목을 하드코딩하지 않는다.
- 같은 제목이 여러 시행일로 있을 수 있어 `exact: true` 로 고른다.
