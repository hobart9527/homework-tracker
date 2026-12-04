/**
 * POST /api/prep/quantitative (SCEN-QS-06, 08, 09, 10).
 *
 * The service-role client is faked at the PostgREST boundary. Identity,
 * eligibility, safe projection, and idempotent persistence are the behavior
 * under test; the engine itself is covered by the templates suite.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

import { POST } from "@/app/api/prep/quantitative/route";

type Row = Record<string, any>;

const CHILD = {
  id: "child-1",
  parent_id: "parent-1",
  prep_enabled: true,
  prep_tracks: ["ssat"],
};

const uniqueKey = (row: Row) =>
  `${row.template_id}|${row.seed}|${row.domain}|${row.difficulty}`;

function makeStore() {
  const tables: Record<string, Row[]> = {
    prep_quantitative_items: [],
    prep_mistakes: [],
  };

  const project = (row: Row, selected: string): Row => {
    if (selected === "*") return row;
    const projected: Row = {};
    for (const column of selected.split(",").map((part) => part.trim())) {
      projected[column] = row[column];
    }
    return projected;
  };

  const service = {
    from: vi.fn((table: string) => {
      expect(Object.keys(tables)).toContain(table);
      const rows = tables[table];
      const filters: Array<(row: Row) => boolean> = [];
      let selected = "*";
      const builder: any = {
        upsert: async (row: Row) => {
          if (!rows.some((existing) => uniqueKey(existing) === uniqueKey(row))) {
            rows.push({ id: `item-${rows.length + 1}`, ...row });
          }
          return { error: null };
        },
        select: (columns?: string) => {
          selected = columns ?? "*";
          return builder;
        },
        eq: (key: string, value: unknown) => {
          filters.push((row) => row[key] === value);
          return builder;
        },
        in: (key: string, values: unknown[]) => {
          filters.push((row) => values.includes(row[key]));
          return builder;
        },
        maybeSingle: async () => {
          const found = rows.find((row) => filters.every((filter) => filter(row)));
          return { data: found ? project(found, selected) : null, error: null };
        },
        then: (
          resolve: (result: { data: Row[]; error: null }) => unknown,
          reject?: (reason: unknown) => unknown
        ) =>
          Promise.resolve({
            data: rows.filter((row) => filters.every((filter) => filter(row))).map((row) => project(row, selected)),
            error: null,
          }).then(resolve, reject),
      };
      return builder;
    }),
  };
  return {
    ...tables,
    rows: tables.prep_quantitative_items,
    service,
  };
}

type Options = {
  userId?: string | null;
  verifiedUserId?: string | null;
  child?: Row | null;
};

function wire(options: Options = {}) {
  const sessionUserId = options.userId === undefined ? "child-1" : options.userId;
  const verifiedUserId =
    options.verifiedUserId === undefined ? sessionUserId : options.verifiedUserId;
  const childQueries: Row[] = [];
  const childClient = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: sessionUserId ? { user: { id: sessionUserId } } : null },
      }),
      getUser: vi.fn().mockResolvedValue({
        data: { user: verifiedUserId ? { id: verifiedUserId } : null },
        error: verifiedUserId ? null : { message: "Auth session missing" },
      }),
    },
    from: vi.fn((table: string) => {
      expect(table).toBe("children");
      const builder: any = {
        select: () => builder,
        eq: (_key: string, value: unknown) => {
          childQueries.push(value as Row);
          return builder;
        },
        maybeSingle: async () => ({
          data: options.child === undefined ? CHILD : options.child,
          error: null,
        }),
      };
      return builder;
    }),
  };
  const store = makeStore();
  createClientMock.mockResolvedValue(childClient);
  createServiceRoleClientMock.mockResolvedValue(store.service);
  return { childClient, store, childQueries };
}

function request(body: unknown) {
  return new Request("http://localhost/api/prep/quantitative", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
});

describe("SCEN-QS-08: an eligible child receives safe items", () => {
  it("returns the requested count with safe fields only", async () => {
    const { store } = wire();
    const response = await POST(
      request({ childId: "child-1", count: 3, seed: 123 })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(3);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(
        ["difficulty", "domain", "id", "options", "stem"].sort()
      );
      expect(item).not.toHaveProperty("correct_answer");
      expect(item).not.toHaveProperty("correctAnswer");
      expect(item).not.toHaveProperty("explanation");
      expect(item).not.toHaveProperty("trap_types");
      expect(item.stem.trim()).not.toBe("");
      expect(item.options).toHaveLength(4);
      expect(["ssat_middle", "ssat_upper"]).toContain(item.difficulty);
    }
    expect(store.rows).toHaveLength(3);
    expect(new Set(body.items.map((item: Row) => item.domain))).toEqual(
      new Set(["arithmetic", "algebra", "geometry"])
    );
  });

  it("defaults to ten items when no count is supplied", async () => {
    wire();
    const response = await POST(request({ childId: "child-1", seed: 7 }));
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(10);
  });
});

describe("SCEN-QS-06: generation is idempotent", () => {
  it("the same template, seed, domain and difficulty yields one row and the same id", async () => {
    const { store } = wire();
    const payload = { childId: "child-1", count: 3, seed: 999, domain: "geometry" };

    const first = await (await POST(request(payload))).json();
    const second = await (await POST(request(payload))).json();

    expect(store.rows).toHaveLength(3);
    expect(second.items.map((item: Row) => item.id)).toEqual(
      first.items.map((item: Row) => item.id)
    );
    expect(new Set(store.rows.map(uniqueKey)).size).toBe(3);
  });
});

describe("SCEN-QS-09: ineligible callers are denied and nothing is generated", () => {
  it.each([
    ["prep disabled", { ...CHILD, prep_enabled: false }],
    ["no ssat track", { ...CHILD, prep_tracks: ["toefl"] }],
    ["empty tracks", { ...CHILD, prep_tracks: [] }],
  ])("403 for a child with %s", async (_label, child) => {
    const { store } = wire({ child });
    const response = await POST(request({ childId: "child-1", seed: 1 }));
    expect(response.status).toBe(403);
    expect(store.rows).toEqual([]);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });

  it("403 when the requested childId belongs to another household", async () => {
    const { store } = wire({ userId: "parent-2", child: CHILD });
    const response = await POST(request({ childId: "child-1", seed: 1 }));
    expect(response.status).toBe(403);
    expect(store.rows).toEqual([]);
  });

  it("403 when the child does not exist, without disclosing that", async () => {
    const { store } = wire({ child: null });
    const response = await POST(request({ childId: "ghost", seed: 1 }));
    expect(response.status).toBe(403);
    expect(store.rows).toEqual([]);
  });
});

describe("SCEN-QS-10: tampered session rejected", () => {
  it("401 before any ownership lookup, generation, or service-role write", async () => {
    const { childClient, store } = wire({
      userId: "child-1",
      verifiedUserId: null,
    });
    const response = await POST(request({ childId: "child-1", seed: 1 }));
    expect(response.status).toBe(401);
    expect(childClient.from).not.toHaveBeenCalled();
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
    expect(store.rows).toEqual([]);
  });
});

const storedItem = (id: string, status = "published"): Row => ({
  id,
  template_id: `template-${id}`,
  seed: 1,
  domain: "arithmetic",
  difficulty: "ssat_middle",
  stem: `stem ${id}`,
  options: ["a", "b", "c", "d"],
  correct_answer: "a",
  explanation: "because",
  trap_types: [null, "off_by_one", "sign_error", "unit_mismatch"],
  status,
});

describe("SCEN-QS-23: a scheduled plan executes its item ids", () => {
  it("resolves published ids in caller order, dedupes, and skips drafts", async () => {
    const { store } = wire();
    store.prep_quantitative_items.push(
      storedItem("q1"),
      storedItem("q2"),
      storedItem("q3"),
      storedItem("draft", "draft")
    );

    const response = await POST(
      request({ childId: "child-1", itemIds: ["q3", "q1", "q3", "draft", "missing"] })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.items.map((item: Row) => item.id)).toEqual(["q3", "q1"]);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(
        ["difficulty", "domain", "id", "options", "stem"].sort()
      );
      expect(item).not.toHaveProperty("trap_types");
    }
    // Scheduled execution never generates a substitute listing.
    expect(store.prep_quantitative_items).toHaveLength(4);
  });

  it("returns an empty queue when no scheduled id resolves", async () => {
    const { store } = wire();
    const response = await POST(
      request({ childId: "child-1", itemIds: ["missing"], mistakeIds: ["missing"] })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([]);
    expect(store.prep_quantitative_items).toEqual([]);
  });
});

describe("SCEN-QS-24: mistake refs resolve to their quantitative item", () => {
  it("keeps mistake order, ignores non-quantitative and foreign mistakes, and dedupes", async () => {
    const { store } = wire();
    store.prep_quantitative_items.push(
      storedItem("q1"),
      storedItem("q2"),
      storedItem("q3")
    );
    store.prep_mistakes.push(
      { id: "m1", child_id: "child-1", domain: "quantitative", item_ref_id: "q2" },
      { id: "m2", child_id: "child-1", domain: "reading", item_ref_id: "q3" },
      { id: "m3", child_id: "child-1", domain: "quantitative", item_ref_id: "q1" },
      { id: "m4", child_id: "child-2", domain: "quantitative", item_ref_id: "q3" }
    );

    const response = await POST(
      request({ childId: "child-1", mistakeIds: ["m1", "m2", "m3", "m4"] })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).items.map((item: Row) => item.id)).toEqual([
      "q2",
      "q1",
    ]);
  });

  it("puts mistake items before requested drills and collapses a duplicate", async () => {
    const { store } = wire();
    store.prep_quantitative_items.push(storedItem("q1"), storedItem("q2"));
    store.prep_mistakes.push({
      id: "m1",
      child_id: "child-1",
      domain: "quantitative",
      item_ref_id: "q2",
    });

    const response = await POST(
      request({ childId: "child-1", itemIds: ["q1", "q2"], mistakeIds: ["m1"] })
    );
    expect((await response.json()).items.map((item: Row) => item.id)).toEqual([
      "q2",
      "q1",
    ]);
  });
});

describe("owning parent and request validation", () => {
  it("an owning parent can request the drill on the child's behalf", async () => {
    wire({ userId: "parent-1" });
    const response = await POST(
      request({ childId: "child-1", count: 1, seed: 3, domain: "algebra" })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(1);
  });

  it.each([
    ["unknown domain", { childId: "child-1", domain: "calculus" }],
    ["bad count", { childId: "child-1", count: 0 }],
    ["non-integer count", { childId: "child-1", count: 2.5 }],
    ["negative seed", { childId: "child-1", seed: -1 }],
    ["bad difficulty", { childId: "child-1", difficulty: "sat" }],
    ["itemIds is not an array", { childId: "child-1", itemIds: "q1" }],
    ["itemIds has an empty id", { childId: "child-1", itemIds: [""] }],
    ["mistakeIds is not an array", { childId: "child-1", mistakeIds: 7 }],
    ["missing childId", {}],
  ])("400 for %s", async (_label, payload) => {
    wire();
    const response = await POST(request(payload));
    expect(response.status).toBe(400);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });
});
