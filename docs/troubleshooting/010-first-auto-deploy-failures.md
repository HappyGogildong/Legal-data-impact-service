---
title: "010 · 수동 배포 자동화와 첫 자동 배포 실패 2건"
status: Resolved
date: 2026-11-18
tags: [troubleshooting, ci-cd, github-actions, aws, ssm]
---

# 010 · 수동 배포 자동화와 첫 자동 배포 실패 2건

| | |
|---|---|
| 유형 | 배포 자동화 · CI |
| 발생 시점 | 2026-11-18 (#92 머지 직후 첫 자동 배포) |
| 관련 | D63 · D86 · PR #92 · #93 · 파일 `.github/workflows/deploy.yml` · `ops/deploy/cd/LIA-Deploy.yaml` · `ops/deploy/cd-deploy.sh` · `ops/deploy/cd/resolve-tag.sh` · [[cloud-infra]] · [[ops-manual]] |

## 1. 문제 정의

첫 운영 투입(D63) 때 배포는 수동이었다 — 머지마다 SSM 세션으로 서버에 들어가 이미지를 받고 `lia up`. SSH 포트를 닫은 채 자동화하려면 OIDC·전용 권한 설계가 필요해 다음 단계로 미뤘다. 그 사이:

- 반복 수작업이다. ops 만 바뀐 머지(대시보드·compose)도 사람이 반영했다(#87 은 Grafana 재생성을 손으로).
- 새벽 배치 중에 배포하면 새 core 의 Flyway 마이그레이션이 진행 중인 수집과 겹칠 수 있다.

자동화(#92) 뒤 첫 실행에서는 두 가지가 실패했다.

```
CI core → deploy: Credentials could not be loaded   (INSTANCE_ID 가 빈 값)
Deploy(수동, current): 서버는 DEPLOYED tag=2dde5e5… — 3분 뒤 헬스 실패로 판정
```

## 2. 가설

자동화 설계 조건(가설이 아니라 지켜야 할 제약):

1. 배포 권한이 유출돼도 정해진 배포 외에는 할 수 없다
2. 운영 중인 작업(배치·평가)을 방해하지 않는다
3. 늦게 끝난 옛 빌드가 새 버전을 덮지 않는다
4. 결과를 사람이 확인하지 않아도 안다

첫 실행 실패 가설:

- 실패 1 — (a) IAM 신뢰 정책의 OIDC `sub` 불일치 (b) secret 이 워크플로에 전달되지 않음
- 실패 2 — (a) 서버가 실제로 기동하지 못함 (b) 헬스 판정 로직이 틀림

## 3. 메트릭/실측 기반 원인 확인 (근거)

- 실패 1 — 같은 `deploy.yml` 을 직접 실행(`workflow_dispatch`)하면 `INSTANCE_ID` 가 들어오고 역할을 받았다 → 신뢰 정책은 맞다, (a) 기각. ci-core 가 `workflow_call` 로 부를 때만 비었다. **호출된 워크플로는 environment secret 이라도 호출자가 넘겨야 읽힌다** → (b) 확인.
- 실패 2 — 서버 출력은 `DEPLOYED`, 운영 `/actuator/health` 직접 조회는 UP → (a) 기각. 응답은 `{"groups":["liveness","readiness"],"status":"UP"}` 인데 검사가 `^{"status":"UP"` 로 시작 위치를 고정하고 있었다 → **필드 순서를 가정한 문자열 비교**, (b) 확인.

## 4. 해결 방안 비교

배포 방식:

| 안 | 내용 | 판단 |
|---|---|---|
| A. SSH 배포 | Actions 가 SSH 로 접속해 명령 | ✗ 22번을 열어야 하고, 공개 레포 secret 에 셸 전체 권한의 키를 둔다 |
| B. `AWS-RunShellScript` | SSM 기본 문서로 명령 | ✗ root 로 임의 명령 — 역할이 털리면 서버 전체 |
| C. 서버 폴링(Watchtower 류) | 서버가 새 이미지를 감시 | ✗ ops 파일 갱신·배치 회피·결과 가시성이 안 된다 |
| **D. OIDC → 전용 SSM 문서** | 짧은 세션, 문서 하나·인스턴스 하나만, 입력은 정규식 | ✓ 채택(D86). 저장소에 AWS 키 0개, 22번 계속 닫힘 |

실패 수정: 1은 `secrets: inherit` 로 명시 전달, 2는 `jq -e '.status == "UP"'` 로 JSON 을 파싱해 최상위 상태 값만 판정(키 순서·공백에 무관).

## 5. 최종 적용·검증

설계 조건 → 장치(`cd-deploy.sh`·`deploy.yml`):

| 조건 | 장치 |
|---|---|
| 1 권한 제한 | 역할 `lia-github-deploy` 는 environment `production`(main) OIDC 토큰만, `LIA-Deploy` 와 인스턴스 하나에만 `ssm:SendCommand`. 문서 입력 `tag` `^([0-9a-f]{40}\|current)$`·`mode` `^(auto\|manual)$` |
| 2 운영 방해 없음 | `ingest`·`eval` 컨테이너가 끝나길 30초 간격 최대 60분 대기 → 그 뒤 `flock` 잠금(대기 중 다른 배포의 `git pull` 을 막지 않게 잠금은 대기 뒤) |
| 3 옛 빌드 차단 | 러너: ci-core SHA 뒤 main 에 core 변경이 있으면 skip. 서버: 잠금 뒤 요청 SHA 가 배포본의 조상이면 `SKIPPED`(flock 은 FIFO 가 아니라 순서가 바뀔 수 있다). 수동 실행(`manual`)은 롤백으로 허용 |
| 4 결과 가시성 | 러너가 명령 완료(최대 75분)·`DEPLOYED`/`SKIPPED` 줄·요청 SHA 일치·헬스 UP(최대 3분)을 판정, 요약을 GitHub 에 기록. 자동 롤백 없음(Flyway 는 앞으로만) |

ops 만 바뀐 푸시는 `tag=current` 로 지금 이미지를 유지한 채 같은 경로로 반영되고, `lia up` 이 Prometheus 에 `SIGHUP` 을 보낸다.

**검증:**
- #93 머지 커밋의 `CI core` → deploy(그 SHA)가 secret 을 받아 배포·헬스 UP — 수정 1 실확인. 같은 머지의 `Deploy`(push)는 skip.
- 헬스 판정 — 실제 응답은 true, DOWN·비 JSON 은 실패를 로컬에서 확인.
- 서버·러너 스크립트 테스트 `ops/deploy/cd/*.test.sh`(태그 결정·옛 SHA 건너뜀·형식 오류).
- 배치 중 급히 배포해야 할 때의 절차는 [[ops-manual]] §2 "긴급 배포".
