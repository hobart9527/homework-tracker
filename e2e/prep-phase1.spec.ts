/**
 * Prep Studio Phase 1 E2E (PREP-6): iPad viewport, reduced-motion emulation,
 * child Prep entry gating, honest check-in states, and the parent
 * toggle/insights/import-drawer flows.
 *
 * Environment: a running app (PLAYWRIGHT_BASE_URL, default http://localhost:3000)
 * plus Supabase credentials in .env.local (NEXT_PUBLIC_SUPABASE_URL,
 * NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY). The service role
 * provisions one test parent and one test child and removes them afterwards;
 * no existing family data is touched. Tests in this file run serially
 * (playwright.config.js: fullyParallel is false) and share that state.
 */
import { test, expect, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { normalizePasscode } from "../src/lib/auth/normalize-passcode";

// iPad viewport + reduced-motion emulation for every test in this file
// (playwright.config.js stays untouched).
test.use({
  viewport: { width: 1024, height: 768 },
  contextOptions: { reducedMotion: "reduce" },
  hasTouch: true,
});

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const PARENT_PASSCODE = process.env.E2E_PREP_PARENT_PASSCODE ?? "6666";
const CHILD_PASSCODE = process.env.E2E_PREP_CHILD_PASSCODE ?? "1234";
// Every run gets its own child: tests mutate prep_enabled and import rows,
// so a shared child would have its real data altered or deleted. The default
// name carries this run's id; an explicit E2E_PREP_CHILD_NAME that already
// exists makes provisioning fail instead of reusing it.
const RUN_ID = crypto.randomUUID().slice(0, 8);
const CHILD_NAME = process.env.E2E_PREP_CHILD_NAME ?? `E2E Prep Child ${RUN_ID}`;

let admin: SupabaseClient;
let parentId = "";
let childId = "";
let createdParentId: string | null = null;
let createdChildId: string | null = null;

// ---------------------------------------------------------------------------
// Provisioning (service role; mirrors src/app/api/children/create/route.ts
// and scripts/create-test-parent.mjs)
// ---------------------------------------------------------------------------

async function provision() {
  const { data: parents, error: lookupError } = await admin.rpc(
    "get_parent_by_passcode",
    { passcode_param: PARENT_PASSCODE }
  );
  if (lookupError) throw new Error(`E2E: parent lookup failed: ${lookupError.message}`);
  if (parents?.[0]?.id) {
    parentId = parents[0].id;
  } else {
    const id = crypto.randomUUID();
    const { error: authError } = await admin.auth.admin.createUser({
      id,
      email: `${id}@parent.local`,
      password: PARENT_PASSCODE,
      email_confirm: true,
    });
    if (authError) throw new Error(`E2E: parent auth user failed: ${authError.message}`);
    // parents columns come from migration 001 (no nickname column exists).
    const { error: insertError } = await admin
      .from("parents")
      .insert({ id, passcode: PARENT_PASSCODE });
    if (insertError) throw new Error(`E2E: parent row failed: ${insertError.message}`);
    parentId = id;
    createdParentId = id;
  }

  // Dedicated child only. Reusing an existing child would let the tests
  // mutate prep_enabled and let cleanup delete rows they did not create.
  const { data: existingChildren, error: childLookupError } = await admin
    .from("children")
    .select("id")
    .eq("parent_id", parentId)
    .eq("name", CHILD_NAME)
    .limit(1);
  if (childLookupError) throw new Error(`E2E: child lookup failed: ${childLookupError.message}`);
  if (existingChildren && existingChildren.length > 0) {
    throw new Error(
      `E2E: a child named "${CHILD_NAME}" already exists under the test parent; ` +
        `refusing to reuse shared data (pick another E2E_PREP_CHILD_NAME)`
    );
  }

  const { data: authData, error: authError } = await admin.auth.admin.createUser({
    email: `e2e-prep-child-${RUN_ID}@child.local`,
    password: normalizePasscode(CHILD_PASSCODE),
    email_confirm: true,
  });
  if (authError || !authData.user) {
    throw new Error(`E2E: child auth user failed: ${authError?.message}`);
  }
  const id = authData.user.id;
  const { error: emailError } = await admin.auth.admin.updateUserById(id, {
    email: `${id}@child.local`,
    email_confirm: true,
  });
  if (emailError) throw new Error(`E2E: child email finalize failed: ${emailError.message}`);
  const { error: childError } = await admin.from("children").insert({
    id,
    parent_id: parentId,
    name: CHILD_NAME,
    age: 12,
    gender: "female",
    password_hash: "e2e-managed-by-auth",
    avatar: "🦊",
    prep_enabled: false,
  });
  if (childError) throw new Error(`E2E: child row failed: ${childError.message}`);
  childId = id;
  createdChildId = id;
}

async function cleanup() {
  // Only records this run created are removed, by their captured ids. The
  // children row goes first: prep_* tables, homeworks and check-ins cascade
  // from it, and deleting the child's auth user alone would orphan it
  // (children.id has no FK to auth.users).
  if (createdChildId) {
    try {
      await admin.from("children").delete().eq("id", createdChildId);
      await admin.auth.admin.deleteUser(createdChildId);
    } catch {
      // best-effort cleanup
    }
  }
  if (createdParentId) {
    try {
      await admin.from("parents").delete().eq("id", createdParentId);
      await admin.auth.admin.deleteUser(createdParentId);
    } catch {
      // best-effort cleanup
    }
  }
}

async function setPrepEnabled(enabled: boolean) {
  const { error } = await admin
    .from("children")
    .update({ prep_enabled: enabled })
    .eq("id", childId);
  if (error) throw new Error(`E2E: failed to set prep_enabled=${enabled}: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Login helpers (real pages, real Supabase auth)
// ---------------------------------------------------------------------------

async function loginAsParent(page: Page) {
  await page.goto("/login");
  await page.waitForURL(/\/login/);
  const digits = page.locator('input[inputmode="numeric"]');
  await expect(digits.first()).toBeVisible();
  for (let i = 0; i < PARENT_PASSCODE.length; i += 1) {
    await digits.nth(i).fill(PARENT_PASSCODE[i]);
  }
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
}

async function loginAsChild(page: Page) {
  await page.goto("/child-login");
  await page.getByPlaceholder("输入你的名字").fill(CHILD_NAME);
  await page.getByRole("button", { name: "下一步" }).click();
  const digits = page.locator('input[inputmode="numeric"]');
  await expect(digits.first()).toBeVisible();
  for (let i = 0; i < CHILD_PASSCODE.length; i += 1) {
    await digits.nth(i).fill(CHILD_PASSCODE[i]);
  }
  await page.waitForURL(/\/(zh|en)?\/?$/, { timeout: 15000 });
}

function trackPrepRequests(page: Page): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (/\/api\/prep|prep_(vocab_cards|verbal_items|sessions|item_attempts|mistakes)/.test(url)) {
      requests.push(url);
    }
  });
  return requests;
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SYNONYM_ITEM = {
  id: "0b7fd340-1111-4111-8111-111111111111",
  source_type: "ai_generated",
  item_type: "synonym",
  difficulty_level: "ssat_middle",
  stem: "lucid",
  bridge_type: null,
  bridge_sentence: null,
  options: ["clear", "muddy", "rapid", "hidden", "fragile"],
  vocab_tier: "tier_2",
  status: "published",
  parent_id: null,
};

const MIX_RESPONSE = {
  mode: "daily_mix",
  budgetMinutes: 30,
  totalMinutes: 1,
  items: [{ kind: "verbal", refId: SYNONYM_ITEM.id, estimatedMinutes: 1 }],
};

function completionPayload(checkinStatus: string | null) {
  return {
    status: "completed",
    sessionId: "e2e-session-1",
    rawScore: 1,
    netScore: 1,
    correct: 1,
    incorrect: 0,
    skipped: 0,
    attempts: 1,
    vocabApplied: 0,
    items: [
      {
        itemRefId: SYNONYM_ITEM.id,
        domain: "verbal_synonym",
        isCorrect: true,
        actionState: "answered",
        explanation: "lucid comes from lux (light)",
      },
    ],
    checkin: checkinStatus ? { status: checkinStatus, homework_id: "hw-1" } : null,
  };
}

function stubDrillApis(page: Page, completionBody: unknown) {
  return Promise.all([
    page.route("**/api/prep/daily-mix**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MIX_RESPONSE) })
    ),
    page.route("**/api/prep/verbal**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [SYNONYM_ITEM] }) })
    ),
    page.route("**/rest/v1/rpc/prep_start_session**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "e2e-session-1", child_id: childId, session_mode: "daily_mix", prep_track: "ssat" }),
      })
    ),
    page.route("**/api/prep/sessions/complete**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(completionBody) })
    ),
  ]);
}

const INSIGHTS_PAYLOAD = {
  childId: "",
  generatedAt: "2026-12-04T12:00:00.000Z",
  windowDays: 90,
  windowStart: "2026-09-06",
  truncated: false,
  prepEnabled: true,
  questionTypes: {
    readingScope: "exam_passages",
    rows: [
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 3,
        incorrect: 1,
        skipped: 1,
        accuracy: 0.75,
      },
    ],
    unclassified: 0,
  },
  vocabulary: {
    tier: "tier_2",
    masteredIntervalDays: 21,
    total: 2,
    mastered: 1,
    learning: 1,
    new: 0,
    masteryRate: 0.5,
    method: "current_srs_state_replay",
    series: [{ date: "2026-12-04", total: 2, mastered: 1, masteryRate: 0.5 }],
  },
  wpm: { series: [], status: "unavailable", reason: "reading_duration_not_recorded" },
  skipGuess: {
    attempts: 5,
    skipped: 1,
    flaggedGuesses: 1,
    flaggedCorrect: 1,
    flaggedIncorrect: 0,
    skipNetPoints: 0,
    guessNetPoints: 1,
    guessMinusSkip: 1,
    guessAccuracy: 1,
    answeredAccuracy: 0.75,
  },
};

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

test.beforeAll(async ({ baseURL }) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SERVICE_ROLE_KEY) {
    throw new Error(
      "E2E prep-phase1 requires NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY (playwright.config.js loads .env.local)"
    );
  }
  admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  // Fail fast when the app is not running.
  const probe = await fetch(`${baseURL ?? "http://localhost:3000"}/login`).catch((error) => {
    throw new Error(`E2E: app is not reachable at ${baseURL}: ${error.message}`);
  });
  if (!probe.ok && probe.status !== 307 && probe.status !== 308) {
    throw new Error(`E2E: app at ${baseURL} returned ${probe.status} for /login`);
  }
  await provision();
});

test.afterAll(async () => {
  await cleanup();
});

// ---------------------------------------------------------------------------
// Environment: iPad viewport and reduced-motion emulation
// ---------------------------------------------------------------------------

test.describe("iPad viewport and reduced-motion", () => {
  test("the emulation is active for this spec", async ({ page }) => {
    expect(page.viewportSize()).toEqual({ width: 1024, height: 768 });
    const reduced = await page.evaluate(() =>
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
    expect(reduced).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Child entry gating (SCEN-ACT-05/06)
// ---------------------------------------------------------------------------

test.describe("Child Prep entry gating", () => {
  test("a Prep-disabled child sees no Prep entry and issues no Prep data request", async ({ page }) => {
    await setPrepEnabled(false);
    const prepRequests = trackPrepRequests(page);
    await loginAsChild(page);
    await page.goto("/");
    await expect(page.locator("text=今日").first()).toBeVisible({ timeout: 15000 });

    await expect(page.locator('a[href$="/prep"]')).toHaveCount(0);
    await expect(page.locator("text=备考")).toHaveCount(0);
    expect(prepRequests).toEqual([]);
  });

  test("a Prep-enabled child sees exactly one Prep entry with a ≥44pt touch target", async ({ page }) => {
    await setPrepEnabled(true);
    await loginAsChild(page);
    await page.goto("/");

    const entry = page.locator('a[href$="/prep"]');
    await expect(entry).toHaveCount(1);
    await expect(entry).toContainText("备考");
    const box = await entry.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);

    await setPrepEnabled(false);
  });

  test("the /prep gate redirects a disabled child home before any Prep data loads", async ({ page }) => {
    await setPrepEnabled(false);
    const prepRequests = trackPrepRequests(page);
    await loginAsChild(page);
    await page.goto("/prep");
    await page.waitForURL(/\/(zh|en)?\/?$/, { timeout: 15000 });
    await expect(page.locator('a[href$="/prep"]')).toHaveCount(0);
    expect(prepRequests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Honest check-in states (SCEN-SESS-12 matrix in a real browser)
// ---------------------------------------------------------------------------

const CHECKIN_CASES = [
  { status: "created", text: "打卡成功，作业已记录。" },
  { status: "deduped", text: "今天已经打过卡了。" },
  { status: "skipped", text: "没有匹配的每日作业，未自动打卡。" },
  { status: "failed", text: "打卡失败，练习成绩已保存，但作业记录未更新。" },
  { status: null, text: "打卡状态未知，请稍后查看。" },
] as const;

test.describe("Honest check-in states", () => {
  for (const { status, text } of CHECKIN_CASES) {
    test(`the drill reports ${status ?? "unknown"} exactly as the server sent it`, async ({ page }) => {
      await setPrepEnabled(true);
      await stubDrillApis(page, completionPayload(status));
      await loginAsChild(page);

      await page.goto("/prep");
      await expect(page.getByTestId("daily-mix-launch")).toBeVisible();
      await page.getByTestId("daily-mix-launch").click();
      await page.waitForURL(/\/prep\/verbal/);

      const option = page.getByTestId("answer-option").first();
      await expect(option).toBeVisible({ timeout: 15000 });
      await option.click();
      await page.getByTestId("submit-button").click();

      const banner = page.locator('[role="status"][data-checkin-status]');
      await expect(banner).toHaveAttribute(
        "data-checkin-status",
        status ?? "unknown",
        { timeout: 15000 }
      );
      await expect(banner).toContainText(text);
      if (status !== "created") {
        await expect(banner).not.toContainText("打卡成功");
      }

      // The pacing timer stays a live text countdown without animation CSS,
      // so reduced-motion hides nothing essential.
      const timer = page.getByTestId("pacing-timer");
      if (await timer.count()) {
        const animationName = await timer.evaluate(
          (element) => getComputedStyle(element).animationName
        );
        expect(animationName).toBe("none");
      }

      // No predicted score anywhere on the child feedback.
      await expect(page.locator("text=/预测|预估|scaled|percentile/i")).toHaveCount(0);

      await setPrepEnabled(false);
    });
  }
});

// ---------------------------------------------------------------------------
// Parent: Prep settings toggle
// ---------------------------------------------------------------------------

test.describe("Parent Prep settings", () => {
  test("toggling Prep saves through the real endpoint and updates the stored badge", async ({ page }) => {
    await setPrepEnabled(false);
    await loginAsParent(page);

    await page.goto("/settings/prep");
    const toggle = page.getByTestId(`prep-toggle-${childId}`);
    await expect(toggle).toHaveAttribute("aria-checked", "false");

    await toggle.click();
    await page.getByTestId(`prep-settings-save-${childId}`).click();
    await expect(page.getByTestId(`prep-settings-success-${childId}`)).toContainText("已保存：已开启");

    // The database actually changed (first-hand, not the rendered claim).
    const { data: row } = await admin
      .from("children")
      .select("prep_enabled")
      .eq("id", childId)
      .single();
    expect(row?.prep_enabled).toBe(true);
    await expect(page.getByTestId(`prep-stored-${childId}`)).toContainText("已开启");

    await setPrepEnabled(false);
  });

  test("a failed PATCH shows the error and never claims success", async ({ page }) => {
    await setPrepEnabled(false);
    await loginAsParent(page);
    await page.route("**/api/prep/settings", (route) =>
      route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Forbidden" }) })
    );

    await page.goto("/settings/prep");
    await page.getByTestId(`prep-toggle-${childId}`).click();
    await page.getByTestId(`prep-settings-save-${childId}`).click();

    const error = page.getByTestId(`prep-settings-error-${childId}`);
    await expect(error).toContainText("没有权限修改这个孩子的 Prep 设置");
    await expect(page.getByTestId(`prep-settings-success-${childId}`)).toHaveCount(0);
    // The stored badge did not move; the change did not land.
    await expect(page.getByTestId(`prep-stored-${childId}`)).toContainText("未开启");
    const { data: row } = await admin
      .from("children")
      .select("prep_enabled")
      .eq("id", childId)
      .single();
    expect(row?.prep_enabled).toBe(false);
  });

  test("out-of-range minutes are rejected without a server round trip", async ({ page }) => {
    await loginAsParent(page);
    await page.goto("/settings/prep");

    const daily = page.getByTestId(`prep-daily-minutes-${childId}`);
    await daily.fill("45");
    await page.getByTestId(`prep-settings-save-${childId}`).click();
    await expect(page.getByTestId(`prep-settings-error-${childId}`)).toContainText(
      "平日目标必须是 30–35 之间的整数"
    );
    await expect(page.getByTestId(`prep-settings-success-${childId}`)).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Parent: insights
// ---------------------------------------------------------------------------

test.describe("Parent Prep insights", () => {
  test("renders the four metric groups and the WPM empty state, without predicted scores", async ({ page }) => {
    await page.route("**/api/prep/parent-insights**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...INSIGHTS_PAYLOAD, childId }),
      })
    );
    await loginAsParent(page);
    await page.goto(`/settings/prep/insights?childId=${childId}`);

    await expect(page.getByTestId("insights-question-types")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("insights-vocabulary")).toBeVisible();
    await expect(page.getByTestId("insights-wpm")).toBeVisible();
    await expect(page.getByTestId("insights-skip-guess")).toBeVisible();
    await expect(page.getByTestId("qt-row").first()).toContainText("同义词");
    await expect(page.getByTestId("qt-row").first()).toContainText("75%");
    await expect(page.getByTestId("insights-wpm-empty")).toContainText("暂无阅读速度数据");
    await expect(page.getByTestId("insights-vocab-sparkline")).toBeVisible();

    // The vocabulary sparkline is static SVG: no animation under reduced motion.
    const segment = page.getByTestId("sparkline-segment").first();
    const animationName = await segment.evaluate(
      (element) => getComputedStyle(element).animationName
    );
    expect(animationName).toBe("none");

    await expect(page.locator("text=/预测|预估|scaled|percentile/i")).toHaveCount(0);
  });

  test("the real endpoint answers 200 with the contract shape for the owning parent", async ({ page }) => {
    await loginAsParent(page);
    const response = await page.request.get(`/api/prep/parent-insights?childId=${childId}`);
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.childId).toBe(childId);
    for (const group of ["questionTypes", "vocabulary", "wpm", "skipGuess"]) {
      expect(body).toHaveProperty(group);
    }
    expect(Array.isArray(body.questionTypes.rows)).toBe(true);
    expect(Array.isArray(body.vocabulary.series)).toBe(true);
    expect(body.wpm.series).toEqual([]);
    expect(body.wpm.reason).toBe("reading_duration_not_recorded");
    const keys = JSON.stringify(body);
    expect(keys).not.toMatch(/predict|scaled|percentile|scoreBand/i);
  });

  test("a real seeded session renders the computed accuracy, mastery, and net points", async ({ page }) => {
    // Seed: one completed session with 3 correct + 1 incorrect + 1 skipped
    // synonym attempts, one wrong flagged guess, and one mastered Tier-2 card.
    const sessionId = crypto.randomUUID();
    const itemIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const now = new Date();
    const stamp = (offsetHours: number) =>
      new Date(now.getTime() - offsetHours * 3600_000).toISOString();

    const { error: sessionError } = await admin.from("prep_sessions").insert({
      id: sessionId,
      child_id: childId,
      session_mode: "daily_mix",
      prep_track: "ssat",
      completed_at: stamp(2),
      duration_seconds: 300,
      items_completed: 5,
    });
    if (sessionError) throw new Error(`E2E: session seed failed: ${sessionError.message}`);

    const { error: attemptsError } = await admin.from("prep_item_attempts").insert([
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[0], selected_answer: "a", is_correct: true, action_state: "answered", time_spent_ms: 5000, created_at: stamp(2) },
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[1], selected_answer: "a", is_correct: true, action_state: "answered", time_spent_ms: 5000, created_at: stamp(2) },
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[2], selected_answer: "a", is_correct: true, action_state: "answered", time_spent_ms: 5000, created_at: stamp(2) },
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[3], selected_answer: "b", is_correct: false, action_state: "answered", time_spent_ms: 5000, created_at: stamp(2) },
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[4], selected_answer: null, is_correct: false, action_state: "skipped", time_spent_ms: 0, created_at: stamp(2) },
      { session_id: sessionId, child_id: childId, domain: "verbal_synonym", item_ref_id: itemIds[5], selected_answer: "b", is_correct: false, action_state: "flagged_guess", time_spent_ms: 5000, created_at: stamp(2) },
    ]);
    if (attemptsError) throw new Error(`E2E: attempts seed failed: ${attemptsError.message}`);

    const cardId = crypto.randomUUID();
    const { error: cardError } = await admin.from("prep_vocab_cards").insert({
      id: cardId,
      child_id: childId,
      word: "lucid",
      vocab_tier: "tier_2",
      srs_state: {
        schemaVersion: 1,
        revision: 6,
        intervalDays: 50,
        ease: 2.5,
        reps: 6,
        lapses: 0,
        dueAt: stamp(-24 * 7),
        lastReviewedAt: stamp(24),
      },
      created_at: stamp(24 * 3),
    });
    if (cardError) throw new Error(`E2E: card seed failed: ${cardError.message}`);

    try {
      await loginAsParent(page);
      await page.goto(`/settings/prep/insights?childId=${childId}`);

      const synonymRow = page.getByTestId("qt-row").first();
      await expect(synonymRow).toContainText("同义词", { timeout: 15000 });
      // 3 correct / (3 correct + 1 answered-incorrect + 1 incorrect guess) = 60%.
      await expect(synonymRow).toContainText("60%");
      await expect(page.getByTestId("vocab-total")).toContainText("1");
      await expect(page.getByTestId("vocab-mastered")).toContainText("1");
      await expect(page.getByTestId("vocab-mastery-rate")).toContainText("100%");
      await expect(page.getByTestId("sg-skipped")).toContainText("跳过 1 题");
      await expect(page.getByTestId("sg-flagged")).toContainText("标记猜测 1 题（对 0、错 1）");
      await expect(page.getByTestId("sg-flagged")).toContainText("-0.25");
      await expect(page.getByTestId("insights-wpm-empty")).toContainText("暂无阅读速度数据");
    } finally {
      await admin.from("prep_vocab_cards").delete().eq("id", cardId);
      await admin.from("prep_item_attempts").delete().eq("session_id", sessionId);
      await admin.from("prep_sessions").delete().eq("id", sessionId);
    }
  });

  test("a denied request renders the error state, never the metrics", async ({ page }) => {
    await page.route("**/api/prep/parent-insights**", (route) =>
      route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Not your child" }) })
    );
    await loginAsParent(page);
    await page.goto(`/settings/prep/insights?childId=${childId}`);

    await expect(page.getByTestId("insights-error")).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole("alert")).toContainText("没有权限查看这个孩子的 Prep 洞察。");
    await expect(page.getByTestId("insights-content")).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Parent: import drawer
// ---------------------------------------------------------------------------

test.describe("Parent import drawer", () => {
  test("CSV import creates the valid row and reports the rejected line", async ({ page }) => {
    await loginAsParent(page);
    await page.goto(`/settings/prep/insights?childId=${childId}`);

    await page.getByTestId("open-import-drawer").click();
    const drawer = page.getByTestId("prep-import-drawer");
    await expect(drawer).toBeVisible();

    await page.getByTestId("import-csv-input").fill("word,e2eabate,to lessen\nword,,no word");
    await page.getByTestId("import-csv-submit").click();

    await expect(page.getByTestId("import-success")).toHaveText("已导入 1 条。", { timeout: 15000 });
    await expect(page.getByTestId("import-error-entry")).toContainText("第 2 行");

    // The row landed in the Mistake Vault for this child only.
    const { data: rows } = await admin
      .from("prep_mistakes")
      .select("id, child_id, source, custom_snapshot")
      .eq("child_id", childId)
      .eq("source", "csv_import")
      .order("created_at", { ascending: false });
    expect(rows?.[0]?.custom_snapshot?.word).toBe("e2eabate");
    // Cleanup removes only the rows this run inserted, by their ids.
    const insertedIds = (rows ?? []).map((row) => row.id);
    expect(insertedIds.length).toBeGreaterThan(0);
    await admin.from("prep_mistakes").delete().in("id", insertedIds);
  });

  test("a rejected batch shows the failure and claims no success", async ({ page }) => {
    await loginAsParent(page);
    await page.route("**/api/prep/import/batch", (route) =>
      route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Not your child" }) })
    );
    await page.goto(`/settings/prep/insights?childId=${childId}`);
    await page.getByTestId("open-import-drawer").click();

    await page.getByTestId("import-csv-input").fill("word,abate,to lessen");
    await page.getByTestId("import-csv-submit").click();

    await expect(page.getByTestId("import-error")).toContainText("没有权限为这个孩子导入错题。");
    await expect(page.getByTestId("import-success")).toHaveCount(0);
    await expect(page.getByTestId("import-csv-input")).toHaveValue("word,abate,to lessen");
  });

  test("a PDF upload is rejected as an unsupported format, never as success", async ({ page }) => {
    await loginAsParent(page);
    await page.goto(`/settings/prep/insights?childId=${childId}`);
    await page.getByTestId("open-import-drawer").click();
    await page.getByTestId("import-tab-photo").click();

    await page.getByTestId("import-photo-input").setInputFiles({
      name: "worksheet.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4 fake pdf for e2e"),
    });
    await page.getByTestId("import-photo-upload").click();

    await expect(page.getByTestId("import-error")).toContainText("不支持的文件格式", { timeout: 15000 });
    await expect(page.getByTestId("import-ocr-preview")).toHaveCount(0);
    await expect(page.getByTestId("import-success")).toHaveCount(0);
  });

  test("photo OCR flows preview → confirm with the returned token", async ({ page }) => {
    const preview = {
      extractedText: "lucid (adj.)",
      fields: {
        domain: "verbal_synonym",
        customSnapshot: {
          kind: "question",
          prompt: "lucid",
          choices: ["clear", "muddy", "rapid", "hidden", "fragile"],
          answer: "clear",
        },
      },
      previewToken: "e2e-token",
    };
    await loginAsParent(page);
    await page.route("**/api/prep/import/photo-ocr**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ preview }) })
    );
    await page.route("**/api/prep/import/batch", async (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}");
      // The confirmation must carry the OCR source and the preview token.
      expect(body).toEqual({
        childId,
        source: "photo_ocr",
        items: [preview.fields],
        previewToken: "e2e-token",
      });
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ inserted: 1, errors: [] }) });
    });

    await page.goto(`/settings/prep/insights?childId=${childId}`);
    await page.getByTestId("open-import-drawer").click();
    await page.getByTestId("import-tab-photo").click();

    await page.getByTestId("import-photo-input").setInputFiles({
      name: "question.png",
      mimeType: "image/png",
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    await page.getByTestId("import-photo-upload").click();

    // Preview first: nothing is imported until the parent confirms.
    await expect(page.getByTestId("import-ocr-preview")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("ocr-prompt")).toHaveText("lucid");
    await expect(page.getByTestId("ocr-choices")).toContainText("clear（答案）");

    await page.getByTestId("import-ocr-confirm").click();
    await expect(page.getByTestId("import-success")).toHaveText("已导入 1 条。");
  });
});
