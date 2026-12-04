import { createElement } from "react";
import { render, screen, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The setup file mocks useTranslation with a static dictionary; this test
// needs its own Prep strings, so it re-mocks with the highest precedence.
vi.mock("@/hooks/useTranslation", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      const dict: Record<string, string> = {
        "child.layout.loading": "加载中...",
        "child.layout.points": "积分: {totalPoints}",
        "child.layout.confirmLogout": "确认退出？",
        "child.layout.logout": "退出",
        "child.layout.cancel": "取消",
        "prep.nav.entry": "备考",
      };
      let text = dict[key] ?? key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
      }
      return text;
    },
  }),
}));

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/client", () => ({
  createClient: createClientMock,
}));

// The real next-intl middleware resolves next/server at import time, which no
// test needs; only the pure path predicates are under test here.
vi.mock("next-intl/middleware", () => ({
  default: () => () => undefined,
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) },
  }),
}));

import ChildLayout from "@/app/[locale]/(child)/layout";
import { isChildProtectedPath, isParentProtectedPath } from "@/middleware";

vi.mock("next-intl", async () => ({
  useLocale: () => "zh",
}));

// Stable router identity: the setup-file mock returns a fresh object per
// call and the layout lists `router` in effect deps.
vi.mock("next/navigation", () => {
  const stableRouter = {
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  };
  return {
    useRouter: () => stableRouter,
    usePathname: () => "/",
    useSearchParams: () => new URLSearchParams(),
  };
});

function makeSupabaseClient(childRow: Record<string, unknown> | null) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { user: { id: "child-1" } } },
      }),
    },
    from: vi.fn((table: string) => {
      if (table === "children") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          single: vi.fn().mockResolvedValue({ data: childRow, error: null }),
        };
        return builder;
      }
      if (table === "check_ins") {
        const builder = {
          select: () => builder,
          eq: () => builder,
        };
        return builder;
      }
      return { select: () => ({ eq: vi.fn() }) };
    }),
  };
}

function renderLayout() {
  return render(
    createElement(ChildLayout, null, createElement("div", null, "page-body"))
  );
}

describe("Prep child entry (SCEN-ACT-05 / SCEN-ACT-06)", () => {
  beforeEach(() => {
    createClientMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("disabled child sees no Prep entry and makes no Prep data request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    createClientMock.mockReturnValue(makeSupabaseClient({ id: "child-1", prep_enabled: false }));

    renderLayout();

    await waitFor(() => expect(screen.getByText("page-body")).toBeInTheDocument());

    // No /prep link anywhere in the nav.
    const prepLinks = screen.queryAllByRole("link").filter((link) =>
      (link.getAttribute("href") ?? "").includes("/prep")
    );
    expect(prepLinks).toHaveLength(0);
    // The label itself never renders.
    expect(screen.queryByText("备考")).not.toBeInTheDocument();
    // No Prep data request was made.
    const prepFetches = fetchSpy.mock.calls.filter((call) =>
      String(call[0] ?? "").includes("/api/prep")
    );
    expect(prepFetches).toHaveLength(0);
  });

  it("enabled child sees exactly one Prep entry alongside the default tabs", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    createClientMock.mockReturnValue(makeSupabaseClient({ id: "child-1", prep_enabled: true }));

    renderLayout();

    await waitFor(() => expect(screen.getByText("page-body")).toBeInTheDocument());

    const prepLinks = screen
      .getAllByRole("link")
      .filter((link) => (link.getAttribute("href") ?? "").endsWith("/prep"));
    expect(prepLinks).toHaveLength(1);
    expect(screen.getByText("备考")).toBeInTheDocument();

    // Existing homework tabs are unchanged.
    for (const href of ["/", "/progress", "/rewards", "/reading"]) {
      const tab = screen
        .getAllByRole("link")
        .find((link) => (link.getAttribute("href") ?? "") === href);
      expect(tab, `tab ${href} should remain`).toBeDefined();
    }

    // The entry render itself makes no Prep data request; the gated /prep
    // routes own those.
    const prepFetches = fetchSpy.mock.calls.filter((call) =>
      String(call[0] ?? "").includes("/api/prep")
    );
    expect(prepFetches).toHaveLength(0);
  });

  it("every nav tab keeps the ≥44pt touch target classes", async () => {
    createClientMock.mockReturnValue(makeSupabaseClient({ id: "child-1", prep_enabled: true }));

    renderLayout();

    await waitFor(() => expect(screen.getByText("page-body")).toBeInTheDocument());

    const navLinks = screen.getAllByRole("link").filter((link) => {
      const href = link.getAttribute("href") ?? "";
      return ["/", "/progress", "/rewards", "/reading", "/prep"].includes(href);
    });
    expect(navLinks.length).toBeGreaterThanOrEqual(5);
    for (const link of navLinks) {
      expect(link.className).toContain("min-w-[44px]");
      expect(link.className).toContain("min-h-[44px]");
    }
  });

  it("middleware treats /prep as a child-protected path (defense in depth)", () => {
    expect(isChildProtectedPath("/prep")).toBe(true);
    expect(isChildProtectedPath("/zh/prep/verbal")).toBe(true);
    expect(isChildProtectedPath("/prep/vault")).toBe(true);
    // /prep is not a parent route.
    expect(isParentProtectedPath("/prep")).toBe(false);
  });
});
