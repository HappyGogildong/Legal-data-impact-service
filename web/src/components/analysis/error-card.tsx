"use client";

import { useRouter } from "next/navigation";
import { ApiError } from "@/lib/api/errors";
import { setDraft } from "@/lib/ask-store";
import { setReturnTo } from "@/lib/return-to";

const BUTTON =
  "mt-3 rounded-md bg-navy px-4 py-2 text-[13px] font-bold text-white";

/**
 * 시스템 오류(S16 서버·네트워크 오류의 화면 안 버전). 400 은 질문 문제라 고치기, 오늘 익명 상한(D81)은
 * 다시 시도해도 소용없어 로그인으로, 그 외(모델 API 한도·장애 포함, D93)는 다시 시도.
 */
export function ErrorCard({
  error,
  query,
  onRetry,
}: {
  error: unknown;
  /** 400 일 때 "질문 고치기"가 홈 질문창에 되돌려 줄 원래 질문. */
  query?: string;
  onRetry: () => void;
}) {
  const router = useRouter();
  const status = error instanceof ApiError ? error.status : null;
  const anonymousLimit =
    error instanceof ApiError && error.code === "anonymous_limit";
  const serverMessage = error instanceof ApiError ? error.message : null;
  const editQuestion = () => {
    if (query !== undefined) setDraft(query);
    router.push("/");
  };
  const login = () => {
    setReturnTo("/ask");
    router.push("/login");
  };
  return (
    <div role="alert" className="mx-auto max-w-[640px] px-4 py-12 text-center">
      <p aria-hidden className="text-3xl">
        ⚡
      </p>
      <h1 className="mt-2 font-bold">
        {status === 400
          ? "질문을 확인해 주세요"
          : anonymousLimit
            ? "오늘은 더 분석할 수 없어요"
            : "잠시 문제가 생겼어요"}
      </h1>
      <p className="text-sm text-muted-foreground">
        {status === 400 || anonymousLimit
          ? serverMessage
          : "잠시 후 다시 시도해 주세요. 계속되면 안내 페이지의 문의처로 알려 주세요."}
      </p>
      {status === 400 ? (
        <button
          type="button"
          onClick={editQuestion}
          className="mt-3 inline-block text-[12.5px] font-bold text-navy"
        >
          질문 고치기
        </button>
      ) : anonymousLimit ? (
        <button type="button" onClick={login} className={BUTTON}>
          로그인하기
        </button>
      ) : (
        <button type="button" onClick={onRetry} className={BUTTON}>
          다시 시도
        </button>
      )}
    </div>
  );
}
