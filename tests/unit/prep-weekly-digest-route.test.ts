import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /api/prep/weekly-digest (SCEN-DIG-01..09). The service-role client and
 * Telegram sender are both mocked at the boundary; every assertion is about
 * the route's own authorization, claim-before-send idempotency and message
 * privacy.
 */

const createServiceRoleClientMock = vi.hoisted(() => vi.fn());
const sendTelegramTextMessageMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
  createServiceRoleClient: createServiceRoleClientMock,
}));

vi.mock("@/lib/telegram", () => ({
  sendTelegramTextMessage: sendTelegramTextMessageMock,
}));

import { GET } from "@/app/api/prep/weekly-digest/route";

type Row = Record<string, any>;

const NOW = "2026-12-04T12:00:00.000Z";
const WEEK_START = "2026-11-30";
const PARENT_A = "parent-a";
const PARENT_B = "parent-b";
const PARENT_C = "parent-c"; // chat id, no prep-enabled children
const PARENT_D = "parent-d"; // prep child, no chat id

const CHILD_A = "11111111-1111-4111-8111-111111111111";
const CHILD_A_OFF = "11111111-1111-4111-8111-111111111112";
const CHILD_B = "22222222-2222-4222-8222-222222222222";
const CHILD_D = "44444444-4444-4444-8444-444444444444";

function baseData() {
  return {
    parents: [
      { id: PARENT_A, telegram_chat_id: "chat-a", telegram_bot_token: "bot-a" },
      { id: PARENT_B, telegram_chat_id: "chat-b", telegram_bot_token: null },
      { id: PARENT_C, telegram_chat_id: "chat-c", telegram_bot_token: "bot-c" },
      { id: PARENT_D, telegram_chat_id: null, telegram_bot_token: "bot-d" },
    ],
    children: [
      { id: CHILD_A, parent_id: PARENT_A, name: "小明", prep_enabled: true },
      { id: CHILD_A_OFF, parent_id: PARENT_A, name: "小暗", prep_enabled: false },
      { id: CHILD_B, parent_id: PARENT_B, name: "小红", prep_enabled: true },
      { id: CHILD_D, parent_id: PARENT_D, name: "秘密", prep_enabled: true },
    ],
    prep_sessions: [
      { id: "s1", child_id: CHILD_A, completed_at: "2026-12-01T10:00:00.000Z" },
      { id: "s2", child_id: CHILD_A, completed_at: "2026-12-03T10:00:00.000Z" },
      { id: "s3", child_id: CHILD_A, completed_at: "2026-11-01T10:00:00.000Z" },
      { id: "s4", child_id: CHILD_B, completed_at: "2026-11-01T10:00:00.000Z" },
    ],
    prep_item_attempts: [
      { id: "a1", child_id: CHILD_A, is_correct: true, action_state: "answered", created_at: "2026-12-01T10:00:00.000Z" },
      { id: "a2", child_id: CHILD_A, is_correct: true, action_state: "answered", created_at: "2026-12-01T10:00:01.000Z" },
      { id: "a3", child_id: CHILD_A, is_correct: true, action_state: "answered", created_at: "2026-12-01T10:00:02.000Z" },
      { id: "a4", child_id: CHILD_A, is_correct: false, action_state: "answered", created_at: "2026-12-02T10:00:00.000Z" },
      { id: "a5", child_id: CHILD_A, is_correct: false, action_state: "skipped", created_at: "2026-12-02T10:00:01.000Z" },
      { id: "a6", child_id: CHILD_A, is_correct: true, action_state: "answered", created_at: "2026-11-01T10:00:00.000Z" },
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `b${index}`,
        child_id: CHILD_B,
        is_correct: true,
        action_state: "answered",
        created_at: `2026-12-02T11:00:0${index}.000Z`,
      })),
    ],
    prep_toefl_writing_submissions: [
      { id: "w1", child_id: CHILD_A, status: "graded", created_at: "2026-12-01T12:00:00.000Z", essay: "SECRET ESSAY" },
      { id: "w2", child_id: CHILD_A, status: "graded", created_at: "2026-12-02T12:00:00.000Z", essay: "SECRET ESSAY" },
      { id: "w3", child_id: CHILD_A, status: "grading", created_at: "2026-12-03T12:00:00.000Z", essay: "SECRET ESSAY" },
      { id: "w4", child_id: CHILD_A, status: "graded", created_at: "2026-11-01T12:00:00.000Z", essay: "SECRET ESSAY" },
    ],
    prep_toefl_speaking_submissions: [
      { id: "p1", child_id: CHILD_A, status: "graded", created_at: "2026-12-03T13:00:00.000Z", transcript: "SECRET TRANSCRIPT" },
      { id: "p2", child_id: CHILD_A, status: "grading_failed", created_at: "2026-12-03T13:00:01.000Z", transcript: "SECRET TRANSCRIPT" },
    ],
  } as Record<string, Row[]>;
}

type Recorded = { table: string; columns: string; kind: "select" | "insert" | "update" };

class QueryMock {
  private filters: Array<{ kind: "eq" | "gte" | "lt"; key: string; value: any }> = [];
  private columns = "*";
  private kind: Recorded["kind"] = "select";
  private insertPayload: Row | null = null;
  private updatePayload: Row | null = null;

  constructor(private db: DbMock, private table: string) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  insert(payload: Row) {
    this.kind = "insert";
    this.insertPayload = payload;
    return this;
  }
  update(payload: Row) {
    this.kind = "update";
    this.updatePayload = payload;
    return this;
  }
  eq(key: string, value: any) {
    this.filters.push({ kind: "eq", key, value });
    return this;
  }
  gte(key: string, value: any) {
    this.filters.push({ kind: "gte", key, value });
    return this;
  }
  lt(key: string, value: any) {
    this.filters.push({ kind: "lt", key, value });
    return this;
  }
  order() {
    return this;
  }
  single(): Promise<{ data: Row | null; error: { code?: string; message: string } | null }> {
    return this.resolve().then((result) => ({ data: result.data[0] ?? null, error: result.error }));
  }
  then<TResult1 = any, TResult2 = never>(
    onFulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.resolve().then(onFulfilled as any, onRejected);
  }

  private source(): Row[] {
    return this.table === "prep_weekly_digest_deliveries"
      ? this.db.deliveries
      : this.db.data[this.table] ?? [];
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      const value = row[filter.key];
      if (filter.kind === "eq") return value === filter.value;
      if (filter.kind === "gte") return value >= filter.value;
      return value < filter.value;
    });
  }

  private async resolve(): Promise<{
    data: Row[];
    error: { code?: string; message: string } | null;
  }> {
    this.db.queries.push({ table: this.table, columns: this.columns, kind: this.kind });

    if (this.kind === "insert") {
      const payload = this.insertPayload ?? {};
      if (
        this.table === "prep_weekly_digest_deliveries" &&
        this.db.deliveries.some(
          (row) =>
            row.parent_id === payload.parent_id && row.week_start === payload.week_start
        )
      ) {
        return {
          data: [],
          error: { code: "23505", message: "duplicate key value violates unique constraint" },
        };
      }
      const row = {
        id: `delivery-${this.db.nextDeliveryId++}`,
        created_at: NOW,
        updated_at: NOW,
        ...payload,
      };
      this.db.deliveries.push(row);
      return { data: [row], error: null };
    }

    if (this.kind === "update") {
      const updated = this.source().filter((row) => this.matches(row));
      for (const row of updated) Object.assign(row, this.updatePayload);
      return { data: updated, error: null };
    }

    return { data: this.source().filter((row) => this.matches(row)), error: null };
  }
}

class DbMock {
  data: Record<string, Row[]>;
  deliveries: Row[] = [];
  queries: Recorded[] = [];
  nextDeliveryId = 1;

  constructor(data: Record<string, Row[]>, deliveries: Row[] = []) {
    this.data = data;
    this.deliveries = deliveries;
  }

  from(table: string) {
    return new QueryMock(this, table);
  }

  delivery(parentId: string, weekStart = WEEK_START): Row | undefined {
    return this.deliveries.find(
      (row) => row.parent_id === parentId && row.week_start === weekStart
    );
  }
}

function useDb(db: DbMock) {
  createServiceRoleClientMock.mockResolvedValue(db);
  return db;
}

function request(secret?: string): Request {
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers["x-cron-secret"] = secret;
  return new Request("http://localhost/api/prep/weekly-digest", { headers });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  createServiceRoleClientMock.mockReset();
  sendTelegramTextMessageMock.mockReset();
  sendTelegramTextMessageMock.mockResolvedValue({ ok: true });
  process.env.CRON_SECRET = "cron-secret";
  process.env.TELEGRAM_BOT_TOKEN = "fallback-bot";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.CRON_SECRET;
  delete process.env.TELEGRAM_BOT_TOKEN;
});

// ---------------------------------------------------------------------------
// SCEN-DIG-01..03: cron authentication
// ---------------------------------------------------------------------------

describe("GET /api/prep/weekly-digest — cron authentication (SCEN-DIG-01..03)", () => {
  it("503 when CRON_SECRET is not configured, before any database or send", async () => {
    delete process.env.CRON_SECRET;
    const db = useDb(new DbMock(baseData()));
    const response = await GET(request("anything"));
    expect(response.status).toBe(503);
    expect(db.queries).toEqual([]);
    expect(sendTelegramTextMessageMock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["wrong", "not-the-secret"],
    ["empty", ""],
  ])("%s header is 401 and reads no parent or child data", async (_label, secret) => {
    const db = useDb(new DbMock(baseData()));
    const response = await GET(request(secret));
    expect(response.status).toBe(401);
    expect(db.queries).toEqual([]);
    expect(sendTelegramTextMessageMock).not.toHaveBeenCalled();
  });

  it("accepts the configured secret and proceeds", async () => {
    useDb(new DbMock(baseData()));
    const response = await GET(request("cron-secret"));
    expect(response.status).toBe(200);
    expect(sendTelegramTextMessageMock).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SCEN-DIG-04..07: household content and first delivery
// ---------------------------------------------------------------------------

describe("GET /api/prep/weekly-digest — weekly household digest (SCEN-DIG-04..07)", () => {
  it("sends one message per parent with a chat id and covers only their children", async () => {
    const db = useDb(new DbMock(baseData()));
    const response = await GET(request("cron-secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      weekStart: WEEK_START,
      weekEnd: "2026-12-06",
      parents: 3,
      sent: 2,
      skipped: 1,
      failed: 0,
    });

    expect(sendTelegramTextMessageMock).toHaveBeenCalledTimes(2);
    const calls = sendTelegramTextMessageMock.mock.calls.map((call) => call[0]);
    const toA = calls.find((call) => call.chatId === "chat-a")!;
    const toB = calls.find((call) => call.chatId === "chat-b")!;

    expect(toA.botToken).toBe("bot-a");
    expect(toA.text).toContain("孩子：小明");
    expect(toA.text).toContain("完成练习：2 次");
    expect(toA.text).toContain("答题：5 题（答对 3，答错 1）");
    expect(toA.text).toContain("正确率：75%");
    expect(toA.text).toContain("已评分写作：2 篇 · 已评分口语：1 次");
    // Neither the non-prep child nor another household appears.
    expect(toA.text).not.toContain("小暗");
    expect(toA.text).not.toContain("小红");
    expect(toA.text).not.toContain("秘密");

    // Parent B has no bot token of their own: the fallback env token is used.
    expect(toB.botToken).toBe("fallback-bot");
    expect(toB.text).toContain("孩子：小红");
    expect(toB.text).toContain("答题：5 题（答对 5，答错 0）");
    expect(toB.text).toContain("正确率：100%");
    expect(toB.text).not.toContain("小明");

    // First delivery: every claimed row ends sent or skipped.
    expect(db.delivery(PARENT_A)?.status).toBe("sent");
    expect(db.delivery(PARENT_A)?.sent_at).toBe(NOW);
    expect(db.delivery(PARENT_B)?.status).toBe("sent");
    expect(db.delivery(PARENT_C)?.status).toBe("skipped");
    expect(db.delivery(PARENT_D)).toBeUndefined();
  });

  it("never selects essays or transcripts (SCEN-DIG-05)", async () => {
    const db = useDb(new DbMock(baseData()));
    await GET(request("cron-secret"));

    for (const table of ["prep_toefl_writing_submissions", "prep_toefl_speaking_submissions"]) {
      const selects = db.queries.filter((query) => query.table === table);
      expect(selects.length).toBeGreaterThan(0);
      for (const query of selects) expect(query.columns).toBe("id");
    }
    for (const call of sendTelegramTextMessageMock.mock.calls) {
      expect(call[0].text).not.toContain("SECRET");
      expect(call[0].text).not.toMatch(/essay|transcript|answer key/i);
    }
  });

  it("skips a parent with no bot token without sending", async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    const db = useDb(new DbMock(baseData()));
    const response = await GET(request("cron-secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sent: 1, skipped: 2, failed: 0 });
    expect(sendTelegramTextMessageMock).toHaveBeenCalledTimes(1);
    expect(db.delivery(PARENT_B)?.status).toBe("skipped");
    expect(db.delivery(PARENT_B)?.sent_at ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SCEN-DIG-08/09: idempotency and honest failure
// ---------------------------------------------------------------------------

describe("GET /api/prep/weekly-digest — idempotent ledger (SCEN-DIG-08/09)", () => {
  it("a duplicate (parent, week) claim sends nothing and leaves the row untouched", async () => {
    const existing = {
      id: "delivery-existing",
      parent_id: PARENT_A,
      week_start: WEEK_START,
      status: "sent",
      sent_at: "2026-11-30T09:00:00.000Z",
      error: null,
      created_at: "2026-11-30T09:00:00.000Z",
      updated_at: "2026-11-30T09:00:00.000Z",
    };
    const db = useDb(new DbMock(baseData(), [existing]));
    const response = await GET(request("cron-secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sent: 1, skipped: 2, failed: 0 });
    expect(sendTelegramTextMessageMock).toHaveBeenCalledTimes(1);
    const calls = sendTelegramTextMessageMock.mock.calls.map((call) => call[0]);
    expect(calls[0].text).toContain("小红");
    expect(calls[0].text).not.toContain("小明");
    expect(db.delivery(PARENT_A)).toEqual(existing);
  });

  it("records a Telegram failure as failed with a bounded error and does not throw", async () => {
    sendTelegramTextMessageMock.mockImplementation(async (input: { text: string }) => {
      if (input.text.includes("小明")) {
        throw new Error("Telegram message send failed: chat not found");
      }
      return { ok: true };
    });
    const db = useDb(new DbMock(baseData()));
    const response = await GET(request("cron-secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sent: 1, skipped: 1, failed: 1 });

    const failedRow = db.delivery(PARENT_A)!;
    expect(failedRow.status).toBe("failed");
    expect(failedRow.error).toBe("Telegram message send failed: chat not found");
    expect(failedRow.sent_at ?? null).toBeNull();
    expect(db.delivery(PARENT_B)?.status).toBe("sent");
  });

  it("bounds a huge sender error to the ledger's 1000-character cap", async () => {
    sendTelegramTextMessageMock.mockImplementation(async (input: { text: string }) => {
      if (input.text.includes("小明")) throw new Error("x".repeat(5000));
      return { ok: true };
    });
    const db = useDb(new DbMock(baseData()));
    await GET(request("cron-secret"));
    expect((db.delivery(PARENT_A)!.error as string)).toHaveLength(1000);
  });
});
