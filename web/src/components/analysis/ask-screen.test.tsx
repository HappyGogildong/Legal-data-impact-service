import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalysisResponse } from "@/lib/api/types";
import { setAsk } from "@/lib/ask-store";
import { clearSituationMemory } from "@/lib/situation-store";
import { json as apiJson, mockApi } from "@/test/api-mock";
import {
  ARTICLE_18,
  ambiguousResponse,
  notFoundResponse,
  resolvedResponse,
} from "@/test/fixtures";
import { AskScreen } from "./ask-screen";

const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/ask",
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderScreen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AskScreen />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  router.push.mockReset();
  router.replace.mockReset();
  sessionStorage.clear();
  clearSituationMemory();
});

describe("AskScreen", () => {
  it("질문이 없으면 홈으로", () => {
    renderScreen();
    expect(router.replace).toHaveBeenCalledWith("/");
  });

  it("대기 상태를 보이고, 해소되면 결과(S02)", async () => {
    setAsk({ query: "주택법 바뀌면?" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(resolvedResponse));
    renderScreen();

    expect(screen.getByRole("status")).toHaveTextContent("법령 확인 중");
    expect(
      await screen.findByRole("heading", { level: 1, name: "주택법" }),
    ).toBeInTheDocument();
  });

  it("모호함(S03) → 후보를 고르면 lawRef 를 붙여 다시 분석", async () => {
    setAsk({ query: "자본시장법" });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(ambiguousResponse))
      .mockResolvedValueOnce(json(resolvedResponse));
    renderScreen();

    expect(
      await screen.findByRole("heading", { name: "어떤 법령인지 골라 주세요" }),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /2026-11-13 시행/ }),
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "주택법" }),
    ).toBeInTheDocument();
    const second = fetchSpy.mock.calls[1][0] as Request;
    expect(await second.json()).toEqual({
      query: "자본시장법",
      lawRef: { lawId: "010513", effectiveDate: "2026-11-13" },
    });
  });

  it("미등록(S03) → '질문 고치기'는 초안을 두고 홈으로", async () => {
    setAsk({ query: "이상한 법" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(notFoundResponse));
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: "질문 고치기" }),
    );

    expect(sessionStorage.getItem("lia.draft")).toBe("이상한 법");
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("서버 오류 → '다시 시도'로 다시 부른다", async () => {
    setAsk({ query: "주택법" });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ status: 500, error: "internal", detail: "오류" }, 500))
      .mockResolvedValueOnce(json(resolvedResponse));
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: "다시 시도" }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "주택법" }),
    ).toBeInTheDocument();
  });

  it("다시 시도 중에는 진행 표시만 — 다시 누를 수 없어 요청이 겹치지 않는다", async () => {
    setAsk({ query: "주택법" });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ status: 500, error: "internal", detail: "오류" }, 500))
      .mockReturnValueOnce(new Promise<Response>(() => {}));
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: "다시 시도" }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent("법령 확인 중");
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("화면을 떠나도 분석 요청은 중단하지 않는다 — 돌아오면 진행 중 요청에 붙는다", async () => {
    setAsk({ query: "주택법" });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(new Promise<Response>(() => {}));
    const { unmount } = renderScreen();
    await screen.findByRole("status");

    unmount();

    expect((fetchSpy.mock.calls[0][0] as Request).signal.aborted).toBe(false);
  });

  it("400 → '질문 고치기'는 질문을 초안으로 두고 홈으로", async () => {
    setAsk({ query: "   " });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ status: 400, error: "bad_request", detail: "질문을 입력해 주세요" }, 400),
    );
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: "질문 고치기" }),
    );

    expect(sessionStorage.getItem("lia.draft")).toBe("   ");
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("법령 이름 없는 질문 → 발견 결과(S04)로 가르고, 후보가 없으면 '질문 고치기'가 초안으로 홈", async () => {
    setAsk({ query: "전세 계약 어떻게 돼?" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({
        resolution: "RESOLVED",
        discovery: { candidates: [], profileApplied: false },
      }),
    );
    renderScreen();

    expect(
      await screen.findByText("관련 시행예정 법령을 찾지 못했어요"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "질문 고치기" }));

    expect(sessionStorage.getItem("lia.draft")).toBe("전세 계약 어떻게 돼?");
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("익명 상한 초과(429) → 서버 메시지와 로그인 안내, 다시 시도는 없다(D81)", async () => {
    setAsk({ query: "주택법 바뀌면?" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ status: 429, error: "anonymous_limit", detail: "오늘은 마감됐어요" }, 429),
    );
    renderScreen();

    expect(
      await screen.findByRole("heading", {
        name: "오늘은 더 분석할 수 없어요",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("오늘은 마감됐어요")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "다시 시도" }),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "로그인하기" }));

    expect(router.push).toHaveBeenCalledWith("/login");
    expect(sessionStorage.getItem("lia.returnTo")).toBe("/ask");
  });

  it("모델 API 한도(429 rate_limited) → 로그인 안내가 아니라 다시 시도(D93)", async () => {
    setAsk({ query: "주택법 바뀌면?" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ status: 429, error: "rate_limited", detail: "한도" }, 429),
    );
    renderScreen();

    expect(
      await screen.findByRole("button", { name: "다시 시도" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "로그인하기" }),
    ).not.toBeInTheDocument();
  });

  it("미리 만든 설명이 없으면 안내와 함께 법령 상세로 보낸다(D80)", async () => {
    setAsk({ query: "주택법 쉬운 요약" });
    mockApi({
      "POST /api/v1/analyses": () =>
        apiJson({
          ...resolvedResponse,
          answer: {},
          unmet: {
            summary: { reason: "NOT_PRECOMPUTED", message: "저장본 없음" },
          },
        }),
      "GET /api/v1/account": () => apiJson({ error: "unauthenticated" }, 401),
    });
    renderScreen();

    expect(
      await screen.findByText("이 설명은 아직 준비되지 않았어요"),
    ).toBeInTheDocument();
    const law = resolvedResponse.law!;
    expect(
      screen.getByRole("link", { name: "법령 상세에서 확인하기" }),
    ).toHaveAttribute("href", `/laws/${law.lawId}/${law.effectiveDate}`);
  });

  it.each([
    ["ARTICLE_NOT_CHANGED", "이 조문은 이번 개정에서 바뀌지 않았어요"],
    ["ARTICLE_NOT_FOUND", "이 법령에서 찾을 수 없는 조문이에요"],
  ] as const)("지목한 조문이 %s 이면 안내와 함께 법령 상세로 보낸다(D82)", async (reason, title) => {
    setAsk({ query: "주택법 제3조 뭐가 바뀌었어?" });
    mockApi({
      "POST /api/v1/analyses": () =>
        apiJson({
          ...resolvedResponse,
          answer: {},
          unmet: { diff: { reason, message: "제3조" } },
        }),
      "GET /api/v1/account": () => apiJson({ error: "unauthenticated" }, 401),
    });
    renderScreen();

    expect(await screen.findByText(title)).toBeInTheDocument();
    const law = resolvedResponse.law!;
    expect(
      screen.getByRole("link", { name: "법령 상세에서 확인하기" }),
    ).toHaveAttribute("href", `/laws/${law.lawId}/${law.effectiveDate}`);
  });

  it("조문으로 좁힌 변경점은 카드가 하나뿐이라 펼친 채로 주장을 보여 준다(D82)", async () => {
    setAsk({ query: "주택법 제18조 뭐가 바뀌었어?" });
    mockApi({
      "POST /api/v1/analyses": () =>
        apiJson({
          ...resolvedResponse,
          answer: {
            diff: {
              claims: [
                {
                  statement: "제18조 통합심의 대상이 넓어진다",
                  citations: [ARTICLE_18],
                  confidence: 0.9,
                },
              ],
            },
          },
          unmet: {},
        }),
      "GET /api/v1/account": () => apiJson({ error: "unauthenticated" }, 401),
    });
    renderScreen();

    expect(
      await screen.findByText("제18조 통합심의 대상이 넓어진다"),
    ).toBeInTheDocument();
  });

  it("결과 화면 '내 영향' 카드를 열면 익명에게 로그인하기가 붙는다(renderUnmetAction 연결)", async () => {
    setAsk({ query: "주택법 바뀌면?" });
    mockApi({
      "POST /api/v1/analyses": () => apiJson(resolvedResponse),
      "GET /api/v1/account": () => apiJson({ error: "unauthenticated" }, 401),
    });
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: /내 영향/ }),
    );

    expect(
      await screen.findByRole("button", { name: "로그인하기" }),
    ).toBeInTheDocument();
  });

  it("상황 질문 만료 → '다시 받기'는 캐시된 같은 분석을 돌려주지 않고 분석을 다시 부른다", async () => {
    const personalized: AnalysisResponse = {
      ...resolvedResponse,
      answer: {
        ...resolvedResponse.answer,
        action: { actions: [{ what: "점검 요청", basis: [ARTICLE_18] }] },
      },
      unmet: {},
      situation: {
        setId: "0123456789abcdef",
        questions: [
          {
            id: "q1",
            text: "계약을 시행일 이전에 맺었나요?",
            answerType: "YES_NO",
          },
        ],
      },
    };
    setAsk({
      query: "주택법 내 영향과 대응 방안",
      lawRef: { lawId: "001809", effectiveDate: "2026-08-04" },
    });
    const requests = mockApi({
      "POST /api/v1/analyses": () => apiJson(personalized),
      "POST /api/v1/analyses/action-revisions": () =>
        apiJson({ unmet: { reason: "SITUATION_EXPIRED", message: "" } }),
    });
    renderScreen();

    await userEvent.click(
      await screen.findByRole("button", { name: "대응 방안" }),
    );
    await userEvent.click(screen.getAllByRole("button", { name: "예" })[0]);
    await userEvent.click(
      screen.getByRole("button", { name: "대응 방안 확인하기" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "다시 받기" }),
    );

    await vi.waitFor(() =>
      expect(
        requests.filter((r) => new URL(r.url).pathname === "/api/v1/analyses"),
      ).toHaveLength(2),
    );
  });
});
