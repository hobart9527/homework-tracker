// @vitest-environment node
/**
 * Database probes for the Prep Studio schema (migrations 071-074).
 *
 * These are the behavioral oracle for row-level security, the protected-column
 * trigger and the Prep RPCs. Static assertions on migration text cannot prove
 * any of that, so every probe here is gated on TEST_DATABASE_URL and is
 * reported as UNVERIFIABLE when it is unset.
 *
 * Point TEST_DATABASE_URL at an isolated, disposable database:
 *   - Empty Postgres, reached through a superuser connection. The harness
 *     creates the Supabase primitives it needs (roles anon / authenticated /
 *     service_role, auth.uid() / auth.role(), a minimal auth.users and storage
 *     schema), applies every migration in order, then runs the probes. A base
 *     file (001-070) that fails there is reported as DEGRADED and skipped;
 *     the run only continues when everything the Prep probes depend on exists.
 *   - A database that already has migrations 001-070. The harness applies only
 *     071-074 and never re-runs the base chain (065 deletes check-in rows).
 *
 * Each probe runs as one principal. A principal is a real role (`SET LOCAL
 * ROLE`) plus the JWT claim settings that auth.uid() and auth.role() read, all
 * scoped to one transaction on its own connection. A blocked statement is
 * expected to fail, so it runs under a savepoint and returns its error instead
 * of aborting the probe. Every "sees nothing" assertion is paired with a
 * control proving the row exists and is visible to its owner, so a missing
 * fixture can never pass as an access denial.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "";

describe("Prep RLS database probes gate", () => {
  it.runIf(!databaseUrl)(
    "reports UNVERIFIABLE: row-level security was not executed without TEST_DATABASE_URL",
    () => {
      // Written past the test runner's console capture: its default reporter hides
      // console output of passing tests, and this marker must stay visible.
      process.stderr.write(
        "[prep-rls] UNVERIFIABLE: TEST_DATABASE_URL is not set. Row-level security, " +
          "the protected-column trigger and the Prep RPCs were not executed against a " +
          "database. tests/unit/prep-rls-policies.test.ts only checks the migration text.\n"
      );
      expect(databaseUrl).toBe("");
    }
  );

  it.runIf(Boolean(databaseUrl))("runs the probes against TEST_DATABASE_URL", () => {
    expect(databaseUrl).not.toBe("");
  });
});

const gated = databaseUrl ? describe : describe.skip;

gated("Prep RLS database probes", () => {
  type Row = Record<string, unknown>;
  type QueryResult = { rows: Row[]; rowCount: number | null };
  type PgClient = {
    query(text: string, values?: unknown[]): Promise<QueryResult>;
    end(): Promise<void>;
  };
  type Sql = (text: string, values?: unknown[]) => Promise<QueryResult>;
  type DbError = { code: string; message: string };
  /** One statement under a savepoint: a failure comes back as data. */
  type Probe = (text: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number; error: DbError | null }>;

  type Principal = "admin" | "service" | "anon" | "childA1" | "childA2" | "childB1" | "parentA" | "parentB";

  const id = (tail: string) => `00000000-0000-4000-8000-${tail}`;
  // Household 1: parentA with childA1 and childA2. Household 2: parentB with childB1.
  const PARENT_A = id("0000000000a1");
  const PARENT_B = id("0000000000b1");
  const CHILD_A1 = id("0000000000a2");
  const CHILD_A2 = id("0000000000a3");
  const CHILD_B1 = id("0000000000b2");
  const CHILD_TEMP = id("0000000000c1");
  const HOUSEHOLD_CHILDREN = [CHILD_A1, CHILD_A2, CHILD_B1];

  const ARTICLE = id("0000000000d1");
  const QUESTION_1 = id("0000000000d2");
  const QUESTION_2 = id("0000000000d3");
  const QUESTION_3 = id("0000000000d4");
  const DRAFT_ARTICLE = id("0000000000d5");
  const DRAFT_QUESTION = id("0000000000d6");
  const QUESTION_KEYS: Record<string, string> = { [QUESTION_1]: "B", [QUESTION_2]: "A", [QUESTION_3]: "C" };

  const ITEM_GLOBAL_SYNONYM = id("0000000000e1");
  const ITEM_GLOBAL_ANALOGY = id("0000000000e2");
  const ITEM_GLOBAL_DRAFT = id("0000000000e3");
  const ITEM_HOME_A = id("0000000000e4");
  const ITEM_HOME_B = id("0000000000e5");
  const ITEM_PARENT_A_NEW = id("0000000000e6");
  const ITEM_GLOBAL_ARCHIVED = id("0000000000e7");

  const QUANT_ARITHMETIC = id("0000000000e8");
  const QUANT_GEOMETRY = id("0000000000e9");
  const QUANT_ALGEBRA = id("0000000000ea");
  const QUANT_DRAFT = id("0000000000eb");
  const QUANT_ARCHIVED = id("0000000000ec");
  const QUANT_ITEMS = [QUANT_ARITHMETIC, QUANT_GEOMETRY, QUANT_ALGEBRA, QUANT_DRAFT, QUANT_ARCHIVED];

  // Seeded by 075 with fixed ids; the probes reset them to draft at fixture time.
  const LISTEN_SLEEP = "0f000000-0000-4000-8000-000000000001";
  const LISTEN_CITIES = "0f000000-0000-4000-8000-000000000002";
  const LISTEN_SLEEP_QUESTIONS = [
    "0f000000-0000-4000-8000-000000000011",
    "0f000000-0000-4000-8000-000000000012",
    "0f000000-0000-4000-8000-000000000013",
  ];
  const LISTEN_CITY_QUESTION = "0f000000-0000-4000-8000-000000000021";
  const LISTEN_SLEEP_KEYS: Record<string, string> = {
    [LISTEN_SLEEP_QUESTIONS[0]]: "The sleeping brain stays active and performs essential jobs.",
    [LISTEN_SLEEP_QUESTIONS[1]]: "It moves important information into long-term storage.",
    [LISTEN_SLEEP_QUESTIONS[2]]: "To suggest that the sleeping brain continues working on problems.",
  };

  // 076 seeds three published prompts; probes add one draft and seed one
  // submission per household.
  const WRITE_PROMPTS = [
    "0e000000-0000-4000-8000-000000000001",
    "0e000000-0000-4000-8000-000000000002",
    "0e000000-0000-4000-8000-000000000003",
  ];
  const WRITE_DRAFT_PROMPT = "0e000000-0000-4000-8000-0000000000ff";
  const WRITE_A1 = id("000000000101");
  const WRITE_B1 = id("000000000102");
  const WRITE_RUBRIC = { ideas: 3, organization: 2, language: 4, conventions: 3, overall: 3 };

  // 077 seeds two integrated and two academic-discussion prompts; probes add
  // one draft integrated prompt and one submission per household.
  const TOEFL_PROMPTS = [
    "0d000000-0000-4000-8000-000000000001",
    "0d000000-0000-4000-8000-000000000002",
    "0d000000-0000-4000-8000-000000000003",
    "0d000000-0000-4000-8000-000000000004",
  ];
  const TOEFL_DRAFT_PROMPT = "0d000000-0000-4000-8000-0000000000ff";
  const TOEFL_A1 = id("000000000111");
  const TOEFL_B1 = id("000000000112");
  const TOEFL_RUBRIC = {
    task_fulfillment: 3,
    organization: 3,
    language_use: 2,
    development_and_accuracy: 3,
    overall: 3,
  };

  // 078 seeds two independent and two integrated prompts; probes add one
  // draft integrated prompt and one submission per household.
  const SPEAK_PROMPTS = [
    "0c000000-0000-4000-8000-000000000001",
    "0c000000-0000-4000-8000-000000000002",
    "0c000000-0000-4000-8000-000000000003",
    "0c000000-0000-4000-8000-000000000004",
  ];
  const SPEAK_DRAFT_PROMPT = "0c000000-0000-4000-8000-0000000000ff";
  const SPEAK_A1 = id("000000000121");
  const SPEAK_B1 = id("000000000122");
  const SPEAK_RUBRIC = {
    delivery: 3,
    language_use: 4,
    topic_development: 2,
    overall: 3,
  };

  const MISTAKE_A1 = id("0000000000f1");
  const MISTAKE_B1 = id("0000000000f2");
  const MASTERED_ID = id("0000000000f3");

  const PREP_MIGRATIONS = [
    "071_prep_studio_core_tables.sql",
    "072_reading_exam_profiles.sql",
    "073_prep_session_completion.sql",
    "074_quantitative_studio.sql",
    "075_toefl_listening_lab.sql",
    "076_ssat_writing.sql",
    "077_toefl_writing.sql",
    "078_toefl_speaking.sql",
    "079_prep_weekly_digest.sql",
  ];
  const migrationsDir = resolve(process.cwd(), "supabase/migrations");

  const PRINCIPALS: Record<Exclude<Principal, "admin">, { role: string; sub: string | null }> = {
    service: { role: "service_role", sub: null },
    anon: { role: "anon", sub: null },
    childA1: { role: "authenticated", sub: CHILD_A1 },
    childA2: { role: "authenticated", sub: CHILD_A2 },
    childB1: { role: "authenticated", sub: CHILD_B1 },
    parentA: { role: "authenticated", sub: PARENT_A },
    parentB: { role: "authenticated", sub: PARENT_B },
  };

  let PgClientClass: new (config: { connectionString: string }) => PgClient;

  function readError(error: unknown): DbError {
    const candidate = error as { code?: unknown; message?: unknown };
    return {
      code: typeof candidate.code === "string" ? candidate.code : "UNKNOWN",
      message: typeof candidate.message === "string" ? candidate.message : String(error),
    };
  }

  /** Runs statements on one connection as one principal, inside one transaction. */
  async function withPrincipal<T>(
    principal: Principal,
    run: (sql: Sql, probe: Probe) => Promise<T>,
    options: { transaction: boolean } = { transaction: true }
  ): Promise<T> {
    const client = new PgClientClass({ connectionString: databaseUrl });
    await client.connect();
    try {
      if (options.transaction) await client.query("BEGIN");
      const identity = principal === "admin" ? null : PRINCIPALS[principal];
      if (identity) {
        try {
          await client.query(`SET LOCAL ROLE "${identity.role}"`);
          const claims = identity.sub === null ? { role: identity.role } : { role: identity.role, sub: identity.sub };
          await client.query("SELECT set_config('request.jwt.claims', $1::text, true)", [JSON.stringify(claims)]);
          if (identity.sub !== null) {
            await client.query(
              "SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true)",
              [identity.sub, identity.role]
            );
          }
        } catch (error) {
          throw new Error(
            `TEST_DATABASE_URL connection cannot act as role "${identity.role}". ` +
              "Use an isolated database reached through a superuser connection. " +
              readError(error).message
          );
        }
      }
      const sql: Sql = (text, values) => client.query(text, values);
      const probe: Probe = async (text, values) => {
        await client.query("SAVEPOINT prep_rls_probe");
        try {
          const result = await client.query(text, values);
          await client.query("RELEASE SAVEPOINT prep_rls_probe");
          return { rows: result.rows, rowCount: result.rowCount ?? 0, error: null };
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT prep_rls_probe");
          return { rows: [], rowCount: 0, error: readError(error) };
        }
      };
      const result = await run(sql, probe);
      if (options.transaction) await client.query("COMMIT");
      return result;
    } catch (error) {
      if (options.transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
  }

  /** Admin statements outside a transaction, for migration files that carry their own. */
  const asAdmin = <T>(run: (sql: Sql, probe: Probe) => Promise<T>) =>
    withPrincipal("admin", run, { transaction: false });

  /** Splits SQL on top-level semicolons, respecting quotes, comments and dollar quoting. */
  function splitSqlStatements(sql: string): string[] {
    const statements: string[] = [];
    let current = "";
    let index = 0;
    const take = (end: number) => {
      current += sql.slice(index, end);
      index = end;
    };
    while (index < sql.length) {
      const char = sql[index];
      if (char === "-" && sql[index + 1] === "-") {
        const end = sql.indexOf("\n", index);
        take(end === -1 ? sql.length : end);
      } else if (char === "/" && sql[index + 1] === "*") {
        let depth = 1;
        let end = index + 2;
        while (end < sql.length && depth > 0) {
          if (sql.startsWith("/*", end)) { depth += 1; end += 2; } else if (sql.startsWith("*/", end)) { depth -= 1; end += 2; } else end += 1;
        }
        take(end);
      } else if (char === "$") {
        const delimiter = /^(\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/.exec(sql.slice(index))?.[1];
        if (!delimiter) { take(index + 1); continue; }
        const end = sql.indexOf(delimiter, index + delimiter.length);
        take(end === -1 ? sql.length : end + delimiter.length);
      } else if (char === "'") {
        let end = index + 1;
        while (end < sql.length) {
          if (sql[end] === "'" && sql[end + 1] !== "'") break;
          end += sql[end] === "'" ? 2 : 1;
        }
        take(end + 1);
      } else if (char === '"') {
        const end = sql.indexOf('"', index + 1);
        take(end === -1 ? sql.length : end + 1);
      } else if (char === ";") {
        if (current.trim()) statements.push(current.trim());
        current = "";
        index += 1;
      } else {
        take(index + 1);
      }
    }
    if (current.trim()) statements.push(current.trim());
    return statements;
  }

  type MigrationFailure = { file: string; message: string };

  /**
   * Applies migration files like the CLI: one file in one transaction, except
   * that CREATE INDEX CONCURRENTLY cannot run inside one.
   */
  async function applyMigrationFiles(files: string[], options: { tolerateFailures?: boolean } = {}): Promise<MigrationFailure[]> {
    const failures: MigrationFailure[] = [];
    await asAdmin(async (sql) => {
      for (const file of files) {
        const text = readFileSync(join(migrationsDir, file), "utf8");
        try {
          if (/\bCONCURRENTLY\b/.test(text)) {
            for (const statement of splitSqlStatements(text)) await sql(statement);
          } else {
            await sql(text);
          }
        } catch (error) {
          if (!options.tolerateFailures) {
            throw new Error(`migration ${file} failed: ${readError(error).message}`, { cause: error });
          }
          failures.push({ file, message: readError(error).message });
        }
      }
    });
    return failures;
  }

  /**
   * What the Prep probes need from migrations 001-070. A base file that failed
   * to apply is only harmless while none of these is missing.
   */
  async function assertBasePrerequisites(): Promise<void> {
    const missing = await asAdmin(async (sql) => {
      const policies = await sql(
        "SELECT tablename || '.' || policyname AS name FROM pg_policies WHERE schemaname = 'public' AND (tablename, policyname) IN " +
          "(('children', 'Child can view own profile'), ('children', 'Child can update own reading level'), " +
          "('children', 'Parent can manage children'), ('parents', 'Parents can view own data'))"
      );
      const columns = await sql(
        "SELECT table_name || '.' || column_name AS name FROM information_schema.columns " +
          "WHERE table_schema = 'public' AND (table_name, column_name) IN " +
          "(('reading_questions', 'correct_answer'), ('reading_articles', 'status'), ('children', 'reading_level_en'), ('check_ins', 'id'))"
      );
      const constraints = await sql("SELECT conname AS name FROM pg_constraint WHERE conname = 'reading_questions_question_type_check'");
      const present = new Set([...policies.rows, ...columns.rows, ...constraints.rows].map((row) => row.name));
      const required = [
        "children.Child can view own profile",
        "children.Child can update own reading level",
        "children.Parent can manage children",
        "parents.Parents can view own data",
        "reading_questions.correct_answer",
        "reading_articles.status",
        "children.reading_level_en",
        "check_ins.id",
        "reading_questions_question_type_check",
      ];
      return required.filter((name) => !present.has(name));
    });
    if (missing.length) {
      throw new Error(
        "base schema prerequisite missing after bootstrap: " + missing.join(", ") +
          ". Fix the base migrations, or point TEST_DATABASE_URL at a database with 001-070 applied."
      );
    }
  }

  /** Creates Supabase primitives only where they are missing. A no-op on Supabase. */
  async function ensureSupabasePrimitives(): Promise<void> {
    await asAdmin(async (sql) => {
      for (const role of ["anon", "authenticated"]) {
        await sql(
          `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$;`
        );
      }
      await sql(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') " +
          "THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$;"
      );
      await sql("CREATE SCHEMA IF NOT EXISTS auth");
      await sql("CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text)");
      // Same definition as Supabase, reading the per-request JWT claim settings.
      await sql(
        "DO $$ BEGIN " +
          "IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = to_regnamespace('auth') AND proname = 'uid') THEN " +
          "CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $fn$ " +
          "SELECT coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), " +
          "nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $fn$; " +
          "END IF; " +
          "IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = to_regnamespace('auth') AND proname = 'role') THEN " +
          "CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $fn$ " +
          "SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), " +
          "nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role') $fn$; " +
          "END IF; END $$;"
      );
      await sql("CREATE SCHEMA IF NOT EXISTS storage");
      await sql("CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text, public boolean, allowed_mime_types text[])");
      await sql("CREATE TABLE IF NOT EXISTS storage.objects (bucket_id text, name text)");
    });
  }

  /**
   * Supabase grants every new public object to the API roles by default
   * privileges. An empty Postgres needs the same starting point, otherwise the
   * revocations in 071 would have nothing to revoke and the probes would pass
   * for the wrong reason.
   */
  async function emulateSupabaseDefaultGrants(): Promise<void> {
    await asAdmin(async (sql) => {
      await sql("GRANT USAGE ON SCHEMA public, auth, storage TO anon, authenticated, service_role");
      await sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role");
      await sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role");
      await sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role");
    });
  }

  async function databaseIsEmpty(): Promise<boolean> {
    return asAdmin(async (sql) => {
      const result = await sql("SELECT to_regclass('public.children') IS NOT NULL AS present");
      return result.rows[0].present !== true;
    });
  }

  function baseMigrationFiles(): string[] {
    return readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql") && !PREP_MIGRATIONS.includes(file))
      .sort();
  }

  async function seedFixtures(): Promise<void> {
    await asAdmin(async (sql) => {
      // Reset everything the probes own, so a re-run starts from the same state.
      for (const child of [...HOUSEHOLD_CHILDREN, CHILD_TEMP]) {
        await sql("DELETE FROM public.children WHERE id = $1::uuid", [child]);
      }
      await sql("DELETE FROM public.parents WHERE id = ANY($1::uuid[])", [[PARENT_A, PARENT_B]]);
      await sql("DELETE FROM public.prep_verbal_items WHERE id = ANY($1::uuid[])", [
        [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, ITEM_GLOBAL_DRAFT, ITEM_HOME_A, ITEM_HOME_B, ITEM_PARENT_A_NEW],
      ]);
      await sql("DELETE FROM public.prep_quantitative_items WHERE id = ANY($1::uuid[])", [QUANT_ITEMS]);
      await sql("DELETE FROM public.reading_articles WHERE id = $1::uuid", [ARTICLE]);
      await sql("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [[PARENT_A, PARENT_B]]);

      await sql("INSERT INTO auth.users (id) VALUES ($1::uuid), ($2::uuid)", [PARENT_A, PARENT_B]);
      await sql(
        "INSERT INTO public.parents (id, passcode) VALUES ($1, 'prep-rls-probe'), ($2, 'prep-rls-probe')",
        [PARENT_A, PARENT_B]
      );
      for (const [child, parent, name] of [
        [CHILD_A1, PARENT_A, "Probe A1"],
        [CHILD_A2, PARENT_A, "Probe A2"],
        [CHILD_B1, PARENT_B, "Probe B1"],
      ] as const) {
        // No Prep fields on purpose: SCEN-ACT-01 reads the column defaults.
        await sql(
          "INSERT INTO public.children (id, parent_id, name, password_hash) VALUES ($1::uuid, $2::uuid, $3, 'probe')",
          [child, parent, name]
        );
      }

      await sql(
        "INSERT INTO public.reading_articles (id, topic_key, title, content, category, grade_level, status) " +
          "VALUES ($1::uuid, 'prep-rls-probe', 'Prep RLS probe', 'A short passage.', 'fiction', 7, 'published')",
        [ARTICLE]
      );
      for (const [index, question] of [QUESTION_1, QUESTION_2, QUESTION_3].entries()) {
        await sql(
          "INSERT INTO public.reading_questions (id, article_id, question_text, question_type, options, correct_answer, order_index) " +
            "VALUES ($1::uuid, $2::uuid, $3, 'detail', '[\"A\", \"B\", \"C\"]'::jsonb, $4, $5)",
          [question, ARTICLE, `Probe question ${index + 1}?`, QUESTION_KEYS[question], index]
        );
      }
      await sql(
        "INSERT INTO public.reading_articles (id, topic_key, title, content, category, grade_level, status) " +
          "VALUES ($1::uuid, 'prep-rls-draft', 'Prep RLS draft', 'A draft passage.', 'fiction', 7, 'draft')",
        [DRAFT_ARTICLE]
      );
      await sql(
        "INSERT INTO public.reading_questions (id, article_id, question_text, question_type, options, correct_answer, order_index) " +
          "VALUES ($1::uuid, $2::uuid, 'Draft question?', 'detail', '[\"A\", \"B\", \"C\"]'::jsonb, 'A', 0)",
        [DRAFT_QUESTION, DRAFT_ARTICLE]
      );

      const verbalItems = [
        [ITEM_GLOBAL_SYNONYM, null, "published", "synonym", "brave"],
        [ITEM_GLOBAL_ANALOGY, null, "published", "analogy", "small : tiny"],
        [ITEM_GLOBAL_DRAFT, null, "draft", "synonym", "cautious"],
        [ITEM_HOME_A, PARENT_A, "published", "analogy", "hand : glove"],
        [ITEM_HOME_B, PARENT_B, "published", "analogy", "paw : claw"],
        [ITEM_GLOBAL_ARCHIVED, null, "archived", "synonym", "timid"],
      ] as const;
      for (const [item, parent, status, type, key] of verbalItems) {
        await sql(
          "INSERT INTO public.prep_verbal_items (id, source_type, item_type, difficulty_level, stem, options, correct_answer, status, parent_id) " +
            "VALUES ($1::uuid, $2, $3, 'ssat_middle', 'Probe stem', '[\"a\", \"b\"]'::jsonb, $4, $5, $6::uuid)",
          [item, parent === null ? "ai_generated" : "parent_imported", type, key, status, parent]
        );
      }

      const quantitativeItems = [
        [QUANT_ARITHMETIC, "arith-percent-increase", 101, "arithmetic", "published", "90", "Increase 75 by 20%: 75 + 15 = 90."],
        [QUANT_GEOMETRY, "geo-rectangle-area", 102, "geometry", "published", "24", "Area is length × width = 6 × 4 = 24."],
        [QUANT_ALGEBRA, "alg-linear-solve", 103, "algebra", "published", "7", "3x + 4 = 25, so x = 7."],
        [QUANT_DRAFT, "arith-percent-increase", 104, "arithmetic", "draft", "60", "Draft explanation."],
        [QUANT_ARCHIVED, "geo-rectangle-area", 105, "geometry", "archived", "25", "Archived explanation."],
      ] as const;
      for (const [item, template, seed, domain, status, key, explanation] of quantitativeItems) {
        await sql(
          "INSERT INTO public.prep_quantitative_items " +
            "(id, template_id, seed, domain, difficulty, stem, options, correct_answer, explanation, trap_types, status) " +
            "VALUES ($1::uuid, $2, $3, $4, 'ssat_middle', 'Probe quantitative stem', '[\"90\", \"60\", \"15\", \"62.5\"]'::jsonb, $5, $6, '[]'::jsonb, $7)",
          [item, template, seed, domain, key, explanation, status]
        );
      }

      // 075 seeds these rows; reset the mutable state so a re-run starts from
      // the same draft, audio-free lectures.
      await sql(
        "UPDATE public.prep_listening_lectures " +
          "SET status = 'draft', audio_url = NULL, audio_path = NULL " +
          "WHERE id = ANY($1::uuid[])",
        [[LISTEN_SLEEP, LISTEN_CITIES]]
      );

      // 076 writing fixtures: one draft prompt that must stay invisible, and
      // one submission per household (seeded prompts are never mutated).
      await sql(
        "INSERT INTO public.prep_writing_prompts (id, slug, genre, title, prompt, status) " +
          "VALUES ($1::uuid, 'probe-draft', 'persuasive', 'Draft probe', 'Draft only.', 'draft') " +
          "ON CONFLICT DO NOTHING",
        [WRITE_DRAFT_PROMPT]
      );
      await sql(
        "INSERT INTO public.prep_writing_submissions " +
          "(id, child_id, prompt_id, essay, word_count, duration_seconds, status, rubric, feedback, graded_at) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'Probe essay A1', 3, 1000, 'graded', $4::jsonb, " +
          "\'{\"strengths\": [\"clear\"], \"improvements\": [\"detail\"]}\'::jsonb, now())",
        [WRITE_A1, CHILD_A1, WRITE_PROMPTS[0], JSON.stringify(WRITE_RUBRIC)]
      );
      await sql(
        "INSERT INTO public.prep_writing_submissions " +
          "(id, child_id, prompt_id, essay, word_count, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'Probe essay B1', 3, 1000, 'grading_failed')",
        [WRITE_B1, CHILD_B1, WRITE_PROMPTS[0]]
      );

      // 077 TOEFL writing fixtures: one draft integrated prompt whose lecture
      // script must stay unreadable, and one submission per household.
      await sql(
        "INSERT INTO public.prep_toefl_writing_prompts " +
          "(id, slug, task_type, title, prompt, reading_passage, lecture_script, " +
          "word_min, word_max, time_limit_seconds, status, audio_status) " +
          "VALUES ($1::uuid, 'probe-toefl-draft', 'integrated', 'Draft probe', 'Draft only.', " +
          "'Probe reading passage.', 'Probe secret lecture script.', 150, 225, 1200, 'draft', 'draft') " +
          "ON CONFLICT DO NOTHING",
        [TOEFL_DRAFT_PROMPT]
      );
      await sql(
        "INSERT INTO public.prep_toefl_writing_submissions " +
          "(id, child_id, prompt_id, task_type, essay, word_count, duration_seconds, status, rubric, feedback, graded_at) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'integrated', 'Probe TOEFL essay A1', 4, 1000, 'graded', $4::jsonb, " +
          "\'{\"strengths\": [\"clear\"], \"improvements\": [\"detail\"]}\'::jsonb, now())",
        [TOEFL_A1, CHILD_A1, TOEFL_PROMPTS[0], JSON.stringify(TOEFL_RUBRIC)]
      );
      await sql(
        "INSERT INTO public.prep_toefl_writing_submissions " +
          "(id, child_id, prompt_id, task_type, essay, word_count, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'academic_discussion', 'Probe TOEFL essay B1', 4, 500, 'grading_failed')",
        [TOEFL_B1, CHILD_B1, TOEFL_PROMPTS[2]]
      );

      // 078 TOEFL speaking fixtures: one draft integrated prompt whose lecture
      // script must stay unreadable, and one submission per household. The
      // graded row has a transcript; the failed row has neither transcript nor
      // grading columns.
      await sql(
        "INSERT INTO public.prep_toefl_speaking_prompts " +
          "(id, slug, task_type, title, prompt, reading_passage, lecture_script, " +
          "preparation_seconds, response_seconds, status, audio_status) " +
          "VALUES ($1::uuid, 'probe-speaking-draft', 'integrated', 'Draft probe', 'Draft only.', " +
          "'Probe speaking reading passage.', 'Probe speaking secret lecture script.', 20, 60, 'draft', 'draft') " +
          "ON CONFLICT DO NOTHING",
        [SPEAK_DRAFT_PROMPT]
      );
      await sql(
        "INSERT INTO public.prep_toefl_speaking_submissions " +
          "(id, child_id, prompt_id, task_type, transcript, duration_seconds, status, rubric, feedback, graded_at) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'integrated', 'Probe speaking transcript A1', 60, 'graded', $4::jsonb, " +
          "\'{\"strengths\": [\"clear\"], \"improvements\": [\"detail\"], \"model_response\": \"A model answer.\"}\'::jsonb, now())",
        [SPEAK_A1, CHILD_A1, SPEAK_PROMPTS[2], JSON.stringify(SPEAK_RUBRIC)]
      );
      await sql(
        "INSERT INTO public.prep_toefl_speaking_submissions " +
          "(id, child_id, prompt_id, task_type, transcript, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, $3::uuid, 'independent', NULL, 30, 'transcription_failed')",
        [SPEAK_B1, CHILD_B1, SPEAK_PROMPTS[0]]
      );

      for (const [mistake, child] of [[MISTAKE_A1, CHILD_A1], [MISTAKE_B1, CHILD_B1]] as const) {
        await sql(
          "INSERT INTO public.prep_mistakes (id, child_id, domain, item_ref_id) VALUES ($1::uuid, $2::uuid, 'reading', $3::uuid)",
          [mistake, child, QUESTION_3]
        );
      }
    });
  }

  async function cleanupFixtures(): Promise<void> {
    try {
      await asAdmin(async (sql) => {
        for (const child of [...HOUSEHOLD_CHILDREN, CHILD_TEMP]) {
          await sql("DELETE FROM public.children WHERE id = $1::uuid", [child]);
        }
        await sql("DELETE FROM public.parents WHERE id = ANY($1::uuid[])", [[PARENT_A, PARENT_B]]);
        await sql("DELETE FROM public.prep_verbal_items WHERE parent_id = ANY($1::uuid[])", [[PARENT_A, PARENT_B]]);
        await sql("DELETE FROM public.prep_verbal_items WHERE id = ANY($1::uuid[])", [
          [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, ITEM_GLOBAL_DRAFT, ITEM_GLOBAL_ARCHIVED],
        ]);
        await sql("DELETE FROM public.prep_quantitative_items WHERE id = ANY($1::uuid[])", [QUANT_ITEMS]);
        await sql("DELETE FROM public.prep_writing_submissions WHERE id = ANY($1::uuid[])", [[WRITE_A1, WRITE_B1]]);
        await sql("DELETE FROM public.prep_writing_prompts WHERE id = $1::uuid", [WRITE_DRAFT_PROMPT]);
        await sql("DELETE FROM public.prep_toefl_writing_submissions WHERE id = ANY($1::uuid[])", [[TOEFL_A1, TOEFL_B1]]);
        await sql("DELETE FROM public.prep_toefl_writing_prompts WHERE id = $1::uuid", [TOEFL_DRAFT_PROMPT]);
        await sql("DELETE FROM public.prep_toefl_speaking_submissions WHERE id = ANY($1::uuid[])", [[SPEAK_A1, SPEAK_B1]]);
        await sql("DELETE FROM public.prep_toefl_speaking_prompts WHERE id = $1::uuid", [SPEAK_DRAFT_PROMPT]);
        await sql("DELETE FROM public.reading_articles WHERE id = ANY($1::uuid[])", [[ARTICLE, DRAFT_ARTICLE]]);
        await sql("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [[PARENT_A, PARENT_B]]);
      });
    } catch (error) {
      process.stderr.write(`[prep-rls] fixture cleanup failed; remove rows manually: ${readError(error).message}\n`);
    }
  }

  const saveCard = (child: Principal, childId: string, word: string, payload: unknown) =>
    withPrincipal(child, (_sql, probe) =>
      probe("SELECT public.prep_save_vocab_card($1::uuid, $2::text, $3::jsonb) AS card", [childId, word, JSON.stringify(payload)])
    );

  const startSession = async (child: Principal, childId: string, mode = "daily_mix", track = "ssat") => {
    const result = await withPrincipal(child, (_sql, probe) =>
      probe("SELECT public.prep_start_session($1::uuid, $2::text, $3::text) AS session", [childId, mode, track])
    );
    return result;
  };

  const cardIdFor = async (childId: string, word: string) =>
    (await asAdmin(async (sql) => (await sql("SELECT id FROM public.prep_vocab_cards WHERE child_id = $1::uuid AND word = $2", [childId, word])).rows))[0]
      .id as string;

  const complete = (sessionId: string, childId: string, answers?: unknown, vocabUpdates?: unknown, duration = 600) =>
    withPrincipal("service", (_sql, probe) =>
      probe("SELECT public.complete_prep_session($1::uuid, $2::uuid, $3::integer, $4::jsonb, $5::jsonb) AS result", [
        sessionId,
        childId,
        duration,
        JSON.stringify(answers ?? []),
        JSON.stringify(vocabUpdates ?? []),
      ])
    );

  const answer = (itemRefId: string, domain: string, selectedAnswer: string | null, actionState = "answered", extra: Record<string, unknown> = {}) => ({
    itemRefId,
    domain,
    selectedAnswer,
    actionState,
    timeSpentMs: 12000,
    ...extra,
  });

  const sorted = (rows: Row[], column = "id") => rows.map((row) => row[column]).sort();

  /** Fingerprint of the schema objects 071-074 create, to compare across a re-apply. */
  async function schemaFingerprint(): Promise<string[]> {
    return asAdmin(async (sql) => {
      const policies = await sql(
        "SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies " +
          "WHERE schemaname = 'public' AND (tablename LIKE 'prep\\_%' OR tablename = 'children') " +
          "ORDER BY tablename, policyname, cmd"
      );
      const constraints = await sql(
        "SELECT c.conname, pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c " +
          "JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace " +
          "WHERE n.nspname = 'public' AND (t.relname LIKE 'prep\\_%' OR c.conname IN (" +
          "'children_prep_tracks_check', 'children_prep_daily_minutes_check', 'children_prep_weekend_minutes_check', " +
          "'reading_articles_passage_profile_check', 'reading_articles_vocab_tier_focus_check', " +
          "'reading_questions_question_type_check', 'reading_questions_evidence_span_check')) ORDER BY c.conname"
      );
      const functions = await sql(
        "SELECT p.proname, pg_get_function_arguments(p.oid) AS args, pg_get_functiondef(p.oid) AS definition, p.proacl " +
          "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
          "WHERE n.nspname = 'public' AND p.proname IN (" +
          "'complete_prep_session', 'prep_save_vocab_card', 'prep_reclassify_mistake', 'prep_import_mistakes', " +
          "'prep_start_session', 'reject_child_prep_config_update') ORDER BY p.proname"
      );
      const triggers = await sql(
        "SELECT tgname, pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid " +
          "WHERE c.relname = 'children' AND NOT t.tgisinternal ORDER BY tgname"
      );
      return [
        ...policies.rows.map((row) => `policy ${row.tablename} ${row.policyname} ${row.cmd} ${row.qual} | ${row.with_check}`),
        ...constraints.rows.map((row) => `constraint ${row.conname} ${row.definition}`),
        ...functions.rows.map((row) => `function ${row.proname}(${row.args}) ${row.proacl} ${String(row.definition).replace(/\s+/g, " ")}`),
        ...triggers.rows.map((row) => `trigger ${row.tgname} ${row.definition}`),
      ];
    });
  }

  beforeAll(async () => {
    // `pg` ships no TypeScript types and @types/pg is not installed.
    const module = (await import("pg")) as unknown as { Client?: unknown; default?: { Client?: unknown } };
    const Client = module.Client ?? module.default?.Client;
    if (typeof Client !== "function") throw new Error("`pg` could not be loaded; run npm install per lockfile");
    PgClientClass = Client as new (config: { connectionString: string }) => PgClient;

    await ensureSupabasePrimitives();
    if (await databaseIsEmpty()) {
      await emulateSupabaseDefaultGrants();
      // The base chain is only a prerequisite here. A base file that fails on
      // this empty database is reported and skipped, never hidden; the
      // prerequisite check below turns a real gap into an explicit failure.
      for (const failure of await applyMigrationFiles(baseMigrationFiles(), { tolerateFailures: true })) {
        process.stderr.write(
          `[prep-rls] DEGRADED bootstrap: base migration ${failure.file} failed on this empty database and was skipped ` +
            `(outside 071-074): ${failure.message}\n`
        );
      }
      await assertBasePrerequisites();
    }
    await applyMigrationFiles(PREP_MIGRATIONS);
    await seedFixtures();
  }, 180_000);

  afterAll(async () => {
    await cleanupFixtures();
  }, 60_000);

  // ---------------------------------------------------------------------
  // Activation columns (SCEN-ACT-01, SCEN-ACT-10)
  // ---------------------------------------------------------------------

  it("SCEN-ACT-01: a child created without Prep fields defaults to disabled, no tracks, 30 minutes", async () => {
    await asAdmin(async (sql) => {
      await sql("INSERT INTO public.children (id, parent_id, name, password_hash) VALUES ($1::uuid, $2::uuid, 'Temp', 'probe')", [CHILD_TEMP, PARENT_A]);
      const { rows } = await sql(
        "SELECT prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes FROM public.children WHERE id = $1::uuid",
        [CHILD_TEMP]
      );
      expect(rows[0]).toEqual({ prep_enabled: false, prep_tracks: [], prep_daily_minutes: 30, prep_weekend_minutes: null });
      await sql("DELETE FROM public.children WHERE id = $1::uuid", [CHILD_TEMP]);
    });
  });

  it("rejects Prep tracks and quotas outside their ranges and preserves the stored values", async () => {
    await withPrincipal("admin", async (sql, probe) => {
      const set = (expression: string) =>
        probe(`UPDATE public.children SET ${expression} WHERE id = $1::uuid`, [CHILD_A1]);

      for (const [expression, column] of [
        ["prep_tracks = '{sat}'", "prep_tracks"],
        ["prep_tracks = '{ssat, sat}'", "prep_tracks"],
        ["prep_daily_minutes = 45", "prep_daily_minutes"],
        ["prep_weekend_minutes = 30", "prep_weekend_minutes"],
        ["prep_weekend_minutes = 75", "prep_weekend_minutes"],
      ] as const) {
        const rejected = await set(expression);
        expect(rejected.error?.code, expression).toBe("23514");
        const { rows } = await sql(`SELECT ${column} FROM public.children WHERE id = $1::uuid`, [CHILD_A1]);
        expect(rows[0][column], expression).toEqual(column === "prep_daily_minutes" ? 30 : column === "prep_tracks" ? [] : null);
      }

      expect((await set("prep_tracks = '{ssat, toefl}', prep_daily_minutes = 35, prep_weekend_minutes = 40")).error).toBeNull();
      expect((await set("prep_weekend_minutes = 60")).error).toBeNull();
      expect((await set("prep_tracks = '{}', prep_daily_minutes = 30, prep_weekend_minutes = NULL")).error).toBeNull();
    });
  });

  it("SCEN-ACT-10: a child cannot write the Prep columns of their own row and the values stay unchanged", async () => {
    for (const expression of [
      "prep_enabled = true",
      "prep_tracks = '{ssat}'",
      "prep_daily_minutes = 35",
      "prep_weekend_minutes = 50",
    ]) {
      const rejected = await withPrincipal("childA1", (_sql, probe) =>
        probe(`UPDATE public.children SET ${expression} WHERE id = $1::uuid`, [CHILD_A1])
      );
      expect(rejected.error?.code, expression).toBe("42501");
      expect(rejected.error?.message, expression).toContain("PREP_CONFIG_FORBIDDEN");
    }
    await asAdmin(async (sql) => {
      const { rows } = await sql(
        "SELECT prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes FROM public.children WHERE id = $1::uuid",
        [CHILD_A1]
      );
      expect(rows[0]).toEqual({ prep_enabled: false, prep_tracks: [], prep_daily_minutes: 30, prep_weekend_minutes: null });
    });

    // Control: the trigger is bound to the four Prep columns only.
    const otherColumn = await withPrincipal("childA1", (sql) =>
      sql("UPDATE public.children SET reading_level_en = 'L5' WHERE id = $1::uuid", [CHILD_A1])
    );
    expect(otherColumn.rowCount).toBe(1);
  });

  it("the owning parent configures Prep for their child; an unrelated parent cannot", async () => {
    const owner = await withPrincipal("parentA", (sql) =>
      sql(
        "UPDATE public.children SET prep_enabled = true, prep_tracks = '{ssat}', prep_daily_minutes = 35, prep_weekend_minutes = 50 " +
          "WHERE id = $1::uuid",
        [CHILD_A1]
      )
    );
    expect(owner.rowCount).toBe(1);

    const outsider = await withPrincipal("parentB", (sql) =>
      sql("UPDATE public.children SET prep_enabled = false, prep_tracks = '{toefl}' WHERE id = $1::uuid", [CHILD_A1])
    );
    expect(outsider.rowCount).toBe(0);

    await asAdmin(async (sql) => {
      const { rows } = await sql(
        "SELECT prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes FROM public.children WHERE id = $1::uuid",
        [CHILD_A1]
      );
      expect(rows[0]).toEqual({ prep_enabled: true, prep_tracks: ["ssat"], prep_daily_minutes: 35, prep_weekend_minutes: 50 });
    });
  });

  // ---------------------------------------------------------------------
  // Vocabulary cards (SCEN-VOC-09, SCEN-VOC-10, SCEN-VOC-12)
  // ---------------------------------------------------------------------

  it("prep_save_vocab_card lets a child save and re-save their own card and keeps the schedule", async () => {
    const created = await saveCard("childA1", CHILD_A1, "  Resilient ", { definitionEn: "able to recover", vocabTier: "tier_2", synonyms: ["tough"] });
    expect(created.error).toBeNull();
    expect(created.rows[0].card).toMatchObject({ child_id: CHILD_A1, word: "resilient", definition_en: "able to recover", vocab_tier: "tier_2", synonyms: ["tough"] });
    const srs = created.rows[0].card.srs_state as Record<string, unknown>;
    expect(srs).toMatchObject({ schemaVersion: 1, revision: 0, reps: 0, lastReviewedAt: null });
    expect(Date.parse(String(srs.dueAt))).toBeLessThanOrEqual(Date.now() + 1000);

    // The schedule belongs to complete_prep_session; a re-save must not touch it.
    await asAdmin((sql) => sql("UPDATE public.prep_vocab_cards SET srs_state = srs_state || '{\"revision\": 5}'::jsonb WHERE child_id = $1::uuid", [CHILD_A1]));
    const resaved = await saveCard("childA1", CHILD_A1, "resilient", { definitionEn: "able to bounce back", contextSentence: "She was resilient." });
    expect(resaved.error).toBeNull();
    expect(resaved.rows[0].card).toMatchObject({ id: created.rows[0].card.id, definition_en: "able to bounce back", vocab_tier: "tier_2" });
    expect((resaved.rows[0].card.srs_state as Record<string, unknown>).revision).toBe(5);

    // JSON null clears nothing and defaults apply.
    const nulled = await saveCard("childA1", CHILD_A1, "diligent", { synonyms: null, antonyms: null });
    expect(nulled.error).toBeNull();
    expect(nulled.rows[0].card).toMatchObject({ word: "diligent", synonyms: [], antonyms: [], vocab_tier: "tier_2" });

    const cards = await withPrincipal("childA1", (sql) => sql("SELECT word, synonyms, antonyms FROM public.prep_vocab_cards WHERE child_id = $1::uuid ORDER BY word", [CHILD_A1]));
    // A re-save of "resilient" without array fields kept its synonyms.
    expect(cards.rows).toEqual([
      { word: "diligent", synonyms: [], antonyms: [] },
      { word: "resilient", synonyms: ["tough"], antonyms: [] },
    ]);
  });

  it("prep_save_vocab_card rejects other callers, other children and a caller-supplied schedule", async () => {
    for (const caller of ["childA2", "childB1", "parentA", "anon", "service"] as const) {
      const denied = await saveCard(caller, CHILD_A1, "hijack", {});
      expect(denied.error?.code, caller).toBe("42501");
    }
    expect((await saveCard("childB1", CHILD_A1, "hijack", {})).error?.message).toContain("PREP_FORBIDDEN");
    expect((await saveCard("childA1", CHILD_A1, "sneaky", { srsState: { revision: 99 } })).error?.message).toContain("PREP_INPUT_INVALID");
    expect((await saveCard("childA1", CHILD_A1, "   ", {})).error?.message).toContain("PREP_INPUT_INVALID");
    expect((await saveCard("childA1", CHILD_A1, "bad_tier", { vocabTier: "tier_9" })).error?.message).toContain("PREP_INPUT_INVALID");
    expect((await saveCard("childA1", CHILD_A1, "bad_list", { synonyms: "brave" })).error?.message).toContain("PREP_INPUT_INVALID");
    expect((await saveCard("childA1", CHILD_A1, "bad_article", { sourceArticleId: "00000000-0000-4000-8000-00000000dead" })).error?.message).toContain("PREP_INPUT_INVALID");

    const words = await asAdmin(async (sql) => (await sql("SELECT word FROM public.prep_vocab_cards WHERE child_id = ANY($1::uuid[])", [[CHILD_A1, CHILD_B1]])).rows);
    expect(words.map((row) => row.word).sort()).toEqual(["diligent", "resilient"]);
  });

  it("SCEN-VOC-09: a child never reads another child's vocabulary cards", async () => {
    expect((await saveCard("childB1", CHILD_B1, "tenacious", {})).error).toBeNull();

    for (const [reader, ownChild] of [["childA1", CHILD_A1], ["childB1", CHILD_B1]] as const) {
      const all = await withPrincipal(reader, (sql) => sql("SELECT child_id, word FROM public.prep_vocab_cards"));
      // Control: the reader does see rows, and every one is their own.
      expect(all.rows.length, reader).toBeGreaterThan(0);
      expect(new Set(all.rows.map((row) => row.child_id))).toEqual(new Set([ownChild]));
    }
    const targeted = await withPrincipal("childA1", (sql) =>
      sql("SELECT word FROM public.prep_vocab_cards WHERE child_id = $1::uuid", [CHILD_B1])
    );
    expect(targeted.rows).toEqual([]);
  });

  it("SCEN-VOC-10: a parent reads their household's cards and no other household's", async () => {
    const owner = await withPrincipal("parentA", (sql) => sql("SELECT child_id, word FROM public.prep_vocab_cards"));
    // Household 1 has two cards, both for childA1; nothing from household 2.
    expect(owner.rows.map((row) => `${row.child_id}:${row.word}`).sort()).toEqual([`${CHILD_A1}:diligent`, `${CHILD_A1}:resilient`]);

    const outsider = await withPrincipal("parentB", (sql) => sql("SELECT word FROM public.prep_vocab_cards WHERE child_id = $1::uuid", [CHILD_A1]));
    expect(outsider.rows).toEqual([]);
    const outsiderAll = await withPrincipal("parentB", (sql) => sql("SELECT child_id, word FROM public.prep_vocab_cards"));
    expect(outsiderAll.rows).toEqual([{ child_id: CHILD_B1, word: "tenacious" }]);
  });

  it("SCEN-VOC-12: no parent or child can change srs_state directly; only session completion does", async () => {
    const forged = JSON.stringify({ schemaVersion: 1, revision: 99, intervalDays: 999, ease: 1, reps: 1, lapses: 0, dueAt: "2999-01-01T00:00:00Z", lastReviewedAt: null });
    for (const writer of ["parentA", "parentB", "childA1"] as const) {
      const denied = await withPrincipal(writer, (_sql, probe) =>
        probe("UPDATE public.prep_vocab_cards SET srs_state = $1::jsonb WHERE child_id = $2::uuid", [forged, CHILD_A1])
      );
      expect(denied.error?.code, writer).toBe("42501");
    }
    for (const statement of [
      "INSERT INTO public.prep_vocab_cards (child_id, word) VALUES ($1::uuid, 'inserted')",
      "DELETE FROM public.prep_vocab_cards WHERE child_id = $1::uuid",
    ]) {
      const denied = await withPrincipal("childA1", (_sql, probe) => probe(statement, [CHILD_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }
    const anon = await withPrincipal("anon", (_sql, probe) => probe("SELECT word FROM public.prep_vocab_cards"));
    expect(anon.error?.code).toBe("42501");

    const stored = await asAdmin(async (sql) => sql("SELECT srs_state FROM public.prep_vocab_cards WHERE child_id = $1::uuid", [CHILD_A1]));
    expect((stored.rows[0].srs_state as Record<string, unknown>).revision).toBe(5);
  });

  // ---------------------------------------------------------------------
  // Mistake Vault (SCEN-VAULT-16, SCEN-VAULT-17)
  // ---------------------------------------------------------------------

  it("SCEN-VAULT-16: a child never reads another child's Mistake Vault entries", async () => {
    for (const reader of ["childA1", "childB1"]) {
      const all = await withPrincipal(reader, (sql) => sql("SELECT child_id FROM public.prep_mistakes"));
      // Control: each reader sees exactly their own seeded entry.
      expect(all.rows).toEqual([{ child_id: reader === "childA1" ? CHILD_A1 : CHILD_B1 }]);
    }
    const targeted = await withPrincipal("childB1", (sql) => sql("SELECT id FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1]));
    expect(targeted.rows).toEqual([]);
  });

  it("SCEN-VAULT-17: a household parent reclassifies the root cause and the child sees the change", async () => {
    const reclassified = await withPrincipal("parentA", (_sql, probe) =>
      probe("SELECT public.prep_reclassify_mistake($1::uuid, $2::text, $3::text) AS mistake", [MISTAKE_A1, "unknown_vocab", null])
    );
    expect(reclassified.error).toBeNull();
    expect(reclassified.rows[0].mistake).toMatchObject({ id: MISTAKE_A1, root_cause: "unknown_vocab", status: "active", review_streak: 0 });

    const seenByChild = await withPrincipal("childA1", (sql) => sql("SELECT root_cause, status FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1]));
    expect(seenByChild.rows).toEqual([{ root_cause: "unknown_vocab", status: "active" }]);

    const byChild = await withPrincipal("childA1", (_sql, probe) =>
      probe("SELECT public.prep_reclassify_mistake($1::uuid, $2::text, $3::text) AS mistake", [MISTAKE_A1, null, "mastered"])
    );
    expect(byChild.rows[0].mistake).toMatchObject({ root_cause: "unknown_vocab", status: "mastered" });
  });

  it("SCEN-VAULT-19: a parent cannot mark a child's mistake mastered and review state is unchanged", async () => {
    const before = await asAdmin((sql) =>
      sql("SELECT status, next_review_at, review_streak FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1])
    );
    const parentStatus = await withPrincipal("parentA", (_sql, probe) =>
      probe("SELECT public.prep_reclassify_mistake($1::uuid, $2::text, $3::text) AS mistake", [MISTAKE_A1, null, "active"])
    );
    expect(parentStatus.error?.code).toBe("42501");
    expect(parentStatus.error?.message).toContain("PREP_FORBIDDEN");

    const after = await asAdmin((sql) =>
      sql("SELECT status, next_review_at, review_streak FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1])
    );
    expect(after.rows).toEqual(before.rows);
  });

  it("a parent outside the household cannot manage the entry, and invalid values are rejected", async () => {
    const outsider = await withPrincipal("parentB", (_sql, probe) =>
      probe("SELECT public.prep_reclassify_mistake($1::uuid, $2::text, $3::text) AS mistake", [MISTAKE_A1, "careless", "mastered"])
    );
    expect(outsider.error?.code).toBe("42501");
    expect(outsider.error?.message).toContain("PREP_FORBIDDEN");

    for (const [rootCause, status] of [["not_a_cause", "active"], ["careless", "retired"]] as const) {
      const invalid = await withPrincipal("parentA", (_sql, probe) =>
        probe("SELECT public.prep_reclassify_mistake($1::uuid, $2::text, $3::text) AS mistake", [MISTAKE_A1, rootCause, status])
      );
      expect(invalid.error?.message).toContain("PREP_INPUT_INVALID");
    }
    const stored = await asAdmin(async (sql) => sql("SELECT root_cause, status FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1]));
    expect(stored.rows).toEqual([{ root_cause: "unknown_vocab", status: "mastered" }]);
  });

  it("a parent cannot change review scheduling fields directly in the table", async () => {
    const direct = await withPrincipal("parentA", (_sql, probe) =>
      probe("UPDATE public.prep_mistakes SET review_streak = 9, next_review_at = now() + interval '30 days' WHERE id = $1::uuid", [MISTAKE_A1])
    );
    expect(direct.error?.code).toBe("42501");
    for (const statement of ["DELETE FROM public.prep_mistakes WHERE id = $1::uuid", "INSERT INTO public.prep_mistakes (child_id, domain, custom_snapshot) VALUES ($1::uuid, 'reading', '{}')"]) {
      const denied = await withPrincipal("parentA", (_sql, probe) => probe(statement, [CHILD_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }
    const stored = await asAdmin(async (sql) => sql("SELECT review_streak FROM public.prep_mistakes WHERE id = $1::uuid", [MISTAKE_A1]));
    expect(stored.rows).toEqual([{ review_streak: 0 }]);
  });

  it("prep_import_mistakes imports valid rows for a household child and reports each invalid row", async () => {
    const items = [
      { domain: "verbal_analogy", customSnapshot: { stem: "hand : glove" }, rootCause: "bridge_misread" },
      { domain: "math", customSnapshot: { stem: "missing domain" } },
      { domain: "reading", customSnapshot: "not an object" },
      "junk",
      { domain: "reading", customSnapshot: { stem: "ok" }, rootCause: "not_a_cause" },
      { domain: "verbal_synonym" },
    ];
    const imported = await withPrincipal("parentA", (_sql, probe) =>
      probe("SELECT public.prep_import_mistakes($1::uuid, $2::jsonb, $3::text) AS result", [CHILD_A1, JSON.stringify(items), "csv_import"])
    );
    expect(imported.rows[0].result).toMatchObject({ inserted: 1 });
    const errors = (imported.rows[0].result as { errors: Array<{ index: number; reason: string }> }).errors;
    expect(errors.map((entry) => entry.index)).toEqual([1, 2, 3, 4, 5]);
    for (const entry of errors) expect(entry.reason).toEqual(expect.any(String));

    const seenByChild = await withPrincipal("childA1", (sql) =>
      sql("SELECT domain, root_cause, source, status, review_streak FROM public.prep_mistakes WHERE item_ref_id IS NULL")
    );
    expect(seenByChild.rows).toEqual([{ domain: "verbal_analogy", root_cause: "bridge_misread", source: "csv_import", status: "active", review_streak: 0 }]);
  });

  it("prep_import_mistakes is closed to children, to parents outside the household, and to unknown sources", async () => {
    const oneItem = JSON.stringify([{ domain: "reading", customSnapshot: { stem: "x" } }]);
    for (const caller of ["childA1", "parentB", "anon", "service"]) {
      const denied = await withPrincipal(caller, (_sql, probe) =>
        probe("SELECT public.prep_import_mistakes($1::uuid, $2::jsonb, $3::text) AS result", [CHILD_A1, oneItem, "photo_ocr"])
      );
      expect(denied.error?.code, caller).toBe("42501");
    }
    const badSource = await withPrincipal("parentA", (_sql, probe) =>
      probe("SELECT public.prep_import_mistakes($1::uuid, $2::jsonb, $3::text) AS result", [CHILD_A1, oneItem, "auto_drill"])
    );
    expect(badSource.error?.message).toContain("PREP_INPUT_INVALID");

    const count = await asAdmin(async (sql) => sql("SELECT count(*)::int AS count FROM public.prep_mistakes WHERE source = 'photo_ocr'"));
    expect(count.rows).toEqual([{ count: 0 }]);
  });

  // ---------------------------------------------------------------------
  // Sessions and attempts (SCEN-SESS-15, SCEN-SESS-16)
  // ---------------------------------------------------------------------

  it("prep_start_session starts a session for its own child only, with a validated mode and track", async () => {
    const started = await startSession("childA1", CHILD_A1);
    expect(started.error).toBeNull();
    expect(started.rows[0].session).toMatchObject({ child_id: CHILD_A1, session_mode: "daily_mix", prep_track: "ssat", completed_at: null, items_completed: 0, checkin_status: null });
    expect(started.rows[0].session.started_at).toBeTruthy();

    for (const caller of ["childA2", "parentA", "anon"] as const) {
      const denied = await startSession(caller, CHILD_A1);
      expect(denied.error?.code, caller).toBe("42501");
    }
    for (const [mode, track] of [["timed", "ssat"], ["daily_mix", "sat"]] as const) {
      const invalid = await startSession("childA1", CHILD_A1, mode, track);
      expect(invalid.error?.message).toContain("PREP_INPUT_INVALID");
    }
    const sessions = await withPrincipal("childA1", (sql) => sql("SELECT count(*)::int AS count FROM public.prep_sessions"));
    expect(sessions.rows).toEqual([{ count: 1 }]);
  });

  it("SCEN-SESS-15: a child never reads another child's sessions or attempts", async () => {
    const other = await withPrincipal("childB1", (sql) =>
      sql("SELECT (SELECT count(*)::int FROM public.prep_sessions) AS sessions, (SELECT count(*)::int FROM public.prep_item_attempts) AS attempts")
    );
    expect(other.rows).toEqual([{ sessions: 0, attempts: 0 }]);
    const targeted = await withPrincipal("childB1", (sql) =>
      sql("SELECT id FROM public.prep_sessions WHERE child_id = $1::uuid", [CHILD_A1])
    );
    expect(targeted.rows).toEqual([]);
    // Control: the session exists and is visible to its owner.
    const owner = await withPrincipal("childA1", (sql) => sql("SELECT child_id FROM public.prep_sessions"));
    expect(owner.rows).toEqual([{ child_id: CHILD_A1 }]);
    for (const statement of [
      "UPDATE public.prep_sessions SET completed_at = now() WHERE child_id = $1::uuid",
      "DELETE FROM public.prep_sessions WHERE child_id = $1::uuid",
    ]) {
      const denied = await withPrincipal("childA1", (_sql, probe) => probe(statement, [CHILD_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }
  });

  it("SCEN-SESS-16: a parent reads their household's sessions and no other household's", async () => {
    const owner = await withPrincipal("parentA", (sql) => sql("SELECT child_id FROM public.prep_sessions"));
    expect(owner.rows).toEqual([{ child_id: CHILD_A1 }]);

    const outsider = await withPrincipal("parentB", (sql) => sql("SELECT id FROM public.prep_sessions WHERE child_id = $1::uuid", [CHILD_A1]));
    expect(outsider.rows).toEqual([]);
  });

  // ---------------------------------------------------------------------
  // Completion (SCEN-SESS-18 and the server-authoritative grading path)
  // ---------------------------------------------------------------------

  it("SCEN-SESS-18: a child, a parent and an anonymous caller cannot invoke complete_prep_session", async () => {
    const pending = await startSession("childA1", CHILD_A1);
    const sessionId = pending.rows[0].session.id as string;

    for (const caller of ["childA1", "parentA", "anon"] as const) {
      const denied = await withPrincipal(caller, (_sql, probe) =>
        probe("SELECT public.complete_prep_session($1::uuid, $2::uuid, 600, '[]'::jsonb, '[]'::jsonb) AS result", [sessionId, CHILD_A1])
      );
      expect(denied.error?.code, caller).toBe("42501");
      expect(denied.error?.message, caller).toContain("permission denied for function");
    }
    const after = await asAdmin(async (sql) => sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]));
    expect(after.rows[0].completed_at).toBeNull();
    expect((await startSession("childA1", CHILD_A1)).error).toBeNull();
  });

  it("complete_prep_session grades from the stored keys, captures mistakes and applies SRS once", async () => {
    const card = await saveCard("childA1", CHILD_A1, "persist", { definitionEn: "to keep going" });
    const cardId = card.rows[0].card.id as string;
    await asAdmin((sql) =>
      sql("UPDATE public.prep_vocab_cards SET srs_state = srs_state || '{\"revision\": 3}'::jsonb WHERE id = $1::uuid", [cardId])
    );
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;

    const answers = [
      // A forged isCorrect field is never read.
      answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave", "answered", { isCorrect: false }),
      answer(ITEM_GLOBAL_ANALOGY, "verbal_analogy", "bogus", "answered", { isCorrect: true }),
      answer(QUESTION_1, "reading", null, "skipped"),
      answer(QUESTION_2, "reading", "A", "flagged_guess"),
      answer(ITEM_HOME_A, "verbal_analogy", "wrong", "flagged_guess"),
    ];
    const nextState = { schemaVersion: 1, revision: 999, intervalDays: 3, ease: 2.6, reps: 1, lapses: 0, dueAt: "2999-01-01T00:00:00Z", lastReviewedAt: "2026-01-01T00:00:00Z" };
    const completed = await complete(sessionId, CHILD_A1, answers, [{ cardId, expectedRevision: 3, nextState }]);

    expect(completed.error).toBeNull();
    expect(completed.rows[0].result).toEqual({
      status: "completed",
      sessionId,
      rawScore: 2,
      netScore: 1.5,
      correct: 2,
      incorrect: 2,
      skipped: 1,
      attempts: 5,
      vocabApplied: 1,
      // Per-attempt review array (PREP5-1): the submitted order, explanations
      // snapshotted at grading, and none of the forged isCorrect fields.
      items: [
        { itemRefId: ITEM_GLOBAL_SYNONYM, domain: "verbal_synonym", isCorrect: true, actionState: "answered", explanation: null },
        { itemRefId: ITEM_GLOBAL_ANALOGY, domain: "verbal_analogy", isCorrect: false, actionState: "answered", explanation: null },
        { itemRefId: QUESTION_1, domain: "reading", isCorrect: false, actionState: "skipped", explanation: null },
        { itemRefId: QUESTION_2, domain: "reading", isCorrect: true, actionState: "flagged_guess", explanation: null },
        { itemRefId: ITEM_HOME_A, domain: "verbal_analogy", isCorrect: false, actionState: "flagged_guess", explanation: null },
      ],
    });

    const stored = await asAdmin(async (sql) => {
      const session = await sql(
        "SELECT completed_at IS NOT NULL AS completed, duration_seconds, items_completed FROM public.prep_sessions WHERE id = $1::uuid",
        [sessionId]
      );
      const attempts = await sql(
        "SELECT item_ref_id, selected_answer, is_correct, action_state, time_spent_ms FROM public.prep_item_attempts WHERE session_id = $1::uuid ORDER BY item_ref_id",
        [sessionId]
      );
      const mistakes = await sql(
        "SELECT item_ref_id, status, root_cause, review_streak, source FROM public.prep_mistakes " +
          "WHERE child_id = $1::uuid AND item_ref_id = ANY($2::uuid[]) ORDER BY item_ref_id",
        [CHILD_A1, [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, QUESTION_1, QUESTION_2, ITEM_HOME_A]]
      );
      const vocab = await sql("SELECT srs_state FROM public.prep_vocab_cards WHERE id = $1::uuid", [cardId]);
      return { session: session.rows[0], attempts: attempts.rows, mistakes: mistakes.rows, srs: vocab.rows[0].srs_state };
    });
    expect(stored.session).toEqual({ completed: true, duration_seconds: 600, items_completed: 4 });
    // Ordered by item_ref_id.
    expect(stored.attempts).toEqual([
      { item_ref_id: QUESTION_1, selected_answer: null, is_correct: false, action_state: "skipped", time_spent_ms: 12000 },
      { item_ref_id: QUESTION_2, selected_answer: "A", is_correct: true, action_state: "flagged_guess", time_spent_ms: 12000 },
      { item_ref_id: ITEM_GLOBAL_SYNONYM, selected_answer: "brave", is_correct: true, action_state: "answered", time_spent_ms: 12000 },
      { item_ref_id: ITEM_GLOBAL_ANALOGY, selected_answer: "bogus", is_correct: false, action_state: "answered", time_spent_ms: 12000 },
      { item_ref_id: ITEM_HOME_A, selected_answer: "wrong", is_correct: false, action_state: "flagged_guess", time_spent_ms: 12000 },
    ]);
    // A correct answer leaves no entry; a wrong answer, a skip and a correct guess each do.
    expect(stored.mistakes.map((row) => row.item_ref_id).sort()).toEqual([QUESTION_1, QUESTION_2, ITEM_GLOBAL_ANALOGY, ITEM_HOME_A].sort());
    for (const mistake of stored.mistakes) expect(mistake).toMatchObject({ status: "active", root_cause: "unclassified", review_streak: 0, source: "auto_drill" });
    // The routine owns the revision: expectedRevision + 1, not the 999 nextState claimed.
    expect(stored.srs).toEqual({ ...nextState, revision: 4 });
  });

  it("SCEN-SESS-20: a malformed SRS state is rejected and rolls back the completion", async () => {
    const saved = await saveCard("childA1", CHILD_A1, "shape", { definitionEn: "form" });
    const cardId = saved.rows[0].card.id as string;
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const answers = [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave")];

    const empty = await complete(sessionId, CHILD_A1, answers, [{ cardId, expectedRevision: 0, nextState: {} }]);
    expect(empty.error?.code).toBe("22023");
    expect(empty.error?.message).toContain("nextState");

    const missingDueAt = await complete(sessionId, CHILD_A1, answers, [
      { cardId, expectedRevision: 0, nextState: { schemaVersion: 1, revision: 0, intervalDays: 1, ease: 2.5, reps: 0, lapses: 0, lastReviewedAt: null } },
    ]);
    expect(missingDueAt.error?.code).toBe("22023");
    expect(missingDueAt.error?.message).toContain("dueAt");

    const stored = await asAdmin(async (sql) => {
      const session = await sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]);
      const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts WHERE session_id = $1::uuid", [sessionId]);
      const srs = await sql("SELECT srs_state FROM public.prep_vocab_cards WHERE id = $1::uuid", [cardId]);
      return { session: session.rows[0], attempts: attempts.rows[0], srs: srs.rows[0].srs_state };
    });
    expect(stored.session.completed_at).toBeNull();
    expect(stored.attempts).toEqual({ count: 0 });
    expect(stored.srs).toMatchObject({ revision: 0, dueAt: expect.any(String) });
  });

  it("SCEN-SESS-21: completion rejects unpublished, archived, or mismatched items without writing an attempt", async () => {
    const cases = [
      [ITEM_GLOBAL_DRAFT, "verbal_synonym", "cautious"],
      [ITEM_GLOBAL_ARCHIVED, "verbal_synonym", "timid"],
      [ITEM_GLOBAL_SYNONYM, "verbal_analogy", "brave"],
      [DRAFT_QUESTION, "reading", "A"],
    ] as const;
    for (const [item, domain, selected] of cases) {
      const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
      const rejected = await complete(sessionId, CHILD_A1, [answer(item, domain, selected)]);
      expect(rejected.error?.message, `${domain}:${item}`).toContain("PREP_ITEM_NOT_FOUND");
      const stored = await asAdmin(async (sql) => {
        const session = await sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]);
        const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts WHERE session_id = $1::uuid", [sessionId]);
        return { completed_at: session.rows[0].completed_at, attempts: attempts.rows[0].count };
      });
      expect(stored, `${domain}:${item}`).toEqual({ completed_at: null, attempts: 0 });
    }
  });

  it("a replayed completion is idempotent: same summary, no second attempt, mistake or SRS change", async () => {
    const cardId = await cardIdFor(CHILD_A1, "persist");
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const answers = [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave"), answer(QUESTION_3, "reading", "C"), answer(QUESTION_1, "reading", null, "skipped")];
    const vocabUpdates = [{ cardId, expectedRevision: 4, nextState: { schemaVersion: 1, revision: 5, intervalDays: 6, ease: 2.6, reps: 2, lapses: 0, dueAt: "2999-02-01T00:00:00Z", lastReviewedAt: "2026-01-02T00:00:00Z" } }];

    const first = await complete(sessionId, CHILD_A1, answers, vocabUpdates);
    expect(first.rows[0].result).toMatchObject({ status: "completed", correct: 2, incorrect: 0, skipped: 1, attempts: 3, rawScore: 2, netScore: 2, vocabApplied: 1 });

    // The same request again carries the revision the handler read before the first call.
    const replay = await complete(sessionId, CHILD_A1, answers, vocabUpdates);
    expect(replay.error).toBeNull();
    expect(replay.rows[0].result).toEqual({ ...(first.rows[0].result as object), status: "already_completed", vocabApplied: 0 });

    const stored = await asAdmin(async (sql) => {
      const counts = await sql(
        "SELECT (SELECT count(*)::int FROM public.prep_item_attempts WHERE session_id = $1::uuid) AS attempts, " +
          "(SELECT count(*)::int FROM public.prep_mistakes WHERE child_id = $2::uuid) AS mistakes",
        [sessionId, CHILD_A1]
      );
      const srs = await sql("SELECT srs_state FROM public.prep_vocab_cards WHERE id = $1::uuid", [cardId]);
      return { counts: counts.rows[0], srs: srs.rows[0].srs_state };
    });
    expect(stored.counts).toEqual({ attempts: 3, mistakes: 6 });
    expect(stored.srs).toMatchObject({ revision: 5, intervalDays: 6, reps: 2 });
  });

  it("a stale SRS revision raises PREP_SRS_CONFLICT and rolls back the whole completion", async () => {
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const cardId = await cardIdFor(CHILD_A1, "persist");
    const answers = [answer(ITEM_GLOBAL_ANALOGY, "verbal_analogy", "still wrong")];

    const conflict = await complete(sessionId, CHILD_A1, answers, [
      { cardId, expectedRevision: 4, nextState: { schemaVersion: 1, revision: 5, intervalDays: 1, ease: 2.5, reps: 1, lapses: 1, dueAt: "2026-01-05T00:00:00Z", lastReviewedAt: null } },
    ]);
    expect(conflict.error?.code).toBe("40001");
    expect(conflict.error?.message).toBe(`PREP_SRS_CONFLICT:${cardId}`);

    const rolledBack = await asAdmin(async (sql) => {
      const session = await sql("SELECT completed_at, items_completed FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]);
      const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts WHERE session_id = $1::uuid", [sessionId]);
      const srs = await sql("SELECT srs_state FROM public.prep_vocab_cards WHERE id = $1::uuid", [cardId]);
      return { session: session.rows[0], attempts: attempts.rows[0], srs: srs.rows[0].srs_state };
    });
    expect(rolledBack.session).toEqual({ completed_at: null, items_completed: 0 });
    expect(rolledBack.attempts).toEqual({ count: 0 });
    expect((rolledBack.srs as Record<string, unknown>).revision).toBe(5);
  });

  it("complete_prep_session rejects unknown or foreign items, a wrong child and malformed input", async () => {
    const freshSession = async () => (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const nextState = { schemaVersion: 1, revision: 1, intervalDays: 1, ease: 2.5, reps: 1, lapses: 0, dueAt: "2999-01-01T00:00:00Z", lastReviewedAt: null };
    const cardA1 = await cardIdFor(CHILD_A1, "persist");
    const cardB1 = await cardIdFor(CHILD_B1, "tenacious");

    const cases: Array<[string, unknown, unknown, string]> = [
      ["unknown item", [answer("00000000-0000-4000-8000-00000000dead", "verbal_synonym", "x")], [], "PREP_ITEM_NOT_FOUND"],
      ["another household's private item", [answer(ITEM_HOME_B, "verbal_analogy", "paw : claw")], [], "PREP_ITEM_NOT_FOUND"],
      ["unknown domain", [answer(ITEM_GLOBAL_SYNONYM, "math", "x")], [], "PREP_INPUT_INVALID"],
      ["unknown action state", [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "x", "guessed")], [], "PREP_INPUT_INVALID"],
      ["itemRefId is not a UUID", [{ itemRefId: "brave", domain: "verbal_synonym", selectedAnswer: "x", actionState: "answered", timeSpentMs: 1 }], [], "PREP_INPUT_INVALID"],
      ["timeSpentMs is not an integer", [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave", "answered", { timeSpentMs: "soon" })], [], "PREP_INPUT_INVALID"],
      ["answers is not an array", { itemRefId: ITEM_GLOBAL_SYNONYM }, [], "PREP_INPUT_INVALID"],
      ["card of another child", [], [{ cardId: cardB1, expectedRevision: 0, nextState }], "PREP_CARD_NOT_FOUND"],
      ["card is missing", [], [{ cardId: "00000000-0000-4000-8000-00000000dead", expectedRevision: 0, nextState }], "PREP_CARD_NOT_FOUND"],
      ["nextState is not an object", [], [{ cardId: cardA1, expectedRevision: 5, nextState: 7 }], "PREP_INPUT_INVALID"],
      ["nextState is missing", [], [{ cardId: cardA1, expectedRevision: 5 }], "PREP_INPUT_INVALID"],
      ["expectedRevision is missing", [], [{ cardId: cardA1, nextState }], "PREP_INPUT_INVALID"],
      ["cardId is missing", [], [{ expectedRevision: 5, nextState }], "PREP_INPUT_INVALID"],
    ];
    for (const [label, answers, vocabUpdates, expected] of cases) {
      const sessionId = await freshSession();
      const rejected = await complete(sessionId, CHILD_A1, answers, vocabUpdates);
      expect(rejected.error?.message, label).toContain(expected);
      const session = await asAdmin(async (sql) => sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]));
      expect(session.rows[0].completed_at, label).toBeNull();
    }

    const ownSession = await freshSession();
    expect((await complete(ownSession, CHILD_A2, [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave")])).error?.message).toContain("PREP_SESSION_FORBIDDEN");
    expect((await complete("00000000-0000-4000-8000-00000000dead", CHILD_A1)).error?.message).toContain("PREP_SESSION_NOT_FOUND");
    expect((await complete(ownSession, CHILD_A1, [], [], -1)).error?.message).toContain("PREP_INPUT_INVALID");

    // A repeated item in one payload stores one attempt.
    const duplicated = await complete(await freshSession(), CHILD_A1, [
      answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave"),
      answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "timid"),
    ]);
    expect(duplicated.rows[0].result).toMatchObject({ status: "completed", attempts: 1, correct: 1, incorrect: 0 });
  });

  it("a wrong answer re-opens an existing Mistake Vault entry and keeps its root cause", async () => {
    // The global synonym item was only ever answered correctly, so it has no entry yet.
        await asAdmin((sql) =>
      sql(
        "INSERT INTO public.prep_mistakes (id, child_id, domain, item_ref_id, root_cause, status, review_streak) " +
          "VALUES ($1::uuid, $2::uuid, 'verbal_synonym', $3::uuid, 'careless', 'mastered', 3)",
        [MASTERED_ID, CHILD_A1, ITEM_GLOBAL_SYNONYM]
      )
    );
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    expect((await complete(sessionId, CHILD_A1, [answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "timid")])).error).toBeNull();

    const reopened = await asAdmin(async (sql) =>
      sql("SELECT status, root_cause, review_streak FROM public.prep_mistakes WHERE id = $1::uuid", [MASTERED_ID])
    );
    expect(reopened.rows).toEqual([{ status: "active", root_cause: "careless", review_streak: 0 }]);
  });

  // ---------------------------------------------------------------------
  // Verbal curriculum visibility
  // ---------------------------------------------------------------------

  it("children read published global items plus their own household's published private items", async () => {
    for (const [reader, expected] of [
      ["childA1", [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, ITEM_HOME_A]],
      ["childA2", [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, ITEM_HOME_A]],
      ["childB1", [ITEM_GLOBAL_SYNONYM, ITEM_GLOBAL_ANALOGY, ITEM_HOME_B]],
    ] as const) {
      const visible = await withPrincipal(reader, (sql) => sql("SELECT id FROM public.prep_verbal_items"));
      expect([...visible.rows.map((row) => row.id)].sort(), reader).toEqual([...expected].sort());
    }
    const anon = await withPrincipal("anon", (_sql, probe) => probe("SELECT id FROM public.prep_verbal_items"));
    expect(anon.error?.code).toBe("42501");
    // A child is an auth user too: owning a private item needs a parent account.
    const ownItem = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_verbal_items (source_type, item_type, difficulty_level, stem, options, correct_answer, status, parent_id) " +
          "VALUES ('parent_imported', 'synonym', 'ssat_middle', 'mine', '[]'::jsonb, 'a', 'published', $1::uuid)",
        [CHILD_A1]
      )
    );
    expect(ownItem.error?.code).toBe("42501");
    const sharedItem = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_verbal_items (source_type, item_type, difficulty_level, stem, options, correct_answer) " +
          "VALUES ('parent_imported', 'synonym', 'ssat_middle', 'shared', '[]'::jsonb, 'a')"
      )
    );
    expect(sharedItem.error?.code).toBe("42501");

    // UPDATE and DELETE have no matching policy for a child, so RLS filters every row.
    for (const statement of ["UPDATE public.prep_verbal_items SET stem = 'changed'", "DELETE FROM public.prep_verbal_items"]) {
      const filtered = await withPrincipal("childA1", (_sql, probe) => probe(statement));
      expect(filtered.error, statement).toBeNull();
      expect(filtered.rowCount, statement).toBe(0);
    }
    const stems = await asAdmin(async (sql) => (await sql("SELECT stem FROM public.prep_verbal_items ORDER BY stem")).rows);
    expect(stems).toEqual([{ stem: "Probe stem" }, { stem: "Probe stem" }, { stem: "Probe stem" }, { stem: "Probe stem" }, { stem: "Probe stem" }, { stem: "Probe stem" }]);
  });

  it("answer keys and explanations stay unreadable to every authenticated caller", async () => {
    // Column-level SELECT: correct_answer and explanation are granted to no
    // client role, so not even a published row's key can be read directly.
    for (const reader of ["childA1", "parentA"] as const) {
      for (const columns of ["correct_answer", "explanation", "id, correct_answer", "*"]) {
        const denied = await withPrincipal(reader, (_sql, probe) =>
          probe(`SELECT ${columns} FROM public.prep_verbal_items`)
        );
        expect(denied.error?.code, `${reader} SELECT ${columns}`).toBe("42501");
      }
    }

    // Control: the safe projection succeeds and the keys really are stored,
    // so the denials above come from the grants, not from missing data.
    const safe = await withPrincipal("childA1", (sql) =>
      sql("SELECT id, stem, options, status, parent_id, created_at FROM public.prep_verbal_items")
    );
    expect(safe.rows.length).toBeGreaterThan(0);
    const keys = await withPrincipal("service", (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_verbal_items WHERE correct_answer IS NOT NULL")
    );
    expect(keys.rows[0].count).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------
  // Quantitative curriculum (SCEN-QS-05, QS-07, QS-11, QS-13)
  // ---------------------------------------------------------------------

  const PUBLISHED_QUANTITATIVE = [QUANT_ARITHMETIC, QUANT_GEOMETRY, QUANT_ALGEBRA];

  it("SCEN-QS-05: quantitative answer keys and explanations stay unreadable to every client", async () => {
    for (const reader of ["childA1", "parentA"] as const) {
      for (const columns of ["correct_answer", "explanation", "trap_types", "id, correct_answer", "*"]) {
        const denied = await withPrincipal(reader, (_sql, probe) =>
          probe(`SELECT ${columns} FROM public.prep_quantitative_items`)
        );
        expect(denied.error?.code, `${reader} SELECT ${columns}`).toBe("42501");
      }
    }
    // Control: the safe projection works, and only published rows are visible.
    for (const reader of ["childA1", "parentA"] as const) {
      const visible = await withPrincipal(reader, (sql) =>
        sql("SELECT id FROM public.prep_quantitative_items ORDER BY id")
      );
      expect(sorted(visible.rows), reader).toEqual([...PUBLISHED_QUANTITATIVE].sort());
    }
    const safe = await withPrincipal("childA1", (sql) =>
      sql(
        "SELECT id, template_id, domain, difficulty, stem, options, status, created_at " +
          "FROM public.prep_quantitative_items"
      )
    );
    expect(safe.rows).toHaveLength(PUBLISHED_QUANTITATIVE.length);
    // The keys really are stored, so the denials above come from the grants.
    const keys = await withPrincipal("service", (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_quantitative_items WHERE correct_answer IS NOT NULL")
    );
    expect(keys.rows[0].count).toBe(QUANT_ITEMS.length);
    const anon = await withPrincipal("anon", (_sql, probe) => probe("SELECT id FROM public.prep_quantitative_items"));
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-QS-07: no client role can write quantitative items", async () => {
    for (const principal of ["childA1", "parentA", "anon"] as const) {
      const insert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_quantitative_items " +
            "(template_id, seed, domain, difficulty, stem, options, correct_answer, explanation) " +
            "VALUES ('arith-percent-increase', 999, 'arithmetic', 'ssat_middle', 'forged', '[]'::jsonb, '1', 'forged')"
        )
      );
      expect(insert.error?.code, `${principal} INSERT`).toBe("42501");
      const update = await withPrincipal(principal, (_sql, probe) =>
        probe("UPDATE public.prep_quantitative_items SET stem = 'changed'")
      );
      expect(update.error?.code, `${principal} UPDATE`).toBe("42501");
      const remove = await withPrincipal(principal, (_sql, probe) =>
        probe("DELETE FROM public.prep_quantitative_items")
      );
      expect(remove.error?.code, `${principal} DELETE`).toBe("42501");
    }
    const stored = await asAdmin(async (sql) => sql("SELECT count(*)::int AS count FROM public.prep_quantitative_items"));
    expect(stored.rows[0].count).toBe(QUANT_ITEMS.length);
  });

  it("SCEN-QS-11: quantitative completion grades correct, flagged and skipped answers and captures mistakes", async () => {
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const answers = [
      answer(QUANT_ARITHMETIC, "quantitative", "90"),
      answer(QUANT_GEOMETRY, "quantitative", "99", "flagged_guess"),
      answer(QUANT_ALGEBRA, "quantitative", null, "skipped"),
    ];
    const completed = await complete(sessionId, CHILD_A1, answers);
    expect(completed.error).toBeNull();
    expect(completed.rows[0].result).toMatchObject({
      status: "completed",
      sessionId,
      rawScore: 1,
      netScore: 0.75,
      correct: 1,
      incorrect: 1,
      skipped: 1,
      attempts: 3,
    });
    expect(completed.rows[0].result.items).toEqual([
      { itemRefId: QUANT_ARITHMETIC, domain: "quantitative", isCorrect: true, actionState: "answered", explanation: "Increase 75 by 20%: 75 + 15 = 90." },
      { itemRefId: QUANT_GEOMETRY, domain: "quantitative", isCorrect: false, actionState: "flagged_guess", explanation: "Area is length × width = 6 × 4 = 24." },
      { itemRefId: QUANT_ALGEBRA, domain: "quantitative", isCorrect: false, actionState: "skipped", explanation: "3x + 4 = 25, so x = 7." },
    ]);

    const stored = await asAdmin(async (sql) => {
      const session = await sql(
        "SELECT completed_at IS NOT NULL AS completed, items_completed FROM public.prep_sessions WHERE id = $1::uuid",
        [sessionId]
      );
      const attempts = await sql(
        "SELECT item_ref_id, selected_answer, is_correct, action_state FROM public.prep_item_attempts WHERE session_id = $1::uuid ORDER BY item_ref_id",
        [sessionId]
      );
      const mistakes = await sql(
        "SELECT item_ref_id, status FROM public.prep_mistakes WHERE child_id = $1::uuid AND item_ref_id = ANY($2::uuid[]) ORDER BY item_ref_id",
        [CHILD_A1, [QUANT_ARITHMETIC, QUANT_GEOMETRY, QUANT_ALGEBRA]]
      );
      return { session: session.rows[0], attempts: attempts.rows, mistakes: mistakes.rows };
    });
    // items_completed counts answered items; a Skip is stored but not completed.
    expect(stored.session).toEqual({ completed: true, items_completed: 2 });
    expect(stored.attempts).toEqual([
      { item_ref_id: QUANT_ARITHMETIC, selected_answer: "90", is_correct: true, action_state: "answered" },
      { item_ref_id: QUANT_GEOMETRY, selected_answer: "99", is_correct: false, action_state: "flagged_guess" },
      { item_ref_id: QUANT_ALGEBRA, selected_answer: null, is_correct: false, action_state: "skipped" },
    ]);
    expect(stored.mistakes.map((row) => row.item_ref_id).sort()).toEqual([QUANT_GEOMETRY, QUANT_ALGEBRA].sort());
    for (const mistake of stored.mistakes) expect(mistake.status).toBe("active");
  });

  it("SCEN-QS-13: unpublished and wrong-domain items are rejected without completing the session", async () => {
    const cases = [
      [QUANT_DRAFT, "quantitative", "60", "draft"],
      [QUANT_ARCHIVED, "quantitative", "25", "archived"],
      [QUANT_ARITHMETIC, "verbal_synonym", "90", "quantitative item under a verbal domain"],
      [ITEM_GLOBAL_SYNONYM, "quantitative", "brave", "verbal item under quantitative"],
    ] as const;
    for (const [item, domain, selected, label] of cases) {
      const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
      const rejected = await complete(sessionId, CHILD_A1, [answer(item, domain, selected)]);
      expect(rejected.error?.message, label).toContain("PREP_ITEM_NOT_FOUND");
      const stored = await asAdmin(async (sql) => {
        const session = await sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]);
        const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts WHERE session_id = $1::uuid", [sessionId]);
        return { completed_at: session.rows[0].completed_at, attempts: attempts.rows[0].count };
      });
      expect(stored, label).toEqual({ completed_at: null, attempts: 0 });
    }
  });

  it("a parent manages only the private items they own and cannot touch global or foreign items", async () => {
    const inserted = await withPrincipal("parentA", (sql) =>
      sql(
        "INSERT INTO public.prep_verbal_items (id, source_type, item_type, difficulty_level, stem, options, correct_answer, status, parent_id) " +
          "VALUES ($1::uuid, 'parent_imported', 'synonym', 'ssat_upper', 'own', '[]'::jsonb, 'a', 'draft', $2::uuid) RETURNING id",
        [ITEM_PARENT_A_NEW, PARENT_A]
      )
    );
    expect(inserted.rows).toEqual([{ id: ITEM_PARENT_A_NEW }]);
    const updated = await withPrincipal("parentA", (sql) => sql("UPDATE public.prep_verbal_items SET stem = 'edited' WHERE id = $1::uuid", [ITEM_HOME_A]));
    expect(updated.rowCount).toBe(1);

    const global = await withPrincipal("parentA", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_verbal_items (source_type, item_type, difficulty_level, stem, options, correct_answer, status) " +
          "VALUES ('parent_imported', 'synonym', 'ssat_middle', 'global', '[]'::jsonb, 'a', 'published')"
      )
    );
    expect(global.error?.code).toBe("42501");
    const reassigned = await withPrincipal("parentA", (_sql, probe) =>
      probe("UPDATE public.prep_verbal_items SET parent_id = NULL WHERE id = $1::uuid", [ITEM_HOME_A])
    );
    expect(reassigned.error?.code).toBe("42501");

    for (const [sqlText, params] of [
      ["UPDATE public.prep_verbal_items SET stem = 'hijacked' WHERE id = $1::uuid", [ITEM_GLOBAL_SYNONYM]],
      ["UPDATE public.prep_verbal_items SET stem = 'hijacked' WHERE id = $1::uuid", [ITEM_HOME_B]],
      ["DELETE FROM public.prep_verbal_items WHERE id = $1::uuid", [ITEM_GLOBAL_SYNONYM]],
    ] as const) {
      const blocked = await withPrincipal("parentA", (_sql, probe) => probe(sqlText, params));
      expect(blocked.error, sqlText).toBeNull();
      expect(blocked.rowCount, sqlText).toBe(0);
    }
    const foreign = await withPrincipal("parentA", (sql) => sql("SELECT id FROM public.prep_verbal_items WHERE parent_id IS NOT NULL"));
    expect(sorted(foreign.rows)).toEqual(sorted([{ id: ITEM_HOME_A }, { id: ITEM_PARENT_A_NEW }]));

    const removed = await withPrincipal("parentA", (sql) => sql("DELETE FROM public.prep_verbal_items WHERE id = $1::uuid", [ITEM_PARENT_A_NEW]));
    expect(removed.rowCount).toBe(1);
    const untouched = await asAdmin(async (sql) => (await sql("SELECT stem FROM public.prep_verbal_items WHERE id = $1::uuid", [ITEM_GLOBAL_SYNONYM])).rows);
    expect(untouched).toEqual([{ stem: "Probe stem" }]);
  });

  it("service role reads every row, which proves the denials above come from RLS and grants", async () => {
    const all = await withPrincipal("service", async (sql) => {
      const cards = await sql("SELECT count(*)::int AS count FROM public.prep_vocab_cards");
      const mistakes = await sql("SELECT count(*)::int AS count FROM public.prep_mistakes");
      const items = await sql("SELECT count(*)::int AS count FROM public.prep_verbal_items WHERE status = 'draft'");
      return { cards: cards.rows[0], mistakes: mistakes.rows[0], items: items.rows[0] };
    });
    expect(all.cards).toEqual({ count: 5 });
    // 8 from the verbal, reading and SRS probes plus 2 from the quantitative
    // completion probe (a wrong flagged guess and a Skip).
    expect(all.mistakes).toEqual({ count: 10 });
    expect(all.items).toEqual({ count: 1 });
  });

  // ---------------------------------------------------------------------
  // Review snapshot (PREP5-1): stored last, because they add sessions and
  // mistakes that the exact counts above must not see
  // ---------------------------------------------------------------------

  it("PREP5-1: the review array replays the explanations stored at grading, in submitted order", async () => {
    await asAdmin(async (sql) => {
      await sql("UPDATE public.prep_verbal_items SET explanation = 'brave: showing courage' WHERE id = $1::uuid", [ITEM_GLOBAL_SYNONYM]);
      await sql("UPDATE public.prep_verbal_items SET explanation = 'small is to tiny as part is to whole' WHERE id = $1::uuid", [ITEM_GLOBAL_ANALOGY]);
      await sql("UPDATE public.reading_questions SET explanation = 'Stated in the second sentence.' WHERE id = $1::uuid", [QUESTION_2]);
    });
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    // Submitted in an order that matches neither item_ref_id nor key order.
    const answers = [
      answer(QUESTION_2, "reading", "A"),
      answer(ITEM_HOME_A, "verbal_analogy", "hand : glove"),
      answer(ITEM_GLOBAL_SYNONYM, "verbal_synonym", "brave"),
      answer(ITEM_GLOBAL_ANALOGY, "verbal_analogy", null, "skipped"),
    ];
    const expected = [
      { itemRefId: QUESTION_2, domain: "reading", isCorrect: true, actionState: "answered", explanation: "Stated in the second sentence." },
      { itemRefId: ITEM_HOME_A, domain: "verbal_analogy", isCorrect: true, actionState: "answered", explanation: null },
      { itemRefId: ITEM_GLOBAL_SYNONYM, domain: "verbal_synonym", isCorrect: true, actionState: "answered", explanation: "brave: showing courage" },
      { itemRefId: ITEM_GLOBAL_ANALOGY, domain: "verbal_analogy", isCorrect: false, actionState: "skipped", explanation: "small is to tiny as part is to whole" },
    ];

    const completed = await complete(sessionId, CHILD_A1, answers);
    expect(completed.error).toBeNull();
    expect(completed.rows[0].result).toMatchObject({ status: "completed", correct: 3, incorrect: 0, skipped: 1, attempts: 4 });
    expect(completed.rows[0].result.items).toEqual(expected);

    // Each attempt carries its answer position and the explanation as graded.
    const stored = await asAdmin(async (sql) =>
      sql(
        "SELECT item_ref_id, sequence, explanation_snapshot FROM public.prep_item_attempts WHERE session_id = $1::uuid ORDER BY sequence, id",
        [sessionId]
      )
    );
    expect(stored.rows).toEqual([
      { item_ref_id: QUESTION_2, sequence: 1, explanation_snapshot: "Stated in the second sentence." },
      { item_ref_id: ITEM_HOME_A, sequence: 2, explanation_snapshot: null },
      { item_ref_id: ITEM_GLOBAL_SYNONYM, sequence: 3, explanation_snapshot: "brave: showing courage" },
      { item_ref_id: ITEM_GLOBAL_ANALOGY, sequence: 4, explanation_snapshot: "small is to tiny as part is to whole" },
    ]);

    // The curriculum changes after the session: one item rewritten, one
    // deleted, one explanation removed.
    await asAdmin(async (sql) => {
      await sql("UPDATE public.prep_verbal_items SET explanation = 'rewritten after the session' WHERE id = $1::uuid", [ITEM_GLOBAL_SYNONYM]);
      await sql("DELETE FROM public.prep_verbal_items WHERE id = $1::uuid", [ITEM_HOME_A]);
      await sql("UPDATE public.reading_questions SET explanation = NULL WHERE id = $1::uuid", [QUESTION_2]);
    });

    const replay = await complete(sessionId, CHILD_A1, answers);
    expect(replay.error).toBeNull();
    expect(replay.rows[0].result).toEqual({ ...(completed.rows[0].result as object), status: "already_completed", vocabApplied: 0 });
    expect(replay.rows[0].result.items).toEqual(expected);
  });

  it("PREP5-1: attempts stored before the review snapshot sort first by id and replay without an explanation", async () => {
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    await asAdmin(async (sql) => {
      await sql("UPDATE public.prep_sessions SET completed_at = now() WHERE id = $1::uuid", [sessionId]);
      // Two rows as the earlier routine wrote them: no sequence, no snapshot.
      // The analogy still has a live explanation from the probe above.
      const legacy = [
        [id("0000000000f9"), ITEM_GLOBAL_ANALOGY, "verbal_analogy"],
        [id("0000000000f8"), QUESTION_3, "reading"],
      ] as const;
      for (const [attempt, item, domain] of legacy) {
        await sql(
          "INSERT INTO public.prep_item_attempts (id, session_id, child_id, domain, item_ref_id, is_correct, action_state) " +
            "VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, true, 'answered')",
          [attempt, sessionId, CHILD_A1, domain, item]
        );
      }
    });

    const review = await asAdmin(async (sql) => sql("SELECT public.prep_session_review_items($1::uuid) AS items", [sessionId]));
    // A NULL sequence sorts as 0, then by id: ...f8 before ...f9.
    expect(review.rows[0].items).toEqual([
      { itemRefId: QUESTION_3, domain: "reading", isCorrect: true, actionState: "answered", explanation: null },
      { itemRefId: ITEM_GLOBAL_ANALOGY, domain: "verbal_analogy", isCorrect: true, actionState: "answered", explanation: null },
    ]);

    const replay = await complete(sessionId, CHILD_A1, []);
    expect(replay.error).toBeNull();
    expect(replay.rows[0].result).toMatchObject({ status: "already_completed", attempts: 2, items: review.rows[0].items });
  });

  // ---------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------

  it("071-079 re-apply cleanly on a populated database and keep rows, constraints and policies", async () => {
    const before = await schemaFingerprint();
    // 15 Prep policies (3 per child-owned/verbal table), 2 on quantitative items,
    // 4 on the listening tables, 6 on the SSAT writing tables, 6 on the TOEFL
    // writing tables, 5 on the TOEFL speaking tables, 1 on the digest ledger,
    // plus the 4 existing policies on children.
    expect(before.filter((line) => line.startsWith("policy ")).length).toBe(43);
    expect(before.filter((line) => line.startsWith("function ")).length).toBe(6);
    expect(before.filter((line) => line.startsWith("trigger "))).toEqual([
      expect.stringContaining("trg_children_prep_config_parent_only"),
    ]);

    const rowsBefore = await asAdmin(async (sql) => {
      const cards = await sql("SELECT child_id, word, srs_state FROM public.prep_vocab_cards ORDER BY word");
      const child = await sql("SELECT prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes FROM public.children WHERE id = $1::uuid", [CHILD_A1]);
      const article = await sql("SELECT passage_profile, vocab_tier_focus FROM public.reading_articles WHERE id = $1::uuid", [ARTICLE]);
      const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts");
      return { cards: cards.rows, child: child.rows[0], article: article.rows[0], attempts: attempts.rows[0] };
    });
    expect(rowsBefore.article).toEqual({ passage_profile: "general_ib", vocab_tier_focus: null });

    await applyMigrationFiles(PREP_MIGRATIONS);

    expect(await schemaFingerprint()).toEqual(before);
    const rowsAfter = await asAdmin(async (sql) => {
      const cards = await sql("SELECT child_id, word, srs_state FROM public.prep_vocab_cards ORDER BY word");
      const child = await sql("SELECT prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes FROM public.children WHERE id = $1::uuid", [CHILD_A1]);
      const attempts = await sql("SELECT count(*)::int FROM public.prep_item_attempts");
      return { cards: cards.rows, child: child.rows[0], attempts: attempts.rows[0] };
    });
    expect(rowsAfter).toEqual({ cards: rowsBefore.cards, child: rowsBefore.child, attempts: rowsBefore.attempts });
    // The routines still work after the re-apply.
    expect((await startSession("childA2", CHILD_A2)).error).toBeNull();
  });

  // ---------------------------------------------------------------------
  // Passage Profile constraints (SCEN-READ-01, SCEN-READ-02)
  // ---------------------------------------------------------------------

  it("SCEN-READ-01: an article that predates the migration reads as general_ib", async () => {
    // The fixture is inserted with no passage_profile, exactly like a pre-existing row.
    const article = await asAdmin(async (sql) => sql("SELECT passage_profile FROM public.reading_articles WHERE id = $1::uuid", [ARTICLE]));
    expect(article.rows).toEqual([{ passage_profile: "general_ib" }]);
  });

  it("SCEN-READ-02: a Passage Profile outside the three values is rejected and the previous value stays", async () => {
    await withPrincipal("admin", async (sql, probe) => {
      for (const value of ["sat_passage", "TOEFL", ""]) {
        const rejected = await probe("UPDATE public.reading_articles SET passage_profile = $1 WHERE id = $2::uuid", [value, ARTICLE]);
        expect(rejected.error?.code, value).toBe("23514");
      }
      const stored = await sql("SELECT passage_profile FROM public.reading_articles WHERE id = $1::uuid", [ARTICLE]);
      expect(stored.rows).toEqual([{ passage_profile: "general_ib" }]);

      for (const profile of ["ssat_passage", "toefl_passage", "general_ib"]) {
        expect((await probe("UPDATE public.reading_articles SET passage_profile = $1 WHERE id = $2::uuid", [profile, ARTICLE])).error).toBeNull();
      }
      expect((await probe("UPDATE public.reading_articles SET vocab_tier_focus = 'tier_9' WHERE id = $1::uuid", [ARTICLE])).error?.code).toBe("23514");
      expect((await probe("UPDATE public.reading_articles SET vocab_tier_focus = 'tier_3' WHERE id = $1::uuid", [ARTICLE])).error).toBeNull();

      // Every exam question type is stored, and the seven existing types still are.
      const examTypes = ["tone_attitude", "literary_device", "insert_text", "negative_factual", "prose_summary"];
      const examQuestionIds = examTypes.map((_type, index) => id(`000000000d2${index}`));
      for (const [index, type] of examTypes.entries()) {
        const inserted = await probe(
          "INSERT INTO public.reading_questions (id, article_id, question_text, question_type, options, correct_answer, order_index, evidence_span) " +
            "VALUES ($1::uuid, $2::uuid, $3, $4, '[\"A\"]'::jsonb, 'A', $5, '{\"paragraph_index\": 1, \"quote\": \"line\"}'::jsonb)",
          [examQuestionIds[index], ARTICLE, `Exam question ${index}?`, type, 10 + index]
        );
        expect(inserted.error, type).toBeNull();
      }
      expect(
        (await probe("UPDATE public.reading_questions SET question_type = 'unknown_type' WHERE id = $1::uuid", [examQuestionIds[0]])).error?.code
      ).toBe("23514");
      for (const type of ["main_idea", "detail", "inference", "vocabulary", "sequence", "evaluate", "synthesize"]) {
        expect((await probe("UPDATE public.reading_questions SET question_type = $1 WHERE id = $2::uuid", [type, examQuestionIds[0]])).error, type).toBeNull();
      }

      // evidence_span is nullable and otherwise must be a JSON object.
      expect(
        (await probe("UPDATE public.reading_questions SET evidence_span = '[1, 2]'::jsonb WHERE id = $1::uuid", [examQuestionIds[0]])).error?.code
      ).toBe("23514");
      expect(
        (await probe("UPDATE public.reading_questions SET evidence_span = '{\"paragraph_index\": 0, \"quote\": \"A short passage.\"}'::jsonb WHERE id = $1::uuid", [
          examQuestionIds[0],
        ])).error
      ).toBeNull();
      expect((await probe("UPDATE public.reading_questions SET evidence_span = NULL WHERE id = $1::uuid", [examQuestionIds[0]])).error).toBeNull();

      await sql("DELETE FROM public.reading_questions WHERE id = ANY($1::uuid[])", [examQuestionIds]);
    });
  });

  // ---------------------------------------------------------------------
  // Listening curriculum and grading (SCEN-LIST-05, 06, 07, 11, 13)
  // ---------------------------------------------------------------------

  it("SCEN-LIST-07: draft listening lectures and their questions are invisible to clients", async () => {
    const lecture = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_listening_lectures")
    );
    expect(lecture.rows).toEqual([]);

    const questions = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_listening_questions")
    );
    expect(questions.rows).toEqual([]);

    // Control: the rows exist and are visible to the service role.
    const service = await withPrincipal("service", (sql) =>
      sql(
        "SELECT (SELECT count(*)::int FROM public.prep_listening_lectures) AS lectures, " +
          "(SELECT count(*)::int FROM public.prep_listening_questions) AS questions"
      )
    );
    expect(service.rows[0].lectures).toBeGreaterThanOrEqual(2);
    expect(service.rows[0].questions).toBeGreaterThanOrEqual(4);

    // The claim state is legal but still invisible: RLS exposes published only.
    await asAdmin((sql) =>
      sql("UPDATE public.prep_listening_lectures SET status = 'preparing' WHERE id = $1::uuid", [LISTEN_SLEEP])
    );
    const duringClaim = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_listening_lectures")
    );
    expect(duringClaim.rows).toEqual([]);
    await asAdmin((sql) =>
      sql("UPDATE public.prep_listening_lectures SET status = 'draft' WHERE id = $1::uuid", [LISTEN_SLEEP])
    );
  });

  it("SCEN-LIST-05: transcripts and answer keys stay unreadable; safe columns and questions succeed", async () => {
    await asAdmin((sql) =>
      sql("UPDATE public.prep_listening_lectures SET status = 'published' WHERE id = $1::uuid", [LISTEN_SLEEP])
    );

    for (const reader of ["childA1", "parentA"] as const) {
      for (const columns of ["script", "audio_path", "id, script", "*"]) {
        const denied = await withPrincipal(reader, (_sql, probe) =>
          probe(`SELECT ${columns} FROM public.prep_listening_lectures`)
        );
        expect(denied.error?.code, `${reader} lecture ${columns}`).toBe("42501");
      }
      for (const columns of ["correct_answer", "explanation", "id, correct_answer", "*"]) {
        const denied = await withPrincipal(reader, (_sql, probe) =>
          probe(`SELECT ${columns} FROM public.prep_listening_questions`)
        );
        expect(denied.error?.code, `${reader} question ${columns}`).toBe("42501");
      }
    }

    // The safe projection works, and only the published lecture is visible.
    const safeLecture = await withPrincipal("childA1", (sql) =>
      sql(
        "SELECT id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at " +
          "FROM public.prep_listening_lectures"
      )
    );
    expect(sorted(safeLecture.rows)).toEqual([LISTEN_SLEEP]);

    const safeQuestions = await withPrincipal("childA1", (sql) =>
      sql(
        "SELECT id, lecture_id, sequence, question_type, stem, options " +
          "FROM public.prep_listening_questions ORDER BY sequence"
      )
    );
    expect(sorted(safeQuestions.rows).sort()).toEqual([...LISTEN_SLEEP_QUESTIONS].sort());

    // The keys and transcript really are stored, so the denials come from grants.
    const stored = await withPrincipal("service", (sql) =>
      sql(
        "SELECT (SELECT count(*)::int FROM public.prep_listening_lectures WHERE script IS NOT NULL) AS scripts, " +
          "(SELECT count(*)::int FROM public.prep_listening_questions WHERE correct_answer IS NOT NULL) AS keys"
      )
    );
    expect(stored.rows[0].scripts).toBeGreaterThanOrEqual(2);
    expect(stored.rows[0].keys).toBeGreaterThanOrEqual(4);

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_listening_lectures")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-LIST-06: no client role can write listening lectures or questions", async () => {
    for (const principal of ["childA1", "parentA", "anon"] as const) {
      const lectureInsert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_listening_lectures (slug, title, topic, duration_seconds, script) " +
            "VALUES ('forged', 'Forged', 'x', 60, 'forged')"
        )
      );
      expect(lectureInsert.error?.code, `${principal} lecture INSERT`).toBe("42501");
      const lectureUpdate = await withPrincipal(principal, (_sql, probe) =>
        probe("UPDATE public.prep_listening_lectures SET title = 'changed'")
      );
      expect(lectureUpdate.error?.code, `${principal} lecture UPDATE`).toBe("42501");
      const questionInsert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_listening_questions (lecture_id, sequence, question_type, stem, options, correct_answer, explanation) " +
            "VALUES ($1::uuid, 9, 'detail', 'forged', '[]'::jsonb, 'A', 'forged')",
          [LISTEN_SLEEP]
        )
      );
      expect(questionInsert.error?.code, `${principal} question INSERT`).toBe("42501");
      const questionDelete = await withPrincipal(principal, (_sql, probe) =>
        probe("DELETE FROM public.prep_listening_questions")
      );
      expect(questionDelete.error?.code, `${principal} question DELETE`).toBe("42501");
    }

    const stored = await asAdmin(async (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_listening_lectures WHERE slug = 'forged'")
    );
    expect(stored.rows[0].count).toBe(0);
  });

  it("SCEN-LIST-11: listening completion grades stored keys and snapshots explanations", async () => {
    const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
    const answers = [
      answer(LISTEN_SLEEP_QUESTIONS[0], "listening", LISTEN_SLEEP_KEYS[LISTEN_SLEEP_QUESTIONS[0]]),
      answer(LISTEN_SLEEP_QUESTIONS[1], "listening", "a wrong option", "flagged_guess"),
      answer(LISTEN_SLEEP_QUESTIONS[2], "listening", null, "skipped"),
    ];

    const completed = await complete(sessionId, CHILD_A1, answers);
    expect(completed.error).toBeNull();
    expect(completed.rows[0].result).toMatchObject({
      status: "completed",
      rawScore: 1,
      netScore: 0.75,
      correct: 1,
      incorrect: 1,
      skipped: 1,
      attempts: 3,
    });
    expect(completed.rows[0].result.items).toEqual([
      {
        itemRefId: LISTEN_SLEEP_QUESTIONS[0],
        domain: "listening",
        isCorrect: true,
        actionState: "answered",
        explanation: "The lecturer rejects the old idea that sleep is a shutdown and explains the brain's active work.",
      },
      {
        itemRefId: LISTEN_SLEEP_QUESTIONS[1],
        domain: "listening",
        isCorrect: false,
        actionState: "flagged_guess",
        explanation: "Deep sleep replays patterns and moves important details into long-term storage.",
      },
      {
        itemRefId: LISTEN_SLEEP_QUESTIONS[2],
        domain: "listening",
        isCorrect: false,
        actionState: "skipped",
        explanation: "The phrase supports the claim that the sleeping brain is still at work.",
      },
    ]);

    const stored = await asAdmin(async (sql) => {
      const attempts = await sql(
        "SELECT item_ref_id, is_correct, action_state, explanation_snapshot FROM public.prep_item_attempts " +
          "WHERE session_id = $1::uuid ORDER BY sequence",
        [sessionId]
      );
      const mistakes = await sql(
        "SELECT item_ref_id FROM public.prep_mistakes WHERE child_id = $1::uuid AND item_ref_id = ANY($2::uuid[]) ORDER BY item_ref_id",
        [CHILD_A1, LISTEN_SLEEP_QUESTIONS]
      );
      return { attempts: attempts.rows, mistakes: mistakes.rows };
    });
    expect(stored.attempts.map((row) => [row.item_ref_id, row.is_correct, row.action_state])).toEqual([
      [LISTEN_SLEEP_QUESTIONS[0], true, "answered"],
      [LISTEN_SLEEP_QUESTIONS[1], false, "flagged_guess"],
      [LISTEN_SLEEP_QUESTIONS[2], false, "skipped"],
    ]);
    expect(stored.attempts[0].explanation_snapshot).toContain("brain's active work");
    expect(stored.mistakes.map((row) => row.item_ref_id).sort()).toEqual(
      [LISTEN_SLEEP_QUESTIONS[1], LISTEN_SLEEP_QUESTIONS[2]].sort()
    );
  });

  it("SCEN-LIST-13: draft and audio_unavailable lectures are rejected without an attempt", async () => {
    for (const status of ["draft", "audio_unavailable"]) {
      await asAdmin((sql) =>
        sql("UPDATE public.prep_listening_lectures SET status = $1 WHERE id = $2::uuid", [
          status,
          LISTEN_CITIES,
        ])
      );
      const sessionId = (await startSession("childA1", CHILD_A1)).rows[0].session.id as string;
      const rejected = await complete(sessionId, CHILD_A1, [
        answer(LISTEN_CITY_QUESTION, "listening", "How cities can reduce the urban heat island effect."),
      ]);
      expect(rejected.error?.message, status).toContain("PREP_ITEM_NOT_FOUND");
      const stored = await asAdmin(async (sql) => {
        const session = await sql("SELECT completed_at FROM public.prep_sessions WHERE id = $1::uuid", [sessionId]);
        const attempts = await sql("SELECT count(*)::int AS count FROM public.prep_item_attempts WHERE session_id = $1::uuid", [sessionId]);
        return { completed_at: session.rows[0].completed_at, attempts: attempts.rows[0].count };
      });
      expect(stored, status).toEqual({ completed_at: null, attempts: 0 });
    }
  });

  // ---------------------------------------------------------------------
  // SSAT writing catalog and privacy (SCEN-WRITE-01, 02, 03)
  // ---------------------------------------------------------------------

  it("SCEN-WRITE-01: authenticated callers see only published writing prompts", async () => {
    for (const reader of ["childA1", "parentA"] as const) {
      const shown = await withPrincipal(reader, (sql) =>
        sql("SELECT id, slug, genre, title, prompt, status FROM public.prep_writing_prompts ORDER BY id")
      );
      expect(sorted(shown.rows)).toEqual([...WRITE_PROMPTS].sort());
      expect(shown.rows.every((row) => row.status === "published")).toBe(true);
    }

    // The draft prompt exists but is invisible under RLS.
    const draft = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_writing_prompts WHERE id = $1::uuid", [WRITE_DRAFT_PROMPT])
    );
    expect(draft.rows).toEqual([]);

    const service = await withPrincipal("service", (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_writing_prompts")
    );
    expect(service.rows[0].count).toBeGreaterThanOrEqual(4);

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_writing_prompts")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-WRITE-02: submissions are visible only to the child and their parent", async () => {
    for (const [reader, expected] of [
      ["childA1", [WRITE_A1]],
      ["parentA", [WRITE_A1]],
      ["childB1", [WRITE_B1]],
      ["parentB", [WRITE_B1]],
    ] as const) {
      const visible = await withPrincipal(reader, (sql) =>
        sql("SELECT id, child_id, essay FROM public.prep_writing_submissions ORDER BY id")
      );
      expect(sorted(visible.rows), reader).toEqual(expected);
    }

    // Control: both rows exist and the service role sees them.
    const service = await withPrincipal("service", (sql) =>
      sql("SELECT id FROM public.prep_writing_submissions WHERE id = ANY($1::uuid[])", [[WRITE_A1, WRITE_B1]])
    );
    expect(sorted(service.rows)).toEqual([WRITE_A1, WRITE_B1].sort());

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_writing_submissions")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-WRITE-03: clients cannot write grading columns and children write only their own submissions", async () => {
    // No UPDATE or DELETE grant exists: even the owner's write is denied.
    for (const statement of [
      "UPDATE public.prep_writing_submissions SET status = 'graded', rubric = '{}'::jsonb WHERE id = $1::uuid",
      "UPDATE public.prep_writing_submissions SET essay = 'rewritten' WHERE id = $1::uuid",
      "DELETE FROM public.prep_writing_submissions WHERE id = $1::uuid",
    ]) {
      const denied = await withPrincipal("childA1", (_sql, probe) => probe(statement, [WRITE_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }

    const stored = await asAdmin((sql) =>
      sql("SELECT status, essay, rubric FROM public.prep_writing_submissions WHERE id = $1::uuid", [WRITE_A1])
    );
    expect(stored.rows[0]).toMatchObject({
      status: "graded",
      essay: "Probe essay A1",
      rubric: WRITE_RUBRIC,
    });

    // A child may insert an own submission with the granted client columns.
    const inserted = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_writing_submissions " +
          "(child_id, prompt_id, essay, word_count, duration_seconds) " +
          "VALUES ($1::uuid, $2::uuid, 'Own probe essay', 3, 60) RETURNING id, status",
        [CHILD_A1, WRITE_PROMPTS[0]]
      )
    );
    expect(inserted.error).toBeNull();
    expect(inserted.rows[0].status).toBe("grading");
    await asAdmin((sql) =>
      sql("DELETE FROM public.prep_writing_submissions WHERE id = $1::uuid", [inserted.rows[0].id])
    );

    // Claiming a status is not granted either.
    const statusInsert = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_writing_submissions " +
          "(child_id, prompt_id, essay, word_count, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, 'Forged status', 2, 60, 'graded')",
        [CHILD_A1, WRITE_PROMPTS[0]]
      )
    );
    expect(statusInsert.error?.code).toBe("42501");

    // A child cannot insert for another child, and a parent cannot insert at all.
    const foreignInsert = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_writing_submissions " +
          "(child_id, prompt_id, essay, word_count, duration_seconds) " +
          "VALUES ($1::uuid, $2::uuid, 'Foreign probe essay', 3, 60)",
        [CHILD_B1, WRITE_PROMPTS[0]]
      )
    );
    expect(foreignInsert.error?.code).toBe("42501");

    const parentInsert = await withPrincipal("parentA", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_writing_submissions " +
          "(child_id, prompt_id, essay, word_count, duration_seconds) " +
          "VALUES ($1::uuid, $2::uuid, 'Parent probe essay', 3, 60)",
        [CHILD_A1, WRITE_PROMPTS[0]]
      )
    );
    expect(parentInsert.error?.code).toBe("42501");

    // Prompts are service-owned: no client role can write them.
    for (const principal of ["childA1", "parentA"] as const) {
      const promptInsert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_writing_prompts (slug, genre, title, prompt, status) " +
            "VALUES ('forged-writing', 'narrative', 'Forged', 'Forged prompt.', 'published')"
        )
      );
      expect(promptInsert.error?.code, principal).toBe("42501");
      const promptUpdate = await withPrincipal(principal, (_sql, probe) =>
        probe("UPDATE public.prep_writing_prompts SET prompt = 'changed'")
      );
      expect(promptUpdate.error?.code, principal).toBe("42501");
    }

    // The service role owns the grading write.
    const graded = await withPrincipal("service", (_sql, probe) =>
      probe(
        "UPDATE public.prep_writing_submissions SET status = 'graded', rubric = $2::jsonb, " +
          "feedback = '{\"strengths\": [], \"improvements\": []}'::jsonb, graded_at = now() " +
          "WHERE id = $1::uuid RETURNING status, rubric",
        [WRITE_B1, JSON.stringify(WRITE_RUBRIC)]
      )
    );
    expect(graded.error).toBeNull();
    expect(graded.rows[0]).toMatchObject({ status: "graded", rubric: WRITE_RUBRIC });

    // The database refuses a graded shape without a rubric.
    const shape = await withPrincipal("service", (_sql, probe) =>
      probe("UPDATE public.prep_writing_submissions SET rubric = NULL WHERE id = $1::uuid", [WRITE_B1])
    );
    expect(shape.error?.code).toBe("23514");
  });

  // ---------------------------------------------------------------------
  // TOEFL writing catalog and privacy (SCEN-PTW-01, 02, 03)
  // ---------------------------------------------------------------------

  it("SCEN-PTW-01: authenticated callers see only published TOEFL writing prompts and never the lecture script", async () => {
    for (const reader of ["childA1", "parentA"] as const) {
      const shown = await withPrincipal(reader, (sql) =>
        sql(
          "SELECT id, slug, task_type, title, prompt, reading_passage, discussion_posts, " +
            "word_min, word_max, time_limit_seconds, status, audio_status " +
            "FROM public.prep_toefl_writing_prompts ORDER BY id"
        )
      );
      expect(sorted(shown.rows)).toEqual([...TOEFL_PROMPTS].sort());
      expect(shown.rows.every((row) => row.status === "published")).toBe(true);
      expect(shown.rows.some((row) => "lecture_script" in row)).toBe(false);
    }

    // The draft prompt exists but is invisible under RLS.
    const draft = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_toefl_writing_prompts WHERE id = $1::uuid", [TOEFL_DRAFT_PROMPT])
    );
    expect(draft.rows).toEqual([]);

    // The lecture script is not granted to any client role, even for a
    // published integrated prompt.
    const script = await withPrincipal("childA1", (_sql, probe) =>
      probe("SELECT lecture_script FROM public.prep_toefl_writing_prompts")
    );
    expect(script.error?.code).toBe("42501");

    const service = await withPrincipal("service", (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_toefl_writing_prompts")
    );
    expect(service.rows[0].count).toBeGreaterThanOrEqual(5);

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_toefl_writing_prompts")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-PTW-02: TOEFL writing submissions are visible only to the child and their parent", async () => {
    for (const [reader, expected] of [
      ["childA1", [TOEFL_A1]],
      ["parentA", [TOEFL_A1]],
      ["childB1", [TOEFL_B1]],
      ["parentB", [TOEFL_B1]],
    ] as const) {
      const visible = await withPrincipal(reader, (sql) =>
        sql("SELECT id, child_id, essay FROM public.prep_toefl_writing_submissions ORDER BY id")
      );
      expect(sorted(visible.rows), reader).toEqual(expected);
    }

    // Control: both rows exist and the service role sees them.
    const service = await withPrincipal("service", (sql) =>
      sql("SELECT id FROM public.prep_toefl_writing_submissions WHERE id = ANY($1::uuid[])", [
        [TOEFL_A1, TOEFL_B1],
      ])
    );
    expect(sorted(service.rows)).toEqual([TOEFL_A1, TOEFL_B1].sort());

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_toefl_writing_submissions")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-PTW-03: clients cannot write TOEFL writing grading columns", async () => {
    // No UPDATE or DELETE grant exists: even the owner's write is denied.
    for (const statement of [
      "UPDATE public.prep_toefl_writing_submissions SET status = 'graded', rubric = '{}'::jsonb WHERE id = $1::uuid",
      "UPDATE public.prep_toefl_writing_submissions SET essay = 'rewritten' WHERE id = $1::uuid",
      "DELETE FROM public.prep_toefl_writing_submissions WHERE id = $1::uuid",
    ]) {
      const denied = await withPrincipal("childA1", (_sql, probe) => probe(statement, [TOEFL_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }

    const stored = await asAdmin((sql) =>
      sql(
        "SELECT status, essay, rubric FROM public.prep_toefl_writing_submissions WHERE id = $1::uuid",
        [TOEFL_A1]
      )
    );
    expect(stored.rows[0]).toMatchObject({
      status: "graded",
      essay: "Probe TOEFL essay A1",
      rubric: TOEFL_RUBRIC,
    });

    // Claiming a status or task type is not granted either.
    const forgedInsert = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_toefl_writing_submissions " +
          "(child_id, prompt_id, task_type, essay, word_count, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, 'integrated', 'Forged status', 2, 60, 'graded')",
        [CHILD_A1, TOEFL_PROMPTS[0]]
      )
    );
    expect(forgedInsert.error?.code).toBe("42501");

    // Prompts are service-owned: no client role can write them, including the
    // draft prompt's secret lecture script.
    for (const principal of ["childA1", "parentA"] as const) {
      const promptInsert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_toefl_writing_prompts " +
            "(slug, task_type, title, prompt, reading_passage, lecture_script, word_min, word_max, time_limit_seconds, status, audio_status) " +
            "VALUES ('forged-toefl-writing', 'integrated', 'Forged', 'Forged prompt.', 'r', 's', 150, 225, 1200, 'published', 'draft')"
        )
      );
      expect(promptInsert.error?.code, principal).toBe("42501");
      const promptUpdate = await withPrincipal(principal, (_sql, probe) =>
        probe("UPDATE public.prep_toefl_writing_prompts SET lecture_script = 'changed'")
      );
      expect(promptUpdate.error?.code, principal).toBe("42501");
    }

    // The service role owns the grading write and the audio preparation write.
    const graded = await withPrincipal("service", (_sql, probe) =>
      probe(
        "UPDATE public.prep_toefl_writing_submissions SET status = 'graded', rubric = $2::jsonb, " +
          "feedback = '{\"strengths\": [], \"improvements\": []}'::jsonb, graded_at = now() " +
          "WHERE id = $1::uuid RETURNING status, rubric",
        [TOEFL_B1, JSON.stringify(TOEFL_RUBRIC)]
      )
    );
    expect(graded.error).toBeNull();
    expect(graded.rows[0]).toMatchObject({ status: "graded", rubric: TOEFL_RUBRIC });

    const prepared = await withPrincipal("service", (_sql, probe) =>
      probe(
        "UPDATE public.prep_toefl_writing_prompts SET audio_status = 'ready', " +
          "audio_url = 'https://example.test/audio.mp3' WHERE id = $1::uuid RETURNING audio_status, audio_url",
        [TOEFL_PROMPTS[0]]
      )
    );
    expect(prepared.error).toBeNull();
    expect(prepared.rows[0]).toMatchObject({ audio_status: "ready" });

    // The database refuses a graded shape without a rubric.
    const shape = await withPrincipal("service", (_sql, probe) =>
      probe("UPDATE public.prep_toefl_writing_submissions SET rubric = NULL WHERE id = $1::uuid", [TOEFL_B1])
    );
    expect(shape.error?.code).toBe("23514");
  });

  // ---------------------------------------------------------------------
  // TOEFL speaking catalog and privacy (SCEN-SPK-01, 02, 03)
  // ---------------------------------------------------------------------

  it("SCEN-SPK-01: authenticated callers see only published TOEFL speaking prompts and never the lecture script", async () => {
    for (const reader of ["childA1", "parentA"] as const) {
      const shown = await withPrincipal(reader, (sql) =>
        sql(
          "SELECT id, slug, task_type, title, prompt, reading_passage, " +
            "preparation_seconds, response_seconds, status, audio_status " +
            "FROM public.prep_toefl_speaking_prompts ORDER BY id"
        )
      );
      expect(sorted(shown.rows)).toEqual([...SPEAK_PROMPTS].sort());
      expect(shown.rows.every((row) => row.status === "published")).toBe(true);
      expect(shown.rows.some((row) => "lecture_script" in row)).toBe(false);
    }

    // The draft prompt exists but is invisible under RLS.
    const draft = await withPrincipal("childA1", (sql) =>
      sql("SELECT id FROM public.prep_toefl_speaking_prompts WHERE id = $1::uuid", [SPEAK_DRAFT_PROMPT])
    );
    expect(draft.rows).toEqual([]);

    // The lecture script is not granted to any client role.
    const script = await withPrincipal("childA1", (_sql, probe) =>
      probe("SELECT lecture_script FROM public.prep_toefl_speaking_prompts")
    );
    expect(script.error?.code).toBe("42501");

    const service = await withPrincipal("service", (sql) =>
      sql("SELECT count(*)::int AS count FROM public.prep_toefl_speaking_prompts")
    );
    expect(service.rows[0].count).toBeGreaterThanOrEqual(5);

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_toefl_speaking_prompts")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-SPK-02: TOEFL speaking submissions are visible only to the child and their parent", async () => {
    for (const [reader, expected] of [
      ["childA1", [SPEAK_A1]],
      ["parentA", [SPEAK_A1]],
      ["childB1", [SPEAK_B1]],
      ["parentB", [SPEAK_B1]],
    ] as const) {
      const visible = await withPrincipal(reader, (sql) =>
        sql("SELECT id, child_id, transcript FROM public.prep_toefl_speaking_submissions ORDER BY id")
      );
      expect(sorted(visible.rows), reader).toEqual(expected);
    }

    // Control: both rows exist and the service role sees them.
    const service = await withPrincipal("service", (sql) =>
      sql("SELECT id FROM public.prep_toefl_speaking_submissions WHERE id = ANY($1::uuid[])", [
        [SPEAK_A1, SPEAK_B1],
      ])
    );
    expect(sorted(service.rows)).toEqual([SPEAK_A1, SPEAK_B1].sort());

    const anon = await withPrincipal("anon", (_sql, probe) =>
      probe("SELECT id FROM public.prep_toefl_speaking_submissions")
    );
    expect(anon.error?.code).toBe("42501");
  });

  it("SCEN-SPK-03: clients cannot insert, update or delete TOEFL speaking submissions", async () => {
    // No INSERT, UPDATE or DELETE grant exists at all.
    for (const statement of [
      "UPDATE public.prep_toefl_speaking_submissions SET status = 'graded', rubric = '{}'::jsonb WHERE id = $1::uuid",
      "UPDATE public.prep_toefl_speaking_submissions SET transcript = 'rewritten' WHERE id = $1::uuid",
      "DELETE FROM public.prep_toefl_speaking_submissions WHERE id = $1::uuid",
    ]) {
      const denied = await withPrincipal("childA1", (_sql, probe) => probe(statement, [SPEAK_A1]));
      expect(denied.error?.code, statement).toBe("42501");
    }

    const forgedInsert = await withPrincipal("childA1", (_sql, probe) =>
      probe(
        "INSERT INTO public.prep_toefl_speaking_submissions " +
          "(child_id, prompt_id, task_type, transcript, duration_seconds, status) " +
          "VALUES ($1::uuid, $2::uuid, 'integrated', 'Forged transcript', 60, 'transcription_failed')",
        [CHILD_A1, SPEAK_PROMPTS[2]]
      )
    );
    expect(forgedInsert.error?.code).toBe("42501");

    const stored = await asAdmin((sql) =>
      sql(
        "SELECT status, transcript, rubric FROM public.prep_toefl_speaking_submissions WHERE id = $1::uuid",
        [SPEAK_A1]
      )
    );
    expect(stored.rows[0]).toMatchObject({
      status: "graded",
      transcript: "Probe speaking transcript A1",
      rubric: SPEAK_RUBRIC,
    });

    // Prompts are service-owned, including the draft prompt's secret script.
    for (const principal of ["childA1", "parentA"] as const) {
      const promptInsert = await withPrincipal(principal, (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_toefl_speaking_prompts " +
            "(slug, task_type, title, prompt, reading_passage, lecture_script, preparation_seconds, response_seconds, status, audio_status) " +
            "VALUES ('forged-speaking', 'integrated', 'Forged', 'Forged prompt.', 'r', 's', 20, 60, 'published', 'draft')"
        )
      );
      expect(promptInsert.error?.code, principal).toBe("42501");
      const promptUpdate = await withPrincipal(principal, (_sql, probe) =>
        probe("UPDATE public.prep_toefl_speaking_prompts SET lecture_script = 'changed'")
      );
      expect(promptUpdate.error?.code, principal).toBe("42501");
    }

    // The service role owns the grading write and audio preparation write.
    const graded = await withPrincipal("service", (_sql, probe) =>
      probe(
        "UPDATE public.prep_toefl_speaking_submissions SET status = 'graded', " +
          "transcript = 'Probe speaking transcript B1', rubric = $2::jsonb, " +
          "feedback = '{\"strengths\": [], \"improvements\": [], \"model_response\": \"model\"}'::jsonb, graded_at = now() " +
          "WHERE id = $1::uuid RETURNING status, rubric",
        [SPEAK_B1, JSON.stringify(SPEAK_RUBRIC)]
      )
    );
    expect(graded.error).toBeNull();
    expect(graded.rows[0]).toMatchObject({ status: "graded", rubric: SPEAK_RUBRIC });

    const prepared = await withPrincipal("service", (_sql, probe) =>
      probe(
        "UPDATE public.prep_toefl_speaking_prompts SET audio_status = 'ready', " +
          "audio_url = 'https://example.test/speaking.mp3' WHERE id = $1::uuid RETURNING audio_status, audio_url",
        [SPEAK_PROMPTS[2]]
      )
    );
    expect(prepared.error).toBeNull();
    expect(prepared.rows[0]).toMatchObject({ audio_status: "ready" });

    // The database refuses a graded shape without a rubric.
    const shape = await withPrincipal("service", (_sql, probe) =>
      probe("UPDATE public.prep_toefl_speaking_submissions SET rubric = NULL WHERE id = $1::uuid", [SPEAK_B1])
    );
    expect(shape.error?.code).toBe("23514");
  });

  // -------------------------------------------------------------------------
  // 079: weekly digest ledger privacy (SCEN-DIG-10/11)
  // -------------------------------------------------------------------------

  describe("the weekly digest ledger is service-role-only (079, SCEN-DIG-10)", () => {
    const PROBE_WEEK = "2026-11-30";

    it("denies anon and authenticated reads and writes while the service role writes", async () => {
      // Control: the service role can claim a (parent, week) row.
      const claimed = await withPrincipal("service", (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_weekly_digest_deliveries (parent_id, week_start, status) " +
            "VALUES ($1::uuid, $2::date, 'sending') RETURNING id, status",
          [PARENT_A, PROBE_WEEK]
        )
      );
      expect(claimed.error).toBeNull();
      expect(claimed.rows[0]).toMatchObject({ status: "sending" });

      // No client role may read the ledger.
      for (const principal of ["anon", "parentA", "childA1"] as const) {
        const read = await withPrincipal(principal, (_sql, probe) =>
          probe("SELECT id FROM public.prep_weekly_digest_deliveries")
        );
        expect(read.error?.code, principal).toBe("42501");
      }

      // No client role may write it, even for its own household.
      for (const principal of ["parentA", "childA1"] as const) {
        const write = await withPrincipal(principal, (_sql, probe) =>
          probe(
            "INSERT INTO public.prep_weekly_digest_deliveries (parent_id, week_start, status) " +
              "VALUES ($1::uuid, $2::date, 'sending')",
            [PARENT_A, "2026-12-07"]
          )
        );
        expect(write.error?.code, principal).toBe("42501");
      }

      // The per-parent/week claim is enforced by the unique constraint.
      const duplicate = await withPrincipal("service", (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_weekly_digest_deliveries (parent_id, week_start, status) " +
            "VALUES ($1::uuid, $2::date, 'sending')",
          [PARENT_A, PROBE_WEEK]
        )
      );
      expect(duplicate.error?.code).toBe("23505");
    });

    it("enforces the status and bounded-error checks (SCEN-DIG-11)", async () => {
      await withPrincipal("service", (_sql, probe) =>
        probe(
          "INSERT INTO public.prep_weekly_digest_deliveries (parent_id, week_start, status) " +
            "VALUES ($1::uuid, $2::date, 'sending')",
          [PARENT_B, PROBE_WEEK]
        )
      );

      const badStatus = await withPrincipal("service", (_sql, probe) =>
        probe(
          "UPDATE public.prep_weekly_digest_deliveries SET status = 'sending-ish' WHERE parent_id = $1::uuid",
          [PARENT_B]
        )
      );
      expect(badStatus.error?.code).toBe("23514");

      const hugeError = await withPrincipal("service", (_sql, probe) =>
        probe(
          "UPDATE public.prep_weekly_digest_deliveries SET status = 'failed', error = repeat('x', 1001) " +
            "WHERE parent_id = $1::uuid",
          [PARENT_B]
        )
      );
      expect(hugeError.error?.code).toBe("23514");

      const bounded = await withPrincipal("service", (_sql, probe) =>
        probe(
          "UPDATE public.prep_weekly_digest_deliveries SET status = 'failed', error = repeat('x', 1000) " +
            "WHERE parent_id = $1::uuid RETURNING status, length(error) AS error_length",
          [PARENT_B]
        )
      );
      expect(bounded.error).toBeNull();
      expect(bounded.rows[0]).toMatchObject({ status: "failed", error_length: 1000 });
    });
  });
});
