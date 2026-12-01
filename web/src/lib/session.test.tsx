import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SESSION_KEY, useSession } from "./session";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/",
}));

function SessionButton() {
  const session = useSession();
  return <button disabled={session.isPending}>북마크</button>;
}

function withClient(client: QueryClient) {
  return (
    <QueryClientProvider client={client}>
      <SessionButton />
    </QueryClientProvider>
  );
}

describe("useSession", () => {
  beforeAll(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });

  it("세션 캐시가 이미 있어도 하이드레이션은 서버 HTML(확인 중)과 같게 그린 뒤 반영한다", async () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(withClient(new QueryClient()));
    const client = new QueryClient();
    client.setQueryData(SESSION_KEY, null);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      hydrateRoot(container, withClient(client));
    });

    expect(errors).not.toHaveBeenCalled();
    expect(container.querySelector("button")).toBeEnabled();
    errors.mockRestore();
  });
});
