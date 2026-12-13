/** 시스템 오류(4xx/5xx) — 해소 실패·근거 부족은 오류가 아니라 200 본문(service-api-spec §4.1). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** 문제 상세의 `error` 코드. 같은 상태(429)를 원인별로 가를 때 쓴다. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type FetchResult<T> = { data?: T; error?: unknown; response: Response };

function failure(error: unknown, response: Response): ApiError {
  const body = typeof error === "object" && error !== null ? error : {};
  const detail =
    "detail" in body && typeof body.detail === "string"
      ? body.detail
      : `요청 실패 (${response.status})`;
  const code =
    "error" in body && typeof body.error === "string" ? body.error : undefined;
  return new ApiError(response.status, detail, code);
}

export function unwrap<T>({ data, error, response }: FetchResult<T>): T {
  if (response.ok && data !== undefined) return data;
  throw failure(error, response);
}

export function expectOk({ error, response }: FetchResult<unknown>): void {
  if (!response.ok) throw failure(error, response);
}

/** 세션 만료·익명 — 보호 동작에서 "다시 로그인"으로. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}
