import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));

import { GET as dailyMixGET } from "@/app/api/prep/daily-mix/route";
import { assembleDailyMix, type DailyMixCandidate } from "@/lib/prep/daily-mix";

describe("SCEN-SESS-01: due reviews included first", () => {
  it("places due vocabulary and due Mistake Vault re-drills before new drills", () => {
    const mix = assembleDailyMix({
      budgetMinutes: 30,
      dueVocab: [{ cardId: "card-1" }, { cardId: "card-2" }],
      dueMistakes: [{ mistakeId: "mistake-1" }],
      candidates: [
        {
          kind: "verbal",
          refId: "item-1",
          estimatedMinutes: 1,
          track: "ssat",
          status: "published",
          parentId: null,
        },
      ],
      tracks: ["ssat"],
      householdParentId: "parent-1",
    });

    expect(mix.items.map((item) => item.kind)).toEqual([
      "vocab_review",
      "vocab_review",
      "mistake_redrill",
      "verbal",
    ]);
    expect(mix.items.map((item) => item.refId)).toEqual([
      "card-1",
      "card-2",
      "mistake-1",
      "item-1",
    ]);
  });
});

describe("SCEN-SESS-02: track filtering", () => {
  it("an ssat-only child gets SSAT content and no TOEFL-only content", () => {
    const candidates: DailyMixCandidate[] = [
      {
        kind: "verbal",
        refId: "verbal-ssat",
        estimatedMinutes: 1,
        track: "ssat",
        status: "published",
        parentId: null,
      },
      {
        kind: "reading",
        refId: "reading-ssat",
        estimatedMinutes: 10,
        track: "ssat",
        status: "published",
        parentId: null,
      },
      {
        kind: "reading",
        refId: "reading-toefl",
        estimatedMinutes: 10,
        track: "toefl",
        status: "published",
        parentId: null,
      },
    ];

    const mix = assembleDailyMix({
      budgetMinutes: 30,
      dueVocab: [],
      dueMistakes: [],
      candidates,
      tracks: ["ssat"],
      householdParentId: "parent-1",
    });

    expect(mix.items.map((item) => item.refId)).toEqual(["verbal-ssat", "reading-ssat"]);
  });
});

describe("SCEN-SESS-03: empty due queue", () => {
  it("still assembles a valid session within the budget", () => {
    const mix = assembleDailyMix({
      budgetMinutes: 5,
      dueVocab: [],
      dueMistakes: [],
      candidates: [0, 1, 2, 3, 4].map((n) => ({
        kind: "verbal" as const,
        refId: `item-${n}`,
        estimatedMinutes: 2,
        track: "ssat" as const,
        status: "published" as const,
        parentId: null,
      })),
      tracks: ["ssat"],
      householdParentId: "parent-1",
    });

    expect(mix.items.length).toBeGreaterThan(0);
    expect(mix.totalMinutes).toBeLessThanOrEqual(
      mix.budgetMinutes + mix.items[mix.items.length - 1].estimatedMinutes
    );
  });
});

describe("daily mix route", () => {
  const CHILD = {
    id: "child-1",
    parent_id: "parent-1",
    prep_enabled: true,
    prep_tracks: ["ssat"],
    prep_daily_minutes: 30,
    prep_weekend_minutes: null as number | null,
  };

  function table(result: unknown) {
    const builder: Record<string, unknown> = {};
    for (const method of ["select", "eq", "lte", "or"]) {
      builder[method] = () => builder;
    }
    builder.single = vi.fn().mockResolvedValue(result);
    builder.then = (resolve: (value: unknown) => unknown) => resolve(result);
    return builder;
  }

  function makeClient(options: {
    userId: string | null;
    child?: typeof CHILD | null;
    cards?: Array<{ id: string }>;
    mistakes?: Array<{ id: string }>;
    items?: Array<{ id: string; item_type: string; status: string; parent_id: string | null }>;
  }) {
    const client = {
      auth: {
        getSession: vi.fn().mockResolvedValue({
          data: {
            session: options.userId ? { user: { id: options.userId } } : null,
          },
        }),
      },
      from: vi.fn((name: string) => {
        if (name === "children") {
          return table({ data: options.child === undefined ? CHILD : options.child, error: null });
        }
        if (name === "prep_vocab_cards") {
          return table({ data: options.cards ?? [], error: null });
        }
        if (name === "prep_mistakes") {
          return table({ data: options.mistakes ?? [], error: null });
        }
        if (name === "prep_verbal_items") {
          return table({ data: options.items ?? [], error: null });
        }
        throw new Error(`unexpected table ${name}`);
      }),
    };
    return client;
  }

  beforeEach(() => {
    createClientMock.mockReset();
  });

  it("SCEN-SESS-01/03: due cards lead the assembled mix inside the weekday budget", async () => {
    createClientMock.mockResolvedValue(
      makeClient({
        userId: "child-1",
        cards: [{ id: "card-1" }],
        mistakes: [{ id: "mistake-1" }],
        items: [
          { id: "item-1", item_type: "synonym", status: "published", parent_id: null },
          { id: "item-2", item_type: "analogy", status: "draft", parent_id: null },
          { id: "item-3", item_type: "synonym", status: "published", parent_id: "parent-2" },
        ],
      })
    );

    const response = await dailyMixGET(
      new Request("http://localhost/api/prep/daily-mix?childId=child-1&day=weekday")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.mode).toBe("daily_mix");
    expect(body.budgetMinutes).toBe(30);
    expect(body.items[0]).toMatchObject({ kind: "vocab_review", refId: "card-1" });
    expect(body.items[1]).toMatchObject({ kind: "mistake_redrill", refId: "mistake-1" });
    // The route only queries published rows; the draft item never leaves the DB.
    expect(body.items.map((item: { refId: string }) => item.refId)).toContain("item-1");
  });

  it("SCEN-ACT-04: an empty weekend target falls back to the weekday Adaptive Daily Mix", async () => {
    createClientMock.mockResolvedValue(makeClient({ userId: "child-1" }));

    const response = await dailyMixGET(
      new Request("http://localhost/api/prep/daily-mix?childId=child-1&day=weekend")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.mode).toBe("daily_mix");
    expect(body.budgetMinutes).toBe(30);
  });

  it("uses the weekend Section Block budget when one is configured", async () => {
    createClientMock.mockResolvedValue(
      makeClient({ userId: "child-1", child: { ...CHILD, prep_weekend_minutes: 50 } })
    );

    const response = await dailyMixGET(
      new Request("http://localhost/api/prep/daily-mix?childId=child-1&day=weekend")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.mode).toBe("section_block");
    expect(body.budgetMinutes).toBe(50);
  });
});
