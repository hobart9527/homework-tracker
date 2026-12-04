/**
 * Static checks on the Prep Studio migrations (071, 073).
 *
 * These parse the migration text and hold it to the security contract: RLS on
 * every Prep table, ownership-bound policies, revoked table and routine
 * privileges, the protected-column trigger, and re-runnable DDL. They run
 * everywhere, but they only prove what the text says. Whether the database
 * actually enforces it is proven by tests/integration/prep-rls.test.ts, which
 * needs TEST_DATABASE_URL and is UNVERIFIABLE without one.
 *
 * SCEN-ACT-10 (child cannot update Prep columns) and SCEN-SESS-18 (client
 * cannot invoke the completion routine) are the claimed scenarios here.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const migrationsDir = resolve(process.cwd(), "supabase/migrations");
const readMigration = (file: string) => readFileSync(resolve(migrationsDir, file), "utf8");

const core = readMigration("071_prep_studio_core_tables.sql");
const profiles = readMigration("072_reading_exam_profiles.sql");
const completion = readMigration("073_prep_session_completion.sql");
const quantitative = readMigration("074_quantitative_studio.sql");
const listening = readMigration("075_toefl_listening_lab.sql");
const writing = readMigration("076_ssat_writing.sql");
const prepMigrations = [
  ["071", core],
  ["072", profiles],
  ["073", completion],
  ["074", quantitative],
  ["075", listening],
  ["076", writing],
] as const;

const CHILD_OWNED_TABLES = ["prep_vocab_cards", "prep_sessions", "prep_item_attempts", "prep_mistakes"];
const PREP_TABLES = [...CHILD_OWNED_TABLES, "prep_verbal_items"];

// The forms every existing child and parent policy in this schema uses.
const CHILD_OWNER = "child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)";
const PARENT_OWNER =
  "child_id IN (SELECT id FROM public.children WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id))";
const SERVICE_ROLE = "auth.role() = 'service_role'";

/** Drops comments, so the rollback notes at the top of a file never count as live SQL. */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

const normalize = (text: string) => text.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();

/** Text inside the balanced parentheses that follow `keyword` in `text`. */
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

/** Everything from `CREATE POLICY` up to the terminating semicolon. */
function policyStatement(text: string, start: number): string {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && depth > 0) depth -= 1;
    if (text[index] === ";" && depth === 0) return text.slice(start, index);
  }
  return text.slice(start);
}

type Policy = { name: string; table: string; command: string; using: string; withCheck: string; guarded: boolean };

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
      // Re-runnable only inside a DO block that swallows duplicate_object.
      guarded:
        text.lastIndexOf("DO $$", match.index) !== -1 &&
        blockEnd !== -1 &&
        /EXCEPTION WHEN duplicate_object/.test(text.slice(match.index, blockEnd)),
    });
  }
  return policies;
}

type Routine = { name: string; arguments: string; flags: string; body: string };

/** Header flags and body of one `CREATE OR REPLACE FUNCTION`, comments removed. */
function parseRoutine(sql: string, name: string): Routine {
  const text = stripSqlComments(sql);
  const opened = text.indexOf(`FUNCTION public.${name}(`);
  if (opened === -1) throw new Error(`function ${name} is not defined`);
  const bodyStart = text.indexOf("AS $$", opened);
  const bodyEnd = text.indexOf("$$", bodyStart + 4);
  const header = normalize(text.slice(opened, bodyStart));
  const returns = /\)\s+RETURNS\s+/i.exec(header);
  if (!returns) throw new Error(`function ${name} has no RETURNS clause`);
  return {
    name,
    arguments: header.slice(header.indexOf("(") + 1, returns.index).trim(),
    flags: header.slice(returns.index).replace(/^\)\s*/, "").replace(/\s*AS$/, "").toLowerCase(),
    body: text.slice(bodyStart + 4, bodyEnd),
  };
}

/** Policies whose predicate lets every row through. */
function unconditionalPolicies(sql: string): string[] {
  return parsePolicies(sql)
    .filter((policy) =>
      [policy.using, policy.withCheck].some(
        (predicate) => predicate !== "" && /^(?:true|false|1|0|1\s*=\s*1)$/i.test(predicate)
      )
    )
    .map((policy) => `${policy.table}.${policy.name}`);
}

/** DDL in the three migrations that would fail or duplicate on a second run. */
function nonIdempotentStatements(sql: string): string[] {
  const text = stripSqlComments(sql);
  const problems: string[] = [];
  for (const match of text.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)(\w+)/g)) {
    problems.push(`index ${match[1]} lacks IF NOT EXISTS`);
  }
  for (const match of text.matchAll(/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(\w+)/g)) {
    problems.push(`table ${match[1]} lacks IF NOT EXISTS`);
  }
  for (const policy of parsePolicies(sql)) {
    if (!policy.guarded) problems.push(`policy ${policy.name} has no duplicate_object guard`);
  }
  // A named CHECK needs either a guard or a matching DROP CONSTRAINT IF EXISTS.
  for (const match of text.matchAll(/ADD CONSTRAINT (\w+)/g)) {
    const blockEnd = text.indexOf("END $$", match.index);
    const guarded =
      text.lastIndexOf("DO $$", match.index) !== -1 &&
      blockEnd !== -1 &&
      /EXCEPTION WHEN duplicate_object/.test(text.slice(match.index, blockEnd));
    const dropped = new RegExp(`DROP CONSTRAINT IF EXISTS ${match[1]}\\b`).test(text);
    if (!guarded && !dropped) problems.push(`constraint ${match[1]} is neither guarded nor dropped first`);
  }
  for (const match of text.matchAll(/\bCREATE\s+(?:OR REPLACE\s+)?FUNCTION\s+(?:public\.)?(\w+)/g)) {
    if (!match[0].includes("OR REPLACE")) problems.push(`function ${match[1]} is not CREATE OR REPLACE`);
  }
  for (const match of text.matchAll(/\bCREATE TRIGGER (\w+)/g)) {
    if (!new RegExp(`DROP TRIGGER IF EXISTS ${match[1]}\\b`).test(text)) problems.push(`trigger ${match[1]} is not dropped first`);
  }
  for (const match of text.matchAll(/\bALTER TABLE (?:public\.)?(\w+)\s+ADD COLUMN (?!IF NOT EXISTS)(\w+)/g)) {
    problems.push(`column ${match[1]}.${match[2]} lacks IF NOT EXISTS`);
  }
  // Data or schema destruction at migration level. Statements inside a routine
  // body are runtime behavior, not part of applying the migration.
  const outsideRoutines = text.replace(/AS\s+\$\$[\s\S]*?\$\$/g, "AS $$$$");
  for (const match of outsideRoutines.matchAll(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM)\b/g)) {
    problems.push(`destructive statement ${match[1]}`);
  }
  return problems;
}

const grantsOn = (sql: string, object: `FUNCTION ${string}` | `TABLE ${string}`) =>
  stripSqlComments(sql)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(?:GRANT|REVOKE)\b/.test(line) && line.includes(` ${object} `));

describe("Prep tables enable row-level security", () => {
  it.each(PREP_TABLES)("enables RLS on %s", (table) => {
    expect(core).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
  });

  it("enables RLS in the same migration that creates the tables", () => {
    for (const table of PREP_TABLES) {
      expect(core.indexOf(`CREATE TABLE IF NOT EXISTS public.${table} (`)).toBeLessThan(
        core.indexOf(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`)
      );
    }
  });
});

describe("Child-owned Prep tables are read-only to clients", () => {
  const policies = parsePolicies(core);

  it.each(CHILD_OWNED_TABLES)("gives %s exactly one child, one parent and one service-role policy", (table) => {
    const own = policies.filter((policy) => policy.table === table);
    expect(own.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Child"],
      ["SELECT", "Parent"],
      ["ALL", "Service"],
    ]);
    for (const policy of own) expect(policy.guarded).toBe(true);
  });

  it.each(CHILD_OWNED_TABLES)("binds the %s SELECT policies to row ownership", (table) => {
    const selects = policies.filter((policy) => policy.table === table && policy.command === "SELECT");
    expect(selects.map((policy) => policy.using)).toEqual([CHILD_OWNER, PARENT_OWNER]);
    // Every predicate names the caller and the owning child.
    for (const policy of selects) {
      expect(policy.using).toContain("auth.uid()");
      expect(policy.using).toContain("child_id");
      expect(policy.withCheck).toBe("");
    }
  });

  it.each(CHILD_OWNED_TABLES)("lets only the service role write %s", (table) => {
    const writers = policies.filter((policy) => policy.table === table && ["ALL", "UPDATE", "INSERT", "DELETE"].includes(policy.command));
    expect(writers).toHaveLength(1);
    expect(writers[0]).toMatchObject({ command: "ALL", using: SERVICE_ROLE, withCheck: SERVICE_ROLE });
  });

  it("revokes client DML on the child-owned tables and grants SELECT to authenticated only", () => {
    for (const table of CHILD_OWNED_TABLES) {
      expect(grantsOn(core, `TABLE public.${table}`)).toEqual([
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`,
        `GRANT SELECT ON TABLE public.${table} TO authenticated;`,
      ]);
    }
  });

  it("keeps anon out of every Prep table", () => {
    const anonGrants = [...stripSqlComments(core).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm)].map((match) => match[0]);
    expect(anonGrants).toEqual([]);
    for (const table of PREP_TABLES) expect(core).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`);
  });
});

describe("Prep verbal items are curriculum", () => {
  const policies = parsePolicies(core).filter((policy) => policy.table === "prep_verbal_items");

  it("shows a child published global items and published items from their own household", () => {
    const child = policies.find((policy) => policy.command === "SELECT" && policy.name.startsWith("Child"));
    expect(child?.using).toBe(
      normalize(`status = 'published' AND (parent_id IS NULL OR parent_id IN (
        SELECT parent_id FROM public.children WHERE id = auth.uid()))`)
    );
  });

  it("lets a parent write only private items they own as a parent account", () => {
    const parent = policies.filter((policy) => ["ALL", "UPDATE", "INSERT", "DELETE"].includes(policy.command) && !policy.name.startsWith("Service"));
    expect(parent).toHaveLength(1);
    expect(parent[0]).toMatchObject({
      command: "ALL",
      using: "parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)",
      withCheck: "parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)",
    });
    // A parent must be able to read their own drafts, which the child policy hides.
    expect(policies.filter((policy) => policy.command === "ALL")).toHaveLength(2);
  });

  it("grants column-level SELECT that excludes answer keys and explanations, plus parent DML", () => {
    const grants = grantsOn(core, "TABLE public.prep_verbal_items");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_verbal_items FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, source_type, item_type, difficulty_level, stem, bridge_type, bridge_sentence, options, vocab_tier, status, parent_id, created_at) ON TABLE public.prep_verbal_items TO authenticated;",
      "GRANT INSERT, UPDATE, DELETE ON TABLE public.prep_verbal_items TO authenticated;",
    ]);
    // The column list is the whole point: a table-wide SELECT would expose
    // correct_answer and explanation to every authenticated caller.
    const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
    expect(selectGrant).not.toContain("correct_answer");
    expect(selectGrant).not.toContain("explanation");
    expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
  });

  it("every client-side read of prep_verbal_items selects only granted columns", () => {
    // Route code runs as the authenticated role: a select that names
    // correct_answer or explanation (explicitly or via *) is a grant error
    // waiting to happen and would bypass /api/prep/verbal's safe projection.
    const routeFiles = ["src/app/api/prep/verbal/route.ts", "src/app/api/prep/daily-mix/route.ts"];
    const granted = new Set([
      "id", "source_type", "item_type", "difficulty_level", "stem",
      "bridge_type", "bridge_sentence", "options", "vocab_tier", "status",
      "parent_id", "created_at",
    ]);
    for (const file of routeFiles) {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      for (const match of source.matchAll(/from\("prep_verbal_items"\)\s*\.select\("([^"]+)"/g)) {
        const columns = match[1].split(",").map((column) => column.trim());
        expect(columns.length, `${file} must project columns, not *`).toBeGreaterThan(0);
        for (const column of columns) {
          expect(granted.has(column), `${file} selects ungranted column ${column}`).toBe(true);
        }
      }
    }
  });
});

describe("No Prep policy is unconditional", () => {
  it("gives every Prep policy a predicate", () => {
    const policies = parsePolicies(core).filter((policy) => PREP_TABLES.includes(policy.table));
    expect(policies).toHaveLength(15);
    for (const policy of policies) {
      expect(policy.using, policy.name).not.toBe("");
      expect(policy.using, policy.name).not.toMatch(/^(?:true|1|1\s*=\s*1)$/i);
      if (["ALL", "UPDATE", "INSERT"].includes(policy.command)) {
        expect(policy.withCheck, policy.name).not.toBe("");
        expect(policy.withCheck, policy.name).not.toMatch(/^(?:true|1|1\s*=\s*1)$/i);
      }
    }
    expect(unconditionalPolicies(core)).toEqual([]);
  });

  // The checker above must itself fail on a permissive policy, or it proves nothing.
  it.each([
    ['USING (true)', 'CREATE POLICY "open" ON public.prep_t FOR SELECT USING (true);'],
    ['USING (1=1)', 'CREATE POLICY "open" ON public.prep_t FOR SELECT USING (1 = 1);'],
    ['USING (1)', 'CREATE POLICY "open" ON public.prep_t FOR SELECT USING ( 1 );'],
    ['WITH CHECK (true)', 'CREATE POLICY "open" ON public.prep_t FOR INSERT WITH CHECK (true);'],
  ])("detects a permissive policy written as %s", (_label, sql) => {
    expect(unconditionalPolicies(sql)).toEqual(["prep_t.open"]);
  });

  it("accepts a policy bound to the caller", () => {
    expect(unconditionalPolicies(`CREATE POLICY "own" ON public.prep_t FOR SELECT USING (${CHILD_OWNER});`)).toEqual([]);
  });
});

describe("Session completion is server-only (SCEN-SESS-18)", () => {
  const signature = "complete_prep_session(uuid, uuid, integer, jsonb, jsonb)";

  it("revokes execute from authenticated and anon and grants it to service_role", () => {
    // The two frozen statements from design.md, verbatim.
    expect(completion).toContain(`REVOKE EXECUTE ON FUNCTION ${signature} FROM authenticated, anon;`);
    expect(completion).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO service_role;`);
  });

  it("closes the PUBLIC default as well", () => {
    expect(completion).toContain(`REVOKE EXECUTE ON FUNCTION public.${signature} FROM PUBLIC;`);
    const clientGrants = [...stripSqlComments(completion).matchAll(/GRANT EXECUTE ON FUNCTION [\w.]*complete_prep_session\([^)]*\) TO ([^;]+);/g)]
      .map((match) => match[1]);
    expect(clientGrants).toEqual(["service_role"]);
  });

  it("is a pinned SECURITY DEFINER routine", () => {
    expect(parseRoutine(completion, "complete_prep_session").flags).toBe("returns jsonb language plpgsql security definer set search_path = public");
  });
});

describe("Checked RPCs authorize inside the routine", () => {
  const SIGNATURES: Record<string, string> = {
    prep_save_vocab_card: "uuid, text, jsonb",
    prep_start_session: "uuid, text, text",
    prep_reclassify_mistake: "uuid, text, text",
    prep_import_mistakes: "uuid, jsonb, text",
  };

  it.each(Object.entries(SIGNATURES))("grants %s to authenticated only", (name, argumentTypes) => {
    expect(grantsOn(core, `FUNCTION public.${name}(${argumentTypes})`)).toEqual([
      `REVOKE ALL ON FUNCTION public.${name}(${argumentTypes}) FROM PUBLIC, anon;`,
      `GRANT EXECUTE ON FUNCTION public.${name}(${argumentTypes}) TO authenticated;`,
    ]);
  });

  it.each([...Object.keys(SIGNATURES), "complete_prep_session"])("makes %s a SECURITY DEFINER routine with a pinned search_path", (name) => {
    const routine = parseRoutine(name === "complete_prep_session" ? completion : core, name);
    expect(routine.flags).toContain("security definer");
    expect(routine.flags).toContain("set search_path = public");
    // Every table reference inside a definer routine is schema-qualified, so a
    // caller cannot shadow one through the search path.
    // INTO is excluded: `RETURNING ... INTO variable` names a plpgsql variable.
    const unqualified = [
      // `IS DISTINCT FROM x` and `DO UPDATE SET` are not table references.
      ...routine.body.matchAll(/\b(?:(?<!DISTINCT\s)FROM|JOIN|(?<!DO\s)UPDATE)\s+(?!public\.|auth\.)(\w+)(?!\w|\()/g),
      ...routine.body.matchAll(/INSERT\s+INTO\s+(?!public\.)(\w+)/g),
    ].map((match) => match[1]);
    expect(unqualified, name).toEqual([]);
  });

  it("restricts prep_save_vocab_card and prep_start_session to the owning child", () => {
    for (const name of ["prep_save_vocab_card", "prep_start_session"]) {
      const { body } = parseRoutine(core, name);
      expect(body, name).toContain("auth.uid() IS DISTINCT FROM p_child_id");
      expect(body, name).toContain("PREP_FORBIDDEN");
      // A rejection raises before any write.
      expect(body.indexOf("PREP_FORBIDDEN")).toBeLessThan(body.indexOf("INSERT INTO public."));
    }
  });

  it("lets a parent reclassify the root cause but rejects a parent status change", () => {
    const { body } = parseRoutine(core, "prep_reclassify_mistake");
    expect(body).toContain("m.child_id = auth.uid()");
    expect(body).toContain("c.parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)");
    expect(body).toContain("only the owning child can change review status");
    expect(body.indexOf("only the owning child can change review status")).toBeLessThan(body.indexOf("UPDATE public.prep_mistakes"));
    // Only the two classification fields are writable; review scheduling is not.
    const setClause = body.slice(body.indexOf("SET root_cause"), body.indexOf("WHERE m.id"));
    expect(setClause).not.toMatch(/next_review_at|review_streak|item_ref_id|custom_snapshot/);
  });

  it("restricts prep_import_mistakes to a parent of the household", () => {
    const { body } = parseRoutine(core, "prep_import_mistakes");
    expect(body).toContain("c.parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)");
    expect(body).toContain("PREP_FORBIDDEN");
    expect(body.indexOf("PREP_FORBIDDEN")).toBeLessThan(body.indexOf("FOR v_index IN"));
  });

  it("never lets a vocabulary save write the schedule", () => {
    const { body } = parseRoutine(core, "prep_save_vocab_card");
    const update = body.slice(body.indexOf("ON CONFLICT (child_id, word) DO UPDATE"), body.indexOf("RETURNING * INTO"));
    expect(update).not.toContain("srs_state");
    expect(body).toContain("IF p_payload ? 'srsState'");
  });
});

describe("Complete_prep_session is the server-authoritative grader", () => {
  const { body, arguments: args } = parseRoutine(completion, "complete_prep_session");
  const frozenArguments =
    "p_session_id uuid, p_child_id uuid, p_duration_seconds integer, p_answers jsonb, p_vocab_updates jsonb";

  it("keeps the frozen signature", () => {
    expect(args).toBe(frozenArguments);
  });

  it("checks the session owner and locks the session before reading completion", () => {
    expect(body).toContain("v_session.child_id <> p_child_id");
    expect(body).toContain("PREP_SESSION_FORBIDDEN");
    expect(body.indexOf("FOR UPDATE")).toBeLessThan(body.indexOf("v_session.completed_at IS NULL"));
  });

  it("grades from stored keys and never reads a client-claimed result", () => {
    expect(body).toContain("q.correct_answer INTO v_key");
    expect(body).toContain("i.correct_answer INTO v_key");
    expect(body).toContain("v_selected = v_key");
    for (const field of ["isCorrect", "is_correct", "isCorrect".toLowerCase()]) expect(body, field).not.toContain(`'${field}'`);
    expect(body).toContain("ON CONFLICT (session_id, domain, item_ref_id) DO NOTHING");
  });

  it("only grades published, domain-matched items", () => {
    expect(body).toContain("JOIN public.reading_articles a ON a.id = q.article_id");
    expect(body).toContain("a.status = 'published'");
    expect(body).toContain("i.status = 'published'");
    expect(body).toContain("WHEN v_domain = 'verbal_synonym' THEN 'synonym'");
    expect(body).toContain("ELSE 'analogy'");
  });

  it("requires the full frozen SRS shape before updating a card", () => {
    expect(body).toContain("public.prep_srs_state_problem(v_update -> 'nextState')");
    expect(body).toContain("nextState.% is missing or has the wrong type");
    expect(body).toContain("expectedRevision must be a non-negative integer");
  });

  it("applies an SRS transition only at the expected revision and raises on a stale one", () => {
    expect(body).toContain("(c.srs_state ->> 'revision')::numeric = v_expected");
    expect(body).toContain("jsonb_build_object('revision', v_expected + 1)");
    expect(body).toContain("RAISE EXCEPTION 'PREP_SRS_CONFLICT:%', v_card_id");
    // Card ownership is checked in the same statement as the revision.
    expect(body).toContain("c.child_id = p_child_id");
  });
});

describe("Children Prep columns are parent-managed (SCEN-ACT-10)", () => {
  const columns = "prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes";

  it("raises when the child writes their own row", () => {
    const { body } = parseRoutine(core, "reject_child_prep_config_update");
    expect(body).toContain("IF auth.uid() = OLD.id THEN");
    expect(body).toContain("PREP_CONFIG_FORBIDDEN");
    expect(body).toContain("ERRCODE = '42501'");
    expect(body).toContain("RETURN NEW");
  });

  it("binds the trigger to the four Prep columns of children", () => {
    expect(core).toContain(`BEFORE UPDATE OF ${columns}`);
    expect(core).toContain("ON public.children");
    expect(core).toContain("EXECUTE FUNCTION public.reject_child_prep_config_update();");
  });
});

describe("Migrations are re-runnable", () => {
  it.each(prepMigrations)("has only idempotent DDL in %s", (_file, sql) => {
    expect(nonIdempotentStatements(sql)).toEqual([]);
  });

  // As above: the checker must reject each non-idempotent shape it claims to catch.
  it.each([
    ["unguarded policy", 'CREATE POLICY "p" ON public.t FOR SELECT USING (true);'],
    ["guarded policy with another exception", 'DO $$ BEGIN CREATE POLICY "p" ON public.t FOR SELECT USING (auth.uid() = id); EXCEPTION WHEN others THEN NULL; END $$;'],
    ["index without IF NOT EXISTS", "CREATE INDEX idx_t ON public.t (a);"],
    ["table without IF NOT EXISTS", "CREATE TABLE public.t (id uuid);"],
    ["constraint neither guarded nor dropped", "ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (a > 0);"],
    ["function without OR REPLACE", "CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN END; $$;"],
    ["trigger not dropped first", "CREATE TRIGGER trg AFTER UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION public.f();"],
    ["column without IF NOT EXISTS", "ALTER TABLE public.t ADD COLUMN a text;"],
    ["data deletion outside a comment", "DELETE FROM public.t WHERE a = 1;"],
  ])("detects %s", (_label, sql) => {
    expect(nonIdempotentStatements(sql).length).toBeGreaterThan(0);
  });

  it("accepts the guarded shapes the migrations use", () => {
    const ok = [
      "CREATE TABLE IF NOT EXISTS public.t (id uuid);",
      "CREATE INDEX IF NOT EXISTS idx_t ON public.t (a);",
      'DO $$ BEGIN CREATE POLICY "p" ON public.t FOR SELECT USING (auth.uid() = id); EXCEPTION WHEN duplicate_object THEN NULL; END $$;',
      "DO $$ BEGIN ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (a > 0); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
      "ALTER TABLE public.t DROP CONSTRAINT IF EXISTS t_check; ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (a > 0);",
      "DROP TRIGGER IF EXISTS trg ON public.t; CREATE TRIGGER trg AFTER UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION public.f();",
      "ALTER TABLE public.t ADD COLUMN IF NOT EXISTS a text;",
      "-- DROP TABLE IF EXISTS public.t; (rollback note)",
    ].join("\n");
    expect(nonIdempotentStatements(ok)).toEqual([]);
  });

  it("returns the nine result keys of the frozen contract", () => {
    const { body } = parseRoutine(completion, "complete_prep_session");
    // A key is a quoted word followed by a comma or the closing parenthesis.
    const keys = [...body.slice(body.lastIndexOf("jsonb_build_object(")).matchAll(/'(\w+)'\s*[,)]/g)].map((match) => match[1]);
    expect(keys).toEqual(["status", "sessionId", "rawScore", "netScore", "correct", "incorrect", "skipped", "attempts", "vocabApplied"]);
  });
});

// ---------------------------------------------------------------------------
// 074: quantitative items and grading (SCEN-QS-05, QS-07, QS-13)
// ---------------------------------------------------------------------------

describe("Quantitative items are curriculum with protected keys (074)", () => {
  const policies = parsePolicies(quantitative).filter(
    (policy) => policy.table === "prep_quantitative_items"
  );

  it("enables RLS and exposes only published rows to authenticated callers", () => {
    expect(quantitative).toContain(
      "ALTER TABLE public.prep_quantitative_items ENABLE ROW LEVEL SECURITY;"
    );
    expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Authenticated"],
      ["ALL", "Service"],
    ]);
    const published = policies.find((policy) => policy.command === "SELECT");
    expect(published?.using).toBe("status = 'published'");
    expect(published?.guarded).toBe(true);
    expect(unconditionalPolicies(quantitative)).toEqual([]);
  });

  it("grants safe columns only, with no client write path", () => {
    const grants = grantsOn(quantitative, "TABLE public.prep_quantitative_items");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_quantitative_items FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, template_id, domain, difficulty, stem, options, status, created_at) ON TABLE public.prep_quantitative_items TO authenticated;",
    ]);
    const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
    expect(selectGrant).not.toContain("correct_answer");
    expect(selectGrant).not.toContain("explanation");
    // trap_types is aligned with options and null marks the correct option.
    expect(selectGrant).not.toContain("trap_types");
    expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
    // SCEN-QS-07: no INSERT / UPDATE / DELETE grant exists for any client role.
    expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
  });

  it("keeps anon out of the quantitative table", () => {
    expect(quantitative).toContain(
      "REVOKE ALL ON TABLE public.prep_quantitative_items FROM PUBLIC, anon, authenticated;"
    );
    const anonGrants = [...stripSqlComments(quantitative).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm)].map(
      (match) => match[0]
    );
    expect(anonGrants).toEqual([]);
  });

  it("accepts the quantitative attempt and mistake domains", () => {
    for (const table of ["prep_item_attempts", "prep_mistakes"]) {
      expect(quantitative).toContain(
        `ALTER TABLE public.${table}\n  DROP CONSTRAINT IF EXISTS ${table}_domain_check;`
      );
      expect(quantitative).toContain(
        `CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'));`
      );
    }
  });

  it("grades quantitative from the stored published item key (SCEN-QS-13)", () => {
    const { body, flags } = parseRoutine(quantitative, "complete_prep_session");
    expect(flags).toBe(
      "returns jsonb language plpgsql security definer set search_path = public"
    );
    expect(body).toContain("'reading', 'quantitative'");
    expect(body).toContain("FROM public.prep_quantitative_items i");
    expect(body).toContain("i.status = 'published'");
    expect(body).toContain("i.correct_answer INTO v_key");
    expect(body).toContain("i.explanation FROM public.prep_quantitative_items");
    expect(body).toContain("v_selected = v_key");
    // A missing, unpublished, or wrong-domain reference raises before writing.
    expect(body).toContain("PREP_ITEM_NOT_FOUND");
  });

  it("keeps the quantitative item table re-runnable and additive", () => {
    expect(nonIdempotentStatements(quantitative)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 075: listening curriculum and grading (SCEN-LIST-05, 06, 07, 13, 21)
// ---------------------------------------------------------------------------

describe("Listening curriculum protects transcripts and keys (075)", () => {
  describe("prep_listening_lectures", () => {
    const policies = parsePolicies(listening).filter(
      (policy) => policy.table === "prep_listening_lectures"
    );

    it("enables RLS and exposes only published rows to authenticated callers", () => {
      expect(listening).toContain(
        "ALTER TABLE public.prep_listening_lectures ENABLE ROW LEVEL SECURITY;"
      );
      expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
        ["SELECT", "Authenticated"],
        ["ALL", "Service"],
      ]);
      const published = policies.find((policy) => policy.command === "SELECT");
      expect(published?.using).toBe("status = 'published'");
      expect(published?.guarded).toBe(true);
      expect(unconditionalPolicies(listening)).toEqual([]);
    });

    it("grants safe columns only and never the transcript", () => {
      const grants = grantsOn(listening, "TABLE public.prep_listening_lectures");
      expect(grants).toEqual([
        "REVOKE ALL ON TABLE public.prep_listening_lectures FROM PUBLIC, anon, authenticated;",
        "GRANT SELECT (id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at) ON TABLE public.prep_listening_lectures TO authenticated;",
      ]);
      const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
      expect(selectGrant).not.toContain("script");
      expect(selectGrant).not.toContain("audio_path");
      expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
      expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
    });
  });

  describe("prep_listening_questions", () => {
    const policies = parsePolicies(listening).filter(
      (policy) => policy.table === "prep_listening_questions"
    );

    it("enables RLS and binds reads to published parent lectures", () => {
      expect(listening).toContain(
        "ALTER TABLE public.prep_listening_questions ENABLE ROW LEVEL SECURITY;"
      );
      expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
        ["SELECT", "Authenticated"],
        ["ALL", "Service"],
      ]);
      const published = policies.find((policy) => policy.command === "SELECT");
      expect(published?.using).toBe(
        normalize(
          "lecture_id IN (SELECT id FROM public.prep_listening_lectures WHERE status = 'published')"
        )
      );
      expect(published?.guarded).toBe(true);
    });

    it("grants safe columns only and never the answer key or explanation", () => {
      const grants = grantsOn(listening, "TABLE public.prep_listening_questions");
      expect(grants).toEqual([
        "REVOKE ALL ON TABLE public.prep_listening_questions FROM PUBLIC, anon, authenticated;",
        "GRANT SELECT (id, lecture_id, sequence, question_type, stem, options) ON TABLE public.prep_listening_questions TO authenticated;",
      ]);
      const selectGrant = grants.find((line) => line.startsWith("GRANT SELECT")) ?? "";
      expect(selectGrant).not.toContain("correct_answer");
      expect(selectGrant).not.toContain("explanation");
      expect(selectGrant).not.toMatch(/^GRANT SELECT ON/);
      expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
    });
  });

  it("keeps anon out of both listening tables", () => {
    const anonGrants = [
      ...stripSqlComments(listening).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm),
    ].map((match) => match[0]);
    expect(anonGrants).toEqual([]);
  });

  it("accepts the listening attempt and mistake domains", () => {
    for (const table of ["prep_item_attempts", "prep_mistakes"]) {
      expect(listening).toContain(
        `ALTER TABLE public.${table}\n  DROP CONSTRAINT IF EXISTS ${table}_domain_check;`
      );
      expect(listening).toContain(
        "CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening'));"
      );
    }
  });

  it("grades listening from the stored published question key (SCEN-LIST-13/21)", () => {
    const { body, flags } = parseRoutine(listening, "complete_prep_session");
    expect(flags).toBe("returns jsonb language plpgsql security definer set search_path = public");
    expect(body).toContain("'reading', 'quantitative', 'listening'");
    expect(body).toContain("FROM public.prep_listening_questions q");
    expect(body).toContain("JOIN public.prep_listening_lectures l ON l.id = q.lecture_id");
    expect(body).toContain("l.status = 'published'");
    expect(body).toContain("q.correct_answer INTO v_key");
    expect(body).toContain("q.explanation FROM public.prep_listening_questions");
    expect(body).toContain("PREP_ITEM_NOT_FOUND");
  });

  it("accepts the preparing claim state while reads stay published-only", () => {
    expect(listening).toContain(
      "CHECK (status IN ('draft', 'preparing', 'published', 'audio_unavailable'))"
    );
    expect(listening).toContain(
      "DROP CONSTRAINT IF EXISTS prep_listening_lectures_status_check"
    );
    // The authenticated read policy still names only published rows.
    const published = parsePolicies(listening).find(
      (policy) =>
        policy.table === "prep_listening_lectures" && policy.command === "SELECT"
    );
    expect(published?.using).toBe("status = 'published'");
  });

  it("seeds lectures and questions idempotently with fixed ids", () => {
    expect(listening).toContain("ON CONFLICT DO NOTHING");
    expect(listening).toContain("'0f000000-0000-4000-8000-000000000001'");
    expect(listening).toContain("'0f000000-0000-4000-8000-000000000011'");
    expect(nonIdempotentStatements(listening)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 076: SSAT writing prompts and private submissions (SCEN-WRITE-01, 03)
// ---------------------------------------------------------------------------

describe("SSAT writing prompts are a published-only catalog (076)", () => {
  const policies = parsePolicies(writing).filter(
    (policy) => policy.table === "prep_writing_prompts"
  );

  it("enables RLS and exposes only published rows to authenticated callers", () => {
    expect(writing).toContain(
      "ALTER TABLE public.prep_writing_prompts ENABLE ROW LEVEL SECURITY;"
    );
    expect(policies.map((policy) => [policy.command, policy.name.split(" ")[0]])).toEqual([
      ["SELECT", "Authenticated"],
      ["ALL", "Service"],
    ]);
    const published = policies.find((policy) => policy.command === "SELECT");
    expect(published?.using).toBe("status = 'published'");
    expect(published?.guarded).toBe(true);
    expect(unconditionalPolicies(writing)).toEqual([]);
  });

  it("grants the prompt columns to authenticated callers and no write path", () => {
    const grants = grantsOn(writing, "TABLE public.prep_writing_prompts");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_writing_prompts FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, slug, genre, title, prompt, status, created_at) ON TABLE public.prep_writing_prompts TO authenticated;",
    ]);
    expect(grants.some((line) => /^GRANT (INSERT|UPDATE|DELETE)/.test(line))).toBe(false);
  });

  it("seeds three published prompts with fixed ids", () => {
    const promptIds = [
      ...writing.matchAll(/'(0e000000-0000-4000-8000-00000000000[1-3])'/g),
    ].map((match) => match[1]);
    expect([...new Set(promptIds)]).toHaveLength(3);
    expect(writing).toContain("ON CONFLICT DO NOTHING");
    expect((writing.match(/'published'/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});

describe("SSAT writing submissions are private and server-graded (076)", () => {
  const policies = parsePolicies(writing).filter(
    (policy) => policy.table === "prep_writing_submissions"
  );

  it("enables RLS in the creating migration", () => {
    expect(writing).toContain(
      "ALTER TABLE public.prep_writing_submissions ENABLE ROW LEVEL SECURITY;"
    );
    expect(writing.indexOf("CREATE TABLE IF NOT EXISTS public.prep_writing_submissions (")).toBeLessThan(
      writing.indexOf("ALTER TABLE public.prep_writing_submissions ENABLE ROW LEVEL SECURITY;")
    );
  });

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
    expect(unconditionalPolicies(writing)).toEqual([]);
  });

  it("never grants a client UPDATE or DELETE, so grading columns stay server-owned", () => {
    const grants = grantsOn(writing, "TABLE public.prep_writing_submissions");
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_writing_submissions FROM PUBLIC, anon, authenticated;",
      "GRANT SELECT (id, child_id, prompt_id, essay, word_count, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_writing_submissions TO authenticated;",
      "GRANT INSERT (child_id, prompt_id, essay, word_count, duration_seconds) ON TABLE public.prep_writing_submissions TO authenticated;",
    ]);
    expect(grants.some((line) => /^GRANT (UPDATE|DELETE)/.test(line))).toBe(false);
    // The INSERT grant must not let a client claim a status or a score.
    const insertGrant = grants.find((line) => line.startsWith("GRANT INSERT")) ?? "";
    for (const column of ["status", "rubric", "feedback", "graded_at"]) {
      expect(insertGrant, column).not.toContain(column);
    }
  });

  it("keeps anon out of both writing tables", () => {
    const anonGrants = [
      ...stripSqlComments(writing).matchAll(/^GRANT .*\bTO\b.*\banon\b.*$/gm),
    ].map((match) => match[0]);
    expect(anonGrants).toEqual([]);
  });

  it("stores a rubric only with a graded status", () => {
    expect(writing).toContain("CHECK (status IN ('grading', 'graded', 'grading_unavailable', 'grading_failed'))");
    expect(writing).toContain("status = 'graded' AND rubric IS NOT NULL AND feedback IS NOT NULL AND graded_at IS NOT NULL");
    expect(writing).toContain("status <> 'graded' AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL");
    // The 25-minute limit plus 60 seconds of grace is a database cap too.
    expect(writing).toContain("duration_seconds >= 0 AND duration_seconds <= 1560");
    expect(writing).toContain("char_length(essay) > 0 AND char_length(essay) <= 12000");
  });

  it("is re-runnable and additive", () => {
    expect(nonIdempotentStatements(writing)).toEqual([]);
  });
});
