# 질문 → 분석 결과 (유료)

## Sub-features

- 홈·머리 질문 입력 → `/ask` 결과(법령 해소 → 쉬운 설명·근거 조문)
- 법 이름 없는 질문 → 후보 법령 고르기
- 법령 상세의 "이 법령에 대해 질문하기"
- 익명 하루 한도(429)

## How to get to it (user POV)

홈 `textbox "질문"` 에 입력하고 `button "질문 보내기"`.

## Driving it with drive.mjs

`node .claude/skills/verify-lia/scripts/drive.mjs ask` — **사용자 승인 후** `LIA_VERIFY_PAID=1 bash .claude/skills/verify-lia/scripts/launch.sh` 로 띄웠을 때만 돈다(아니면 즉시 FAIL). 질문 "근로기준법 뭐가 바뀌어?" 를 보내 `/ask` 로 간 뒤 응답이 끝날 때까지 기다리고 화면을 찍는다. 부작용: `llm_calls` 행 수 전·후.

## Gotchas

- 호출마다 Haiku(분류·Layer A 없으면 생성)·OpenAI 임베딩 비용이 든다. 한 번 승인 = 한 번 실행.
- 기본 launch(유료 차단)에서 이 여정은 실패가 정상이다 — 사용자에게 "유료라 돌리지 않았다"고 보고한다.
- 결과 화면의 기대 문구는 아직 고정하지 않았다(모델 출력). 첫 유료 실행 때 화면 핸들을 확인해 이 파일과 `drive.mjs` 에 더한다.
