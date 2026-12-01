# 법령 상세 — 조문 대비·조회 신호

## Sub-features

- 머리(제목·D-day·공포 정보), 쉬운 요약(있으면) 또는 개정 이유
- 시행 규칙(부칙 시행일 조항)
- 바뀐 조문 N개 — 펼치면 현행·개정 대비
- 부칙·위임 조항 접기
- "이 법령에 대해 질문하기"(유료) · "내 영향·대응 방안 보기"(로그인·유료)
- 열면 조회 신호 `POST /api/v1/laws/{id}/{efYd}/views` → `law_views_daily`

## How to get to it (user POV)

홈·목록에서 법령 이름을 누르거나 `/laws/{lawId}/{시행일}` 을 연다. `/laws/{lawId}` 는 가장 이른 시행예정본으로 넘어간다.

## Driving it with drive.mjs

`node .claude/skills/verify-lia/scripts/drive.mjs law-detail` — API 첫 항목 상세를 열어 `heading level 1` 을 확인하고, `region /^바뀐 조문/` 의 첫 버튼을 눌러 대비를 펼친다. 부작용: 열기 전·후 `sum(views) from law_views_daily where law_id=…` 가 1 늘었는지 `expect.poll` 로 확인. 끝 상태: `2-article-open.png`, `steps.json` 의 `law_views_daily a → a+1`.

## Gotchas

- 2026-12-01 실행에서 이 화면에 **hydration 불일치** 콘솔 오류가 있었다(`A tree hydrated but some attributes … didn't match`). dev 오버레이에 "1 Issue". 여정은 PASS 지만 `consoleErrors` 를 보고한다.
- 조회 신호는 로컬 DB 에 실제로 쓴다(되돌리지 않는다). 브라우저마다 한 번만 보내므로 매 실행 새 브라우저면 매번 +1.
- 쉬운 요약은 22건뿐이라 대부분 "준비 중" 문구가 보인다 — 요약이 있는 법령은 `select law_id, effective_date from law_summaries`.
