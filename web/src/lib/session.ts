"use client";

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { useHydrated } from "@/hooks/use-browser";
import { fetchAccount } from "@/lib/api/auth";
import type { Account } from "@/lib/api/types";
import { setReturnTo } from "@/lib/return-to";

export const SESSION_KEY = ["session"] as const;
export const PROFILE_KEY = ["profile"] as const;
export const CONSENTS_KEY = ["consents"] as const;

/**
 * 로그인 상태 — data 가 null 이면 익명. 하이드레이션 중엔 서버가 그린 대로 "확인 중"을 돌려준다:
 * 늦게 스트리밍된 Suspense 경계는 다른 곳에서 이미 받은 세션 캐시로 그려 서버 HTML 과 어긋난다.
 */
export function useSession() {
  const hydrated = useHydrated();
  const session = useQuery({
    queryKey: SESSION_KEY,
    queryFn: fetchAccount,
    staleTime: 5 * 60_000,
  });
  if (hydrated) return session;
  return {
    ...session,
    data: undefined,
    error: null,
    status: "pending",
    isPending: true,
    isSuccess: false,
    isError: false,
  } as UseQueryResult<Account | null>;
}

/** 보호 화면 — 익명이면 지금 경로를 돌아올 경로로 두고 로그인으로. */
export function useRequireSession() {
  const session = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const anonymous = session.isSuccess && session.data === null;
  useEffect(() => {
    if (anonymous) {
      setReturnTo(pathname);
      router.replace("/login");
    }
  }, [anonymous, pathname, router]);
  return session;
}
