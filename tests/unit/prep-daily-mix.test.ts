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

  type ReadingRow = {
    id: string;
    reading_articles: {
      status: string;
      passage_profile: string;
      estimated_minutes: number | null;
    };
  };

  function table(result: unknown) {
    const builder: Record<string, unknown> = {};
    const eqCalls: Array<[string, unknown]> = [];
    const inCalls: Array<[string, unknown]> = [];
    for (const method of ["select", "lte", "or"]) {
      builder[method] = () => builder;
    }
    builder.eq = (key: string, value: unknown) => {
      eqCalls.push([key, value]);
      return builder;
    };
    builder.in = (key: string, value: unknown) => {
      inCalls.push([key, value]);
      return builder;
    };
    builder.single = vi.fn().mockResolvedValue(result);
    builder.then = (resolve: (value: unknown) => unknown) => resolve(result);
    return { builder, eqCalls, inCalls };
  }

  function makeClient(options: {
    userId: string | null;
    child?: typeof CHILD | null;
    cards?: Array<{ id: string }>;
    mistakes?: Array<{ id: string }>;
    items?: Array<{ id: string; item_type: string; status: string; parent_id: string | null }>;
    reading?: ReadingRow[];
    quantitative?: Array<{ id: string }>;
    listening?: Array<{ id: string }>;
  }) {
    const readingFilters: { eqCalls: Array<[string, unknown]>; inCalls: Array<[string, unknown]> } = {
      eqCalls: [],
      inCalls: [],
    };
    const calls = { quantitative: 0, listening: 0 };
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
          return table({ data: options.child === undefined ? CHILD : options.child, error: null }).builder;
        }
        if (name === "prep_vocab_cards") {
          return table({ data: options.cards ?? [], error: null }).builder;
        }
        if (name === "prep_mistakes") {
          return table({ data: options.mistakes ?? [], error: null }).builder;
        }
        if (name === "prep_verbal_items") {
          return table({ data: options.items ?? [], error: null }).builder;
        }
        if (name === "prep_quantitative_items") {
          calls.quantitative += 1;
          return table({ data: options.quantitative ?? [], error: null }).builder;
        }
        if (name === "prep_listening_lectures") {
          calls.listening += 1;
          return table({ data: options.listening ?? [], error: null }).builder;
        }
        if (name === "reading_questions") {
          const t = table({ data: options.reading ?? [], error: null });
          readingFilters.eqCalls = t.eqCalls;
          readingFilters.inCalls = t.inCalls;
          return t.builder;
        }
        throw new Error(`unexpected table ${name}`);
      }),
    };
    return { client, readingFilters, calls };
  }

  function get(url: string, client: unknown) {
    createClientMock.mockResolvedValue(client);
    return dailyMixGET(new Request(url));
  }

  beforeEach(() => {
    createClientMock.mockReset();
  });

  it("SCEN-SESS-01/03: due cards lead the assembled mix inside the weekday budget", async () => {
    const { client } = makeClient({
      userId: "child-1",
      cards: [{ id: "card-1" }],
      mistakes: [{ id: "mistake-1" }],
      items: [
        { id: "item-1", item_type: "synonym", status: "published", parent_id: null },
        { id: "item-2", item_type: "analogy", status: "draft", parent_id: null },
        { id: "item-3", item_type: "synonym", status: "published", parent_id: "parent-2" },
      ],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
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
    const { client } = makeClient({ userId: "child-1" });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekend",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.mode).toBe("daily_mix");
    expect(body.budgetMinutes).toBe(30);
  });

  it("uses the weekend Section Block budget when one is configured", async () => {
    const { client } = makeClient({
      userId: "child-1",
      child: { ...CHILD, prep_weekend_minutes: 50 },
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekend",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.mode).toBe("section_block");
    expect(body.budgetMinutes).toBe(50);
  });

  it("SCEN-SESS-02: an SSAT child receives SSAT Reading drills from published exam passages", async () => {
    const { client, readingFilters } = makeClient({
      userId: "child-1",
      reading: [
        {
          id: "rq-ssat",
          reading_articles: {
            status: "published",
            passage_profile: "ssat_passage",
            estimated_minutes: 8,
          },
        },
        {
          id: "rq-toefl",
          reading_articles: {
            status: "published",
            passage_profile: "toefl_passage",
            estimated_minutes: 8,
          },
        },
        // Simulate a DB leak: non-exam profiles and unpublished articles are
        // dropped even if the query let them through.
        {
          id: "rq-ib",
          reading_articles: {
            status: "published",
            passage_profile: "general_ib",
            estimated_minutes: 8,
          },
        },
        {
          id: "rq-draft",
          reading_articles: {
            status: "draft",
            passage_profile: "ssat_passage",
            estimated_minutes: 8,
          },
        },
        {
          id: "rq-archived",
          reading_articles: {
            status: "archived",
            passage_profile: "toefl_passage",
            estimated_minutes: 8,
          },
        },
      ],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();
    const refIds = body.items.map((item: { refId: string }) => item.refId);

    expect(response.status).toBe(200);
    expect(refIds).toContain("rq-ssat");
    expect(refIds).not.toContain("rq-toefl");
    expect(refIds).not.toContain("rq-ib");
    expect(refIds).not.toContain("rq-draft");
    expect(refIds).not.toContain("rq-archived");
    const readingItem = body.items.find(
      (item: { refId: string }) => item.refId === "rq-ssat"
    );
    expect(readingItem).toMatchObject({ kind: "reading", estimatedMinutes: 8 });
    // The query itself pins the published + exam-profile filter.
    expect(readingFilters.eqCalls).toContainEqual(["reading_articles.status", "published"]);
    expect(readingFilters.inCalls).toContainEqual([
      "reading_articles.passage_profile",
      ["ssat_passage", "toefl_passage"],
    ]);
  });

  it("SCEN-SESS-02: a TOEFL-only child with no due reviews receives TOEFL Reading", async () => {
    const { client } = makeClient({
      userId: "child-1",
      child: { ...CHILD, prep_tracks: ["toefl"] },
      reading: [
        {
          id: "rq-toefl-1",
          reading_articles: {
            status: "published",
            passage_profile: "toefl_passage",
            estimated_minutes: 10,
          },
        },
        {
          id: "rq-ssat-1",
          reading_articles: {
            status: "published",
            passage_profile: "ssat_passage",
            estimated_minutes: 10,
          },
        },
      ],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();
    const refIds = body.items.map((item: { refId: string }) => item.refId);

    expect(response.status).toBe(200);
    expect(refIds).toEqual(["rq-toefl-1"]);
    expect(body.items[0]).toMatchObject({ kind: "reading" });
  });

  it("SCEN-SESS-02: Reading still appears when Verbal items alone could fill the budget", async () => {
    const { client } = makeClient({
      userId: "child-1",
      items: Array.from({ length: 40 }, (_, n) => ({
        id: `verbal-${n}`,
        item_type: "synonym",
        status: "published",
        parent_id: null,
      })),
      reading: Array.from({ length: 5 }, (_, n) => ({
        id: `rq-${n}`,
        reading_articles: {
          status: "published",
          passage_profile: "ssat_passage",
          estimated_minutes: 8,
        },
      })),
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();
    const kinds = body.items.map((item: { kind: string }) => item.kind);

    expect(response.status).toBe(200);
    // Round-robin: the 40-item Verbal list cannot starve the Reading drills.
    expect(kinds).toContain("reading");
    expect(kinds[0]).toBe("verbal");
    expect(kinds[1]).toBe("reading");
    expect(body.totalMinutes).toBeGreaterThan(0);
  });

  it("SCEN-SESS-03: the budget still caps the mix when Reading drills are present", async () => {
    const { client } = makeClient({
      userId: "child-1",
      cards: Array.from({ length: 6 }, (_, n) => ({ id: `card-${n}` })),
      mistakes: Array.from({ length: 6 }, (_, n) => ({ id: `mistake-${n}` })),
      reading: Array.from({ length: 5 }, (_, n) => ({
        id: `rq-${n}`,
        reading_articles: {
          status: "published",
          passage_profile: "ssat_passage",
          estimated_minutes: 6,
        },
      })),
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    // 6 vocab (6 min) + 6 re-drills (12 min) = 18 min; two 6-minute reading
    // drills land exactly on the 30-minute budget and the loop stops there.
    expect(body.totalMinutes).toBe(30);
    expect(body.totalMinutes).toBeLessThanOrEqual(body.budgetMinutes);
    expect(
      body.items.filter((item: { kind: string }) => item.kind === "reading")
    ).toHaveLength(2);
  });

  it("SCEN-QS-14: an SSAT child can receive quantitative drills inside the budget", async () => {
    const { client, calls } = makeClient({
      userId: "child-1",
      quantitative: [{ id: "q-1" }, { id: "q-2" }],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(calls.quantitative).toBe(1);
    expect(body.items.map((item: { kind: string }) => item.kind)).toContain(
      "quantitative"
    );
    expect(
      body.items.filter((item: { kind: string }) => item.kind === "quantitative")
        .length
    ).toBeGreaterThan(0);
    expect(body.totalMinutes).toBeLessThanOrEqual(
      body.budgetMinutes +
        body.items[body.items.length - 1].estimatedMinutes
    );
  });

  it("SCEN-QS-15: a TOEFL-only child never queries or receives quantitative drills", async () => {
    const { client, calls } = makeClient({
      userId: "child-1",
      child: { ...CHILD, prep_tracks: ["toefl"] },
      quantitative: [{ id: "q-1" }],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(calls.quantitative).toBe(0);
    expect(
      body.items.some((item: { kind: string }) => item.kind === "quantitative")
    ).toBe(false);
  });

  it("SCEN-QS-16: a due quantitative mistake re-drills before new quantitative items", async () => {
    const { client } = makeClient({
      userId: "child-1",
      mistakes: [{ id: "mistake-quant" }],
      quantitative: [{ id: "q-1" }],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();
    const kinds = body.items.map((item: { kind: string }) => item.kind);

    expect(response.status).toBe(200);
    expect(kinds.indexOf("mistake_redrill")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("mistake_redrill")).toBeLessThan(
      kinds.indexOf("quantitative")
    );
    expect(body.items[0]).toMatchObject({ kind: "mistake_redrill", refId: "mistake-quant" });
  });

  it("SCEN-LIST-14: a TOEFL child receives listening drills inside the budget", async () => {
    const { client, calls } = makeClient({
      userId: "child-1",
      child: { ...CHILD, prep_tracks: ["toefl"] },
      listening: [{ id: "lecture-1" }, { id: "lecture-2" }],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(calls.listening).toBe(1);
    expect(calls.quantitative).toBe(0);
    const listeningItems = body.items.filter(
      (item: { kind: string }) => item.kind === "listening"
    );
    expect(listeningItems.length).toBeGreaterThan(0);
    expect(listeningItems[0]).toMatchObject({
      refId: "lecture-1",
      estimatedMinutes: 3,
    });
    expect(body.totalMinutes).toBeLessThanOrEqual(
      body.budgetMinutes + body.items[body.items.length - 1].estimatedMinutes
    );
  });

  it("SCEN-LIST-15: an SSAT-only child never queries or receives listening drills", async () => {
    const { client, calls } = makeClient({
      userId: "child-1",
      listening: [{ id: "lecture-1" }],
    });

    const response = await get(
      "http://localhost/api/prep/daily-mix?childId=child-1&day=weekday",
      client
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(calls.listening).toBe(0);
    expect(
      body.items.some((item: { kind: string }) => item.kind === "listening")
    ).toBe(false);
  });
});

describe("SCEN-LIST-14/15: listening candidate eligibility", () => {
  const listeningCandidate: DailyMixCandidate = {
    kind: "listening",
    refId: "lecture-1",
    estimatedMinutes: 3,
    track: "toefl",
    status: "published",
    parentId: null,
  };

  it("keeps listening out of an SSAT-only mix", () => {
    const mix = assembleDailyMix({
      budgetMinutes: 30,
      dueVocab: [],
      dueMistakes: [],
      candidates: [listeningCandidate],
      tracks: ["ssat"],
      householdParentId: "parent-1",
    });
    expect(mix.items).toEqual([]);
  });

  it("includes listening for a TOEFL child and keeps the budget rule", () => {
    const mix = assembleDailyMix({
      budgetMinutes: 30,
      dueVocab: [],
      dueMistakes: [],
      candidates: [listeningCandidate],
      tracks: ["toefl"],
      householdParentId: "parent-1",
    });
    expect(mix.items).toEqual([
      { kind: "listening", refId: "lecture-1", estimatedMinutes: 3 },
    ]);
  });
});
