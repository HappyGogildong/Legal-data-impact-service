#!/usr/bin/env bash
# 비밀값 파일(D94)을 읽어 환경변수로 export 한다 — lia 가 source 해서 쓴다.
# 파일을 source 하지 않고 '이름=값' 줄로만 읽는다: 값 속의 $ · 따옴표 · 공백이 셸로 해석되지 않게.
load_secrets() {
  local file="${LIA_SECRETS_FILE:-/etc/lia/secrets.env}" line number=0
  [[ -r "$file" ]] || { echo "비밀값 파일을 읽을 수 없다: $file (root 로 실행했는지 확인)" >&2; return 1; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    number=$((number + 1))
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    # 줄 내용은 비밀값일 수 있어 줄 번호만 알린다
    [[ "$line" =~ ^[A-Z][A-Z0-9_]*= ]] || { echo "$file ${number}번째 줄이 '이름=값' 형식이 아니다" >&2; return 1; }
    export "${line%%=*}=${line#*=}"
  done < "$file"
}
