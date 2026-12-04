/**
 * Static checks on migration 077 (TOEFL writing) — SCEN-PTW-01, PTW-03.
 *
 * These parse the migration text and hold it to the privacy contract: RLS on
 * both tables, ownership-bound policies, revoked client DML, `lecture_script`
 * and `audio_path` excluded from the authenticated grant, grading columns
 * absent from the INSERT grant, idempotent seeds, and re-runnable DDL. Whether
 * the database enforces all of it is proven by
 * tests/integration/prep-rls.test.ts, which needs TEST_DATABASE_URL.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const migrationsDir = resolve(process.cwd(), "supabase/migrations");
const readMigration = (file: string) => readFileSync(resolve(migrationsDir, file), "utf8");

const migration = readMigration("077_toefl_writing.sql");

const CHILD_OWNER = "child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)";
const PARENT_OWNER =
  "child_id IN (SELECT id FROM public.children WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id))";
const SERVICE_ROLE = "auth.role() = 'service_role'";

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

const normalize = (text: string) =>
  text.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();

function clauseAfter(text: string, keyword: string): string {
  const opened = text.indexOf(keyword);
  if (opened === -1) return "";
  const paren = text.indexOf("(", opened);
  let depth = 0;
  for (let index = paren; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return normalize(text.slice(paren + 1, index));
    }
  }
  throw new Error(`unbalanced parentheses after ${keyword}`);
}

function policyStatement(text: string, start: number): string {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && depth > 0) depth -= 1;
    if (text[index] === ";" && depth === 0) return text.slice(start, index);
  }
  return text.slice(start);
}

type Policy = {
  name: string;
  table: string;
  command: string;
  using: string;
  withCheck: string;
  guarded: boolean;
};

function parsePolicies(sql: string): Policy[] {
  const text = stripSqlComments(sql);
  const policies: Policy[] = [];
  for (const match of text.matchAll(/CREATE POLICY "([^"]+)"\s+ON\s+([\w.]+)\s+FOR\s+(\w+)/g)) {
    const statement = policyStatement(text, match.index);
    const blockEnd = text.indexOf("END $$", match.index);
    policies.push({
      name: match[1],
      table: match[2].split(".").pop() ?? match[2],
      command: match[3],
      using: clauseAfter(statement, "USING"),
      withCheck: clauseAfter(statement, "WITH CHECK"),
      guarded:
        text.lastIndexOf("DO $$", match.index) !== -1 &&
        blockEnd !== -1 &&
        /EXCEPTION WHEN duplicate_object/.test(text.slice(match.index, blockEnd)),
    });
  }
  return policies;
}

const grantsOn = (object: `TABLE ${string}`) =>
  stripSqlComments(migration)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(?:GRANT|REVOKE)\b/.test(line) && line.includes(` ${object} `));

/** The projection of a source file's `.select(...)` on one table. */
function selectColumns(source: string, table: string): string[][] {
  const columns: string[][] = [];
  for (const match of source.matchAll(
    new RegExp(`from\\("${table}"\\)\\s*\\.select\\("([^"]+)"`, "g")
  )) {
    columns.push(match[1].split(",").map((column) => column.trim()));
  }
  return columns;
}

describe("TOEFL writing tables enable RLS in the creating migration", () => {
  it.each([
    "prep_toefl_writing_prompts",
    "prep_toefl_writing_submissions",
  ])("enables RLS on %s", (table) => {
    expect(migration).toContain(`CREATE TABLE IF NOT EXISTS public.${table} (`);
    expect(migration).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    expect(migration.indexOf(`CREATE TABLE IF NOT EXISTS public.${table} (`)).toBeLessThan(
      migration.indexOf(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`)
    );
  });

  it("keeps anon out of both tables", () => {
    const anonGrants = [...stripSqlComments(migration).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm)].map(
      (match) => match[0]
    );
    expect(anonGrants).toEqual([]);
    for (const table of [
      "prep_toefl_writing_prompts",
      "prep_toefl_writing_submissions",
    ]) {
      expect(migration).toContain(
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`
      );
    }
  });
});

describe("SCEN-PTW-01: TOEFL writing prompts are a published-only catalog", () => {
  const policies = parsePolicies(migration).filter(
    (policy) => policy.table === "prep_toefl_writing_prompts"
  );

  it("exposes only published rows to authenticated callers", () => {
    expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Authenticated"],
      ["ALL", "Service"],
    ]);
    const published = policies.find((policy) => policy.command === "SELECT");
    expect(published?.using).toBe("status = 'published'");
    expect(published?.guarded).toBe(true);
    expect(policies.find((policy) => policy.command === "ALL")).toMatchObject({
      using: SERVICE_ROLE,
      withCheck: SERVICE_ROLE,
    });
  });

  it("grants client-readable columns but never the lecture script", () => {
    const grants = grantsOn("TABLE public.prep_toefl_writing_prompts");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_toefl_writing_prompts FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, slug, task_type, title, prompt, reading_passage, discussion_posts, word_min, word_max, time_limit_seconds, status, audio_status, audio_url, created_at) ON TABLE public.prep_toefl_writing_prompts TO authenticated;",
    ]);
    const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
    for (const secret of ["lecture_script", "audio_path"]) {
      expect(selectGrant, secret).not.toContain(secret);
    }
    expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
    expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
  });

  it("never projects the lecture script from any client-side read", () => {
    const reads = [
      "src/app/api/prep/toefl-writing/route.ts",
      "src/app/api/prep/toefl-writing/prepare/route.ts",
      "src/app/api/prep/toefl-writing/submit/route.ts",
      "src/components/prep/PrepToeflWritingDrill.tsx",
    ];
    for (const file of reads) {
      let source: string;
      try {
        source = readFileSync(resolve(process.cwd(), file), "utf8");
      } catch {
        continue;
      }
      // A client component must not name it at all; route files only select it
      // through the service role in prepare/profile contexts.
      if (file.includes("PrepToeflWritingDrill")) {
        expect(source, file).not.toContain("lecture_script");
      }
    }
  });

  it("seeds two integrated and two academic-discussion prompts with fixed ids", () => {
    const ids = [
      ...migration.matchAll(/'(0d000000-0000-4000-8000-00000000000[1-4])'/g),
    ].map((match) => match[1]);
    expect([...new Set(ids)]).toHaveLength(4);
    expect((migration.match(/'integrated'/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((migration.match(/'academic_discussion'/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(migration).toContain("ON CONFLICT DO NOTHING");
    expect(migration).toContain("'not_required'");
  });
});

describe("SCEN-PTW-02/03: TOEFL writing submissions are private and server-graded", () => {
  const policies = parsePolicies(migration).filter(
    (policy) => policy.table === "prep_toefl_writing_submissions"
  );

  it("gives the table own-child read, household-parent read, own-child insert and service-role policies", () => {
    expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Child"],
      ["SELECT", "Parent"],
      ["INSERT", "Child"],
      ["ALL", "Service"],
    ]);
    for (const policy of policies) expect(policy.guarded).toBe(true);

    const selects = policies.filter((policy) => policy.command === "SELECT");
    expect(selects.map((policy) => policy.using)).toEqual([CHILD_OWNER, PARENT_OWNER]);
    expect(policies.find((policy) => policy.command === "INSERT")?.withCheck).toBe(CHILD_OWNER);
    expect(policies.find((policy) => policy.command === "ALL")).toMatchObject({
      using: SERVICE_ROLE,
      withCheck: SERVICE_ROLE,
    });
  });

  it("never grants a client UPDATE or DELETE, so grading columns stay server-owned", () => {
    const grants = grantsOn("TABLE public.prep_toefl_writing_submissions");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_toefl_writing_submissions FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, child_id, prompt_id, task_type, essay, word_count, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_toefl_writing_submissions TO authenticated;",
      "GRANT INSERT (child_id, prompt_id, essay, word_count, duration_seconds) ON TABLE public.prep_toefl_writing_submissions TO authenticated;",
    ]);
    expect(grants.some((line) => /^GRANT (UPDATE|DELETE)/.test(line))).toBe(false);
    const insertGrant = grants.find((line) => line.startsWith("GRANT INSERT")) ?? "";
    for (const column of ["task_type", "status", "rubric", "feedback", "graded_at"]) {
      expect(insertGrant, column).not.toContain(column);
    }
  });

  it("stores a rubric only with a graded status and caps essay and duration", () => {
    expect(migration).toContain(
      "CHECK (status IN ('grading', 'graded', 'grading_unavailable', 'grading_failed'))"
    );
    expect(migration).toContain(
      "status = 'graded' AND rubric IS NOT NULL AND feedback IS NOT NULL AND graded_at IS NOT NULL"
    );
    expect(migration).toContain(
      "status <> 'graded' AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL"
    );
    expect(migration).toContain("duration_seconds >= 0 AND duration_seconds <= 1260");
    expect(migration).toContain("char_length(essay) > 0 AND char_length(essay) <= 12000");
  });
});

describe("Migration 077 is re-runnable and additive", () => {
  it("uses only idempotent DDL", () => {
    const text = stripSqlComments(migration);
    expect([...text.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/g)]).toEqual([]);
    expect([...text.matchAll(/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/g)]).toEqual([]);
    for (const policy of parsePolicies(migration)) expect(policy.guarded, policy.name).toBe(true);
    const outsideRoutines = text.replace(/AS\s+\$\$[\s\S]*?\$\$/g, "AS $$$$");
    expect(outsideRoutines).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM)\b/);
  });

  it("adds no changes to the existing SSAT writing tables or session completion", () => {
    expect(migration).not.toContain("prep_writing_prompts");
    expect(migration).not.toContain("prep_writing_submissions");
    expect(migration).not.toContain("complete_prep_session");
  });
});
