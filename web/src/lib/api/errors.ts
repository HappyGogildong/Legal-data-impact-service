/** 시스템 오류(4xx/5xx) — 해소 실패·근거 부족은 오류가 아니라 200 본문(service-api-spec §4.1). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type FetchResult<T> = { data?: T; error?: unknown; response: Response };

function failure(error: unknown, response: Response): ApiError {
  const detail =
    typeof error === "object" &&
    error !== null &&
    "detail" in error &&
    typeof error.detail === "string"
      ? error.detail
      : `요청 실패 (${response.status})`;
  return new ApiError(response.status, detail);
}

/** openapi-fetch 결과 → 데이터, 실패면 서버 문제 상세(RFC 9457)의 detail 로 ApiError. */
export function unwrap<T>({ data, error, response }: FetchResult<T>): T {
  if (response.ok && data !== undefined) return data;
  throw failure(error, response);
}

/** 본문 없는 성공(204)을 기대하는 호출. */
export function expectOk({ error, response }: FetchResult<unknown>): void {
  if (!response.ok) throw failure(error, response);
}

/** 세션 만료·익명 — 보호 동작에서 "다시 로그인"으로. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}
