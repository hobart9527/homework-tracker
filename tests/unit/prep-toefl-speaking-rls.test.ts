/**
 * Static checks on migration 078 (TOEFL speaking) — SCEN-SPK-01, SPK-03.
 *
 * These parse the migration text and hold it to the privacy contract: RLS on
 * both tables, published-only prompt reads, ownership-bound submission reads,
 * revoked client DML, `lecture_script` and `audio_path` excluded from the
 * authenticated grant, honest status shapes, idempotent seeds and re-runnable
 * DDL. Whether the database enforces all of it is proven by
 * tests/integration/prep-rls.test.ts, which needs TEST_DATABASE_URL.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const migrationsDir = resolve(process.cwd(), "supabase/migrations");
const readMigration = (file: string) => readFileSync(resolve(migrationsDir, file), "utf8");

const migration = readMigration("078_toefl_speaking.sql");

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

describe("TOEFL speaking tables enable RLS in the creating migration", () => {
  it.each([
    "prep_toefl_speaking_prompts",
    "prep_toefl_speaking_submissions",
  ])("enables RLS on %s", (table) => {
    expect(migration).toContain(`CREATE TABLE IF NOT EXISTS public.${table} (`);
    expect(migration).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    expect(migration.indexOf(`CREATE TABLE IF NOT EXISTS public.${table} (`)).toBeLessThan(
      migration.indexOf(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`)
    );
  });

  it("keeps anon out of both tables", () => {
    const anonGrants = [
      ...stripSqlComments(migration).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm),
    ].map((match) => match[0]);
    expect(anonGrants).toEqual([]);
    for (const table of [
      "prep_toefl_speaking_prompts",
      "prep_toefl_speaking_submissions",
    ]) {
      expect(migration).toContain(
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`
      );
    }
  });
});

describe("SCEN-SPK-01: TOEFL speaking prompts are a published-only catalog", () => {
  const policies = parsePolicies(migration).filter(
    (policy) => policy.table === "prep_toefl_speaking_prompts"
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
    const grants = grantsOn("TABLE public.prep_toefl_speaking_prompts");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_toefl_speaking_prompts FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, slug, task_type, title, prompt, reading_passage, preparation_seconds, response_seconds, status, audio_status, audio_url, created_at) ON TABLE public.prep_toefl_speaking_prompts TO authenticated;",
    ]);
    const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
    for (const secret of ["lecture_script", "audio_path"]) {
      expect(selectGrant, secret).not.toContain(secret);
    }
    expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
    expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
  });

  it("never projects the lecture script from any client-side read", () => {
    const clientFiles = [
      "src/components/prep/PrepToeflSpeakingDrill.tsx",
      "src/app/api/prep/toefl-speaking/route.ts",
      "src/app/api/prep/toefl-speaking/submit/route.ts",
    ];
    for (const file of clientFiles) {
      let source: string;
      try {
        source = readFileSync(resolve(process.cwd(), file), "utf8");
      } catch {
        continue;
      }
      const selects = [...source.matchAll(/\.select\(\s*"([^"]+)"/g)].map(
        (match) => match[1]
      );
      for (const columns of selects) {
        expect(columns, file).not.toContain("lecture_script");
        expect(columns, file).not.toContain("audio_path");
      }
    }
  });

  it("seeds two independent and two integrated prompts with fixed ids", () => {
    const ids = [
      ...migration.matchAll(/'(0c000000-0000-4000-8000-00000000000[1-4])'/g),
    ].map((match) => match[1]);
    expect([...new Set(ids)]).toHaveLength(4);
    expect((migration.match(/'independent'/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((migration.match(/'integrated'/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(migration).toContain("ON CONFLICT DO NOTHING");
    expect(migration).toContain("'not_required'");
  });
});

describe("SCEN-SPK-02/03: TOEFL speaking submissions are private and server-graded", () => {
  const policies = parsePolicies(migration).filter(
    (policy) => policy.table === "prep_toefl_speaking_submissions"
  );

  it("gives the table own-child read, household-parent read and service-role policies only", () => {
    expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Child"],
      ["SELECT", "Parent"],
      ["ALL", "Service"],
    ]);
    for (const policy of policies) expect(policy.guarded).toBe(true);

    const selects = policies.filter((policy) => policy.command === "SELECT");
    expect(selects.map((policy) => policy.using)).toEqual([CHILD_OWNER, PARENT_OWNER]);
    expect(policies.find((policy) => policy.command === "ALL")).toMatchObject({
      using: SERVICE_ROLE,
      withCheck: SERVICE_ROLE,
    });
  });

  it("never grants a client INSERT, UPDATE or DELETE", () => {
    const grants = grantsOn("TABLE public.prep_toefl_speaking_submissions");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_toefl_speaking_submissions FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, child_id, prompt_id, task_type, transcript, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_toefl_speaking_submissions TO authenticated;",
    ]);
    expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
  });

  it("stores a rubric only with a graded status and enforces honest failure shapes", () => {
    const text = normalize(migration);
    expect(text).toContain(
      "status IN ('graded', 'transcription_unavailable', 'transcription_failed', 'grading_unavailable', 'grading_failed')"
    );
    expect(text).toContain(
      "status = 'graded' AND transcript IS NOT NULL AND rubric IS NOT NULL AND feedback IS NOT NULL AND graded_at IS NOT NULL"
    );
    expect(text).toContain(
      "status IN ('transcription_unavailable', 'transcription_failed') AND transcript IS NULL AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL"
    );
    expect(text).toContain(
      "status IN ('grading_unavailable', 'grading_failed') AND transcript IS NOT NULL AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL"
    );
    expect(text).toContain("duration_seconds >= 0 AND duration_seconds <= 180");
  });

  it("has no audio column: audio is never persisted", () => {
    const submissionsTable = migration.slice(
      migration.indexOf("CREATE TABLE IF NOT EXISTS public.prep_toefl_speaking_submissions"),
      migration.indexOf("ALTER TABLE public.prep_toefl_speaking_submissions")
    );
    expect(submissionsTable).not.toMatch(/\baudio[_a-z]*\b/i);
    expect(submissionsTable).not.toMatch(/\b(base64|blob|bytes)\b/i);
  });
});

describe("Migration 078 is re-runnable and additive", () => {
  it("uses only idempotent DDL", () => {
    const text = stripSqlComments(migration);
    expect([...text.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/g)]).toEqual([]);
    expect([...text.matchAll(/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/g)]).toEqual([]);
    for (const policy of parsePolicies(migration)) expect(policy.guarded, policy.name).toBe(true);
    expect(text).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM)\b/);
  });

  it("adds no changes to existing tables or session completion", () => {
    expect(migration).not.toContain("prep_toefl_writing");
    expect(migration).not.toContain("prep_writing");
    expect(migration).not.toContain("complete_prep_session");
  });
});
