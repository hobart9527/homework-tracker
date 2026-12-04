import { createElement } from "react";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Parent Prep settings UI: renders server-provided stored values, saves only
 * changed fields through PATCH /api/prep/settings, and handles validation
 * errors, RLS failures, and success honestly — never an optimistic success
 * on a failed PATCH (SCEN-SESS-11).
 */

vi.mock("@/hooks/useTranslation", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      const dict: Record<string, string> = {
        "parent.prep.settingsTitle": "Prep 设置",
        "parent.prep.insightsTitle": "Prep 学习洞察",
        "parent.settings.title": "设置",
        "parent.settings.profile": "账户",
        "common.loading": "加载中",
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
const redirectMock = vi.hoisted(() =>
  vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  })
);

vi.mock("@/lib/supabase/client", () => ({
  createClient: createClientMock,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  redirect: redirectMock,
}));

import { PrepSettingsCard, describeSettings } from "@/components/parent/PrepSettingsCard";
import PrepSettingsClient, {
  type PrepSettingsChild,
} from "@/app/[locale]/(parent)/settings/prep/PrepSettingsClient";
import ParentPrepSettingsPage from "@/app/[locale]/(parent)/settings/prep/page";
import SettingsIndexPage from "@/app/[locale]/(parent)/settings/page";

const CHILD = "11111111-1111-4111-8111-111111111111";

const INITIAL = {
  prepEnabled: false,
  prepTracks: [] as Array<"ssat" | "toefl">,
  prepDailyMinutes: 30,
  prepWeekendMinutes: null as number | null,
};

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

const SERVER_SETTINGS = {
  childId: CHILD,
  prepEnabled: true,
  prepTracks: ["ssat"],
  prepDailyMinutes: 32,
  prepWeekendMinutes: 45,
};

function renderCard(initial = INITIAL) {
  return render(
    createElement(PrepSettingsCard, {
      childId: CHILD,
      childName: "小明",
      childAvatar: "🦊",
      initial,
    })
  );
}

beforeEach(() => {
  createClientMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Stored values and save flow
// ---------------------------------------------------------------------------

describe("PrepSettingsCard", () => {
  it("renders the stored server values, not a fresh default", () => {
    renderCard({
      prepEnabled: true,
      prepTracks: ["ssat", "toefl"],
      prepDailyMinutes: 33,
      prepWeekendMinutes: 45,
    });

    const toggle = screen.getByTestId(`prep-toggle-${CHILD}`);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("已开启");
    expect(
      (screen.getByTestId(`prep-track-ssat-${CHILD}`) as HTMLInputElement).checked
    ).toBe(true);
    expect(
      (screen.getByTestId(`prep-track-toefl-${CHILD}`) as HTMLInputElement).checked
    ).toBe(true);
    expect(
      (screen.getByTestId(`prep-daily-minutes-${CHILD}`) as HTMLInputElement).value
    ).toBe("33");
    expect(
      (screen.getByTestId(`prep-weekend-minutes-${CHILD}`) as HTMLInputElement).value
    ).toBe("45");
  });

  it("saves only changed fields and applies exactly the server's response", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ settings: SERVER_SETTINGS }))
    );
    vi.stubGlobal("fetch", fetchMock);
    renderCard();

    act(() => {
      (screen.getByTestId(`prep-toggle-${CHILD}`) as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId(`prep-track-ssat-${CHILD}`) as HTMLInputElement).click();
    });
    act(() => {
      (screen.getByTestId(`prep-settings-save-${CHILD}`) as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-success-${CHILD}`)).toBeInTheDocument()
    );

    const call = fetchMock.mock.calls[0];
    expect(String(call[0])).toBe("/api/prep/settings");
    expect((call[1] as RequestInit).method).toBe("PATCH");
    const body = JSON.parse(String((call[1] as RequestInit).body));
    // Only the changed fields; minutes keep their stored values server-side.
    expect(body).toEqual({
      childId: CHILD,
      prepEnabled: true,
      prepTracks: ["ssat"],
    });

    // The card applies the server response, not the local draft.
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("已开启");
    expect(screen.getByTestId(`prep-settings-success-${CHILD}`).textContent).toContain(
      "已保存：已开启 · SSAT · 平日 32 分钟 · 周末 45 分钟专项"
    );
    expect(
      (screen.getByTestId(`prep-daily-minutes-${CHILD}`) as HTMLInputElement).value
    ).toBe("32");
    expect(
      (screen.getByTestId(`prep-weekend-minutes-${CHILD}`) as HTMLInputElement).value
    ).toBe("45");
  });

  it("sends the weekend target as null when the input is emptied", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ settings: { ...SERVER_SETTINGS, prepWeekendMinutes: null } })
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    renderCard({
      prepEnabled: true,
      prepTracks: ["ssat"],
      prepDailyMinutes: 32,
      prepWeekendMinutes: 45,
    });

    const weekend = screen.getByTestId(`prep-weekend-minutes-${CHILD}`) as HTMLInputElement;
    fireEvent.change(weekend, { target: { value: "" } });
    act(() => {
      (screen.getByTestId(`prep-settings-save-${CHILD}`) as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-success-${CHILD}`)).toBeInTheDocument()
    );
    const body = JSON.parse(
      String((fetchMock.mock.calls[0][1] as RequestInit).body)
    );
    expect(body).toEqual({ childId: CHILD, prepWeekendMinutes: null });
    expect(screen.getByTestId(`prep-settings-success-${CHILD}`).textContent).toContain(
      "周末不安排专项"
    );
  });

  it("a dirty form shows the unsaved-change hint", () => {
    renderCard();
    expect(screen.queryByTestId(`prep-dirty-${CHILD}`)).not.toBeInTheDocument();
    act(() => {
      (screen.getByTestId(`prep-toggle-${CHILD}`) as HTMLButtonElement).click();
    });
    expect(screen.getByTestId(`prep-dirty-${CHILD}`)).toBeInTheDocument();
  });

  it("describeSettings summarizes the stored values", () => {
    expect(describeSettings(INITIAL)).toBe("未开启 · 未选择方向 · 平日 30 分钟 · 周末不安排专项");
    expect(describeSettings(SERVER_SETTINGS)).toBe(
      "已开启 · SSAT · 平日 32 分钟 · 周末 45 分钟专项"
    );
  });

  it("interactive controls keep ≥44pt touch targets and visible focus styles", () => {
    renderCard();
    for (const testId of [
      `prep-toggle-${CHILD}`,
      `prep-settings-save-${CHILD}`,
      `prep-insights-link-${CHILD}`,
    ]) {
      const element = screen.getByTestId(testId);
      expect(element.className).toMatch(/min-h-\[44px\]/);
      expect(element.className).toMatch(/focus-visible:outline/);
    }
    // No animation classes drive essential state.
    const container = screen.getByTestId(`prep-settings-card-${CHILD}`);
    expect(container.className).not.toMatch(/animate-/);
  });
});

// ---------------------------------------------------------------------------
// Validation errors (client-side through the shared owner)
// ---------------------------------------------------------------------------

describe("PrepSettingsCard validation", () => {
  it.each([
    [`prep-daily-minutes-${CHILD}`, "45", "平日目标必须是 30–35 之间的整数"],
    [`prep-daily-minutes-${CHILD}`, "29", "平日目标必须是 30–35 之间的整数"],
    [`prep-daily-minutes-${CHILD}`, "abc", "平日目标必须是 30–35 之间的整数"],
    [`prep-weekend-minutes-${CHILD}`, "38", "周末目标必须留空，或填写 40–60 之间的整数"],
    [`prep-weekend-minutes-${CHILD}`, "61", "周末目标必须留空，或填写 40–60 之间的整数"],
  ])("rejects %s=%s locally without calling the server", async (testId, value, message) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderCard();

    const input = screen.getByTestId(testId) as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    act(() => {
      (screen.getByTestId(`prep-settings-save-${CHILD}`) as HTMLButtonElement).click();
    });

    expect(await screen.findByTestId(`prep-settings-error-${CHILD}`)).toHaveTextContent(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(`prep-settings-success-${CHILD}`)).not.toBeInTheDocument();
    // The stored badge still shows the last persisted state.
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("未开启");
  });
});

// ---------------------------------------------------------------------------
// Server outcomes are handled honestly
// ---------------------------------------------------------------------------

describe("PrepSettingsCard server outcomes", () => {
  function submitToggle() {
    act(() => {
      (screen.getByTestId(`prep-toggle-${CHILD}`) as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId(`prep-settings-save-${CHILD}`) as HTMLButtonElement).click();
    });
  }

  it("a 400 validation rejection shows the server's reason and no success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(
            { error: "prepDailyMinutes must be an integer between 30 and 35" },
            400
          )
        )
      )
    );
    renderCard();

    const daily = screen.getByTestId(`prep-daily-minutes-${CHILD}`) as HTMLInputElement;
    // A client-valid local change that the server re-validates anyway.
    fireEvent.change(daily, { target: { value: "31" } });
    act(() => {
      (screen.getByTestId(`prep-settings-save-${CHILD}`) as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-error-${CHILD}`).textContent).toContain(
        "保存被拒绝：平日目标必须是 30–35 之间的整数"
      )
    );
    expect(screen.queryByTestId(`prep-settings-success-${CHILD}`)).not.toBeInTheDocument();
  });

  it("a 403 (RLS no-op or foreign household) is an explicit failure, never success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ error: "Forbidden" }, 403)))
    );
    renderCard();
    submitToggle();

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-error-${CHILD}`).textContent).toContain(
        "没有权限修改这个孩子的 Prep 设置"
      )
    );
    expect(screen.queryByTestId(`prep-settings-success-${CHILD}`)).not.toBeInTheDocument();
    // The draft toggle is still flipped, but the stored badge was NOT updated:
    // the parent can see the change never landed.
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("未开启");
    expect(screen.getByTestId(`prep-toggle-${CHILD}`)).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId(`prep-dirty-${CHILD}`)).toBeInTheDocument();
  });

  it.each([
    [404, { error: "Child not found" }, "找不到这个孩子"],
    [500, { error: "db exploded" }, "服务器没有更新设置"],
    [0, null, "网络错误，设置未保存。"],
  ])("status %s shows an honest failure (%s)", async (status, payload, message) => {
    const fetchMock =
      status === 0
        ? vi.fn(() => Promise.reject(new Error("offline")))
        : vi.fn(() => Promise.resolve(jsonResponse(payload, status)));
    vi.stubGlobal("fetch", fetchMock);
    renderCard();
    submitToggle();

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-error-${CHILD}`).textContent).toContain(message)
    );
    expect(screen.queryByTestId(`prep-settings-success-${CHILD}`)).not.toBeInTheDocument();
  });

  it("a malformed 200 is not treated as success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ bogus: true })))
    );
    renderCard();
    submitToggle();

    await waitFor(() =>
      expect(screen.getByTestId(`prep-settings-error-${CHILD}`)).toBeInTheDocument()
    );
    expect(screen.queryByTestId(`prep-settings-success-${CHILD}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("未开启");
  });
});

// ---------------------------------------------------------------------------
// Server page: children read server-side, non-parents redirected
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

function makeServerClient(options: {
  sessionUserId?: string | null;
  parentRow?: Row | null;
  children?: Row[];
}) {
  const queries: Array<{ table: string; filters: Array<[string, string]> }> = [];
  const filters: Array<[string, string]> = [];
  const builder: any = {
    select: () => builder,
    eq: (key: string, value: string) => {
      filters.push([key, value]);
      return builder;
    },
    order: () => builder,
    maybeSingle: async () => ({ data: options.parentRow ?? null, error: null }),
    then: (resolve: any) =>
      resolve({
        data:
          builder.table === "parents"
            ? [options.parentRow].filter(Boolean)
            : options.children ?? [],
        error: null,
      }),
  };
  const client = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: {
          session: options.sessionUserId
            ? { user: { id: options.sessionUserId } }
            : null,
        },
      }),
    },
    from: (table: string) => {
      filters.length = 0;
      builder.table = table;
      queries.push({ table, filters });
      return builder;
    },
  };
  return { client, queries };
}

const SERVER_CHILDREN: Row[] = [
  {
    id: CHILD,
    name: "小明",
    avatar: "🦊",
    prep_enabled: true,
    prep_tracks: ["ssat"],
    prep_daily_minutes: 33,
    prep_weekend_minutes: 45,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    name: "小红",
    avatar: "🐰",
    prep_enabled: false,
    prep_tracks: [],
    prep_daily_minutes: 30,
    prep_weekend_minutes: null,
  },
];

describe("ParentPrepSettingsPage (server component)", () => {
  it("reads the caller's children server-side and hands their stored values to the cards", async () => {
    const { client, queries } = makeServerClient({
      sessionUserId: "parent-1",
      parentRow: { id: "parent-1" },
      children: SERVER_CHILDREN,
    });
    createClientMock.mockResolvedValue(client);

    const element = await ParentPrepSettingsPage({
      params: { locale: "zh" },
    });
    render(element);

    // The children query is scoped to the session user (parent).
    const childrenQuery = queries.find((query) => query.table === "children");
    expect(childrenQuery).toBeDefined();
    expect(childrenQuery!.filters).toContainEqual(["parent_id", "parent-1"]);

    expect(screen.getByText("Prep 设置")).toBeInTheDocument();
    // Two cards with server-side stored values.
    expect(screen.getByTestId(`prep-stored-${CHILD}`).textContent).toContain("已开启");
    expect(
      screen.getByTestId(`prep-stored-${SERVER_CHILDREN[1].id}`).textContent
    ).toContain("未开启");
    expect(
      (screen.getByTestId(`prep-daily-minutes-${CHILD}`) as HTMLInputElement).value
    ).toBe("33");
    // Insights link points at the child.
    expect(
      screen.getByTestId(`prep-insights-link-${CHILD}`).getAttribute("href")
    ).toBe(`/settings/prep/insights?childId=${CHILD}`);
  });

  it("redirects a signed-out visitor and a non-parent session to login", async () => {
    const signedOut = makeServerClient({ sessionUserId: null });
    createClientMock.mockResolvedValue(signedOut.client);
    await expect(
      ParentPrepSettingsPage({ params: { locale: "zh" } })
    ).rejects.toThrow("NEXT_REDIRECT:/zh/login");

    const notParent = makeServerClient({ sessionUserId: "child-user", parentRow: null });
    createClientMock.mockResolvedValue(notParent.client);
    await expect(
      ParentPrepSettingsPage({ params: { locale: "zh" } })
    ).rejects.toThrow("NEXT_REDIRECT:/zh/login");
  });

  it("shows the empty state when the parent has no children", async () => {
    const { client } = makeServerClient({
      sessionUserId: "parent-1",
      parentRow: { id: "parent-1" },
      children: [],
    });
    createClientMock.mockResolvedValue(client);

    const element = await ParentPrepSettingsPage({ params: { locale: "zh" } });
    render(element);
    expect(screen.getByTestId("prep-settings-no-children")).toBeInTheDocument();
    expect(screen.queryByTestId(/prep-settings-card-/)).not.toBeInTheDocument();
  });

  it("PrepSettingsClient renders one card per child with the stored values", () => {
    const children: PrepSettingsChild[] = SERVER_CHILDREN as PrepSettingsChild[];
    render(createElement(PrepSettingsClient, { children }));
    expect(screen.getAllByTestId(/prep-settings-card-/)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Settings index: the Prep card links into the new surface
// ---------------------------------------------------------------------------

describe("Settings index page", () => {
  it("exposes the Prep card linking to /settings/prep", async () => {
    const builder: any = {
      select: () => builder,
      eq: () => builder,
      single: vi.fn().mockResolvedValue({ data: { id: "parent-1" }, error: null }),
    };
    createClientMock.mockReturnValue({
      auth: {
        getSession: vi.fn().mockResolvedValue({
          data: { session: { user: { id: "parent-1" } } },
        }),
      },
      from: () => builder,
    });

    render(createElement(SettingsIndexPage));

    await waitFor(() =>
      expect(screen.getByTestId("settings-prep-card")).toBeInTheDocument()
    );
    expect(screen.getByTestId("settings-prep-card").getAttribute("href")).toBe(
      "/settings/prep"
    );
  });
});
