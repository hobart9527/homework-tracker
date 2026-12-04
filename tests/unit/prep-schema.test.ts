/**
 * Static structure checks on the Prep Studio migrations (071, 072, 073) and on
 * the hand-written types that mirror them in src/lib/supabase/types.ts.
 *
 * They read the migration text, so they prove what it says, not what the
 * database does. Column defaults, CHECK constraints and uniqueness are executed
 * for real by tests/integration/prep-rls.test.ts, which needs TEST_DATABASE_URL
 * and is UNVERIFIABLE without one. These checks run everywhere and keep the
 * shape honest in between.
 *
 * Claimed scenarios: SCEN-ACT-01, SCEN-READ-01, SCEN-READ-02.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

const core = read("supabase/migrations/071_prep_studio_core_tables.sql");
const profiles = read("supabase/migrations/072_reading_exam_profiles.sql");
const completion = read("supabase/migrations/073_prep_session_completion.sql");
const databaseTypes = read("src/lib/supabase/types.ts");

/** Drops comments, so the rollback notes at the top of a file never count as live SQL. */
const stripSqlComments = (sql: string) =>
  sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");

/** Comment-free SQL on one line with single spaces and no space just inside parentheses. */
const flat = (sql: string) =>
  stripSqlComments(sql).replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();

/** Index of the parenthesis that closes the one at `openIndex`. */
function closingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && (depth -= 1) === 0) return index;
  }
  throw new Error("unbalanced parentheses");
}

/** Column definitions of a `CREATE TABLE IF NOT EXISTS` body, in file order. */
function tableColumns(sql: string, table: string): Map<string, string> {
  const text = flat(sql);
  const opened = text.indexOf(`CREATE TABLE IF NOT EXISTS public.${table} (`);
  if (opened === -1) throw new Error(`${table} is not created`);
  const openParen = text.indexOf("(", opened);
  const body = text.slice(openParen + 1, closingParen(text, openParen));

  const definitions: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of body) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      definitions.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) definitions.push(current.trim());

  const columns = new Map<string, string>();
  for (const definition of definitions) {
    const match = /^(\w+)\s+(.+)$/.exec(definition);
    if (!match || /^(?:UNIQUE|PRIMARY KEY|CHECK|CONSTRAINT)$/.test(match[1])) continue;
    columns.set(match[1], match[2]);
  }
  return columns;
}

/** Named CHECK constraints of a migration: name to definition. */
function checkConstraints(sql: string): Map<string, string> {
  const text = flat(sql);
  const constraints = new Map<string, string>();
  for (const match of text.matchAll(/ADD CONSTRAINT (\w+) CHECK/g)) {
    const openParen = text.indexOf("(", match.index + match[0].length - 1);
    constraints.set(match[1], text.slice(match.index + match[0].length - 5, closingParen(text, openParen) + 1));
  }
  return constraints;
}

/** The string literals of the first `IN (...)` in a CHECK definition. */
function enumValues(definition: string): string[] {
  const list = /IN \(([^)]*)\)/.exec(definition)?.[1];
  if (!list) throw new Error(`no IN list in ${definition}`);
  return list.split(",").map((value) => value.trim().replace(/^'|'$/g, ""));
}

/** One table of the generated Database type: its Row, Insert and Update property names. */
function typeProperties(source: string, table: string, shape: "Row" | "Insert" | "Update"): string[] {
  const opened = source.indexOf(`      ${table}: {`);
  if (opened === -1) throw new Error(`${table} is missing from Database["public"]["Tables"]`);
  const shapeStart = source.indexOf(`${shape}: {`, opened);
  const shapeEnd = source.indexOf("\n        }", shapeStart);
  return [...source.slice(shapeStart, shapeEnd).matchAll(/^\s{10}(\w+)(\?)?:/gm)].map((match) => match[1]);
}

/** Argument names of one function in the generated Database type. */
function typeArguments(source: string, name: string): string[] {
  const opened = source.indexOf(`      ${name}: {`);
  if (opened === -1) throw new Error(`${name} is missing from Database["public"]["Functions"]`);
  const argsStart = source.indexOf("Args: {", opened) + "Args: {".length;
  const argsEnd = source.indexOf("}", argsStart);
  return [...source.slice(argsStart, argsEnd).matchAll(/(\w+):/g)].map((match) => match[1]);
}

/** The TypeScript type of one column in a table's Row shape. */
function rowPropertyType(source: string, table: string, column: string): string {
  const opened = source.indexOf(`      ${table}: {`);
  if (opened === -1) throw new Error(`${table} is missing from Database["public"]["Tables"]`);
  const row = source.slice(opened, source.indexOf("Insert: {", opened));
  const line = row.split("\n").find((candidate) => candidate.trimStart().startsWith(`${column}:`));
  if (!line) throw new Error(`${table}.Row is missing ${column}`);
  return line.slice(line.indexOf(":") + 1).trim();
}

/** Parameter names of one `CREATE OR REPLACE FUNCTION`, comments removed. */
function sqlParameters(sql: string, name: string): string[] {
  const text = flat(sql);
  const opened = text.indexOf(`FUNCTION public.${name}(`);
  if (opened === -1) throw new Error(`function ${name} is not defined`);
  const list = text.slice(opened + `FUNCTION public.${name}(`.length, text.indexOf(")", opened));
  return list.split(",").map((parameter) => parameter.trim().split(/\s+/)[0]);
}

const sorted = (values: string[]) => [...values].sort();

const BRIEF_COLUMNS: Record<string, string[]> = {
  prep_vocab_cards: [
    "id", "child_id", "word", "language", "phonetic", "definition_en", "definition_zh", "roots_affixes",
    "synonyms", "antonyms", "vocab_tier", "source_article_id", "context_sentence", "srs_state", "created_at",
  ],
  prep_verbal_items: [
    "id", "source_type", "item_type", "difficulty_level", "stem", "bridge_type", "bridge_sentence", "options",
    "correct_answer", "explanation", "vocab_tier", "status", "parent_id", "created_at",
  ],
  prep_sessions: [
    "id", "child_id", "session_mode", "prep_track", "started_at", "completed_at", "duration_seconds",
    "items_completed", "checkin_status", "check_in_id",
  ],
  prep_item_attempts: [
    "id", "session_id", "child_id", "domain", "item_ref_id", "selected_answer", "is_correct", "action_state",
    "time_spent_ms", "created_at",
  ],
  prep_mistakes: [
    "id", "child_id", "domain", "item_ref_id", "custom_snapshot", "root_cause", "status", "next_review_at",
    "review_streak", "source", "created_at",
  ],
};
const PREP_DOMAINS = ["verbal_synonym", "verbal_analogy", "reading"];

describe("children: per-child Prep activation and pacing quotas", () => {
  const checks = checkConstraints(core);

  it.each([
    ["prep_enabled", "BOOLEAN NOT NULL DEFAULT false"],
    ["prep_tracks", "TEXT[] NOT NULL DEFAULT '{}'::text[]"],
    ["prep_daily_minutes", "INTEGER NOT NULL DEFAULT 30"],
    ["prep_weekend_minutes", "INTEGER"],
  ])("adds %s additively with IF NOT EXISTS", (column, definition) => {
    expect(flat(core)).toContain(`ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
  });

  it("SCEN-ACT-01: a child created without Prep fields starts disabled with no tracks and 30 minutes", () => {
    // Column defaults answer the scenario: every row that predates 071 and every
    // new row gets these values without a backfill.
    expect(flat(core)).toContain("ADD COLUMN IF NOT EXISTS prep_enabled BOOLEAN NOT NULL DEFAULT false");
    expect(flat(core)).toContain("ADD COLUMN IF NOT EXISTS prep_tracks TEXT[] NOT NULL DEFAULT '{}'::text[]");
    expect(flat(core)).toContain("ADD COLUMN IF NOT EXISTS prep_daily_minutes INTEGER NOT NULL DEFAULT 30");
    // The weekend Section Block is optional.
    expect(flat(core)).toContain("ADD COLUMN IF NOT EXISTS prep_weekend_minutes INTEGER;");
  });

  it("restricts tracks to a subset of ssat and toefl", () => {
    expect(checks.get("children_prep_tracks_check")).toBe("CHECK (prep_tracks <@ ARRAY['ssat', 'toefl']::text[])");
  });

  it("keeps the weekday target in 30-35 and the weekend target in 40-60 or NULL", () => {
    expect(checks.get("children_prep_daily_minutes_check")).toBe("CHECK (prep_daily_minutes BETWEEN 30 AND 35)");
    expect(checks.get("children_prep_weekend_minutes_check")).toBe(
      "CHECK (prep_weekend_minutes IS NULL OR prep_weekend_minutes BETWEEN 40 AND 60)"
    );
  });
});

describe("prep_* tables follow the data model", () => {
  it.each(Object.entries(BRIEF_COLUMNS))("%s has exactly the modeled columns", (table, expected) => {
    expect([...tableColumns(core, table).keys()]).toEqual(expected);
  });

  it.each([
    ["prep_vocab_cards", "child_id", "UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE"],
    ["prep_vocab_cards", "word", "TEXT NOT NULL"],
    ["prep_verbal_items", "options", "JSONB NOT NULL"],
    ["prep_verbal_items", "correct_answer", "TEXT NOT NULL"],
    ["prep_verbal_items", "parent_id", "UUID REFERENCES auth.users(id) ON DELETE CASCADE"],
    ["prep_sessions", "started_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"],
    ["prep_sessions", "completed_at", "TIMESTAMPTZ"],
    ["prep_sessions", "duration_seconds", "INTEGER"],
    ["prep_sessions", "check_in_id", "UUID REFERENCES public.check_ins(id) ON DELETE SET NULL"],
    ["prep_item_attempts", "session_id", "UUID NOT NULL REFERENCES public.prep_sessions(id) ON DELETE CASCADE"],
    ["prep_item_attempts", "selected_answer", "TEXT"],
    ["prep_item_attempts", "is_correct", "BOOLEAN NOT NULL DEFAULT false"],
    ["prep_item_attempts", "item_ref_id", "UUID NOT NULL"],
    ["prep_mistakes", "item_ref_id", "UUID"],
    ["prep_mistakes", "custom_snapshot", "JSONB"],
    ["prep_mistakes", "root_cause", "TEXT NOT NULL DEFAULT 'unclassified'"],
    ["prep_mistakes", "status", "TEXT NOT NULL DEFAULT 'active'"],
    ["prep_mistakes", "next_review_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"],
  ] as const)("%s.%s has the modeled definition", (table, column, expected) => {
    expect(tableColumns(core, table).get(column)).toBe(expected);
  });

  it("keeps item_ref_id polymorphic: no foreign key on attempts or mistakes", () => {
    expect(tableColumns(core, "prep_item_attempts").get("item_ref_id")).not.toContain("REFERENCES");
    expect(tableColumns(core, "prep_mistakes").get("item_ref_id")).not.toContain("REFERENCES");
  });

  it.each([
    ["prep_vocab_cards", "language", ["en"]],
    ["prep_vocab_cards", "vocab_tier", ["tier_1", "tier_2", "tier_3"]],
    ["prep_verbal_items", "source_type", ["ai_generated", "lexicon_derived", "parent_imported"]],
    ["prep_verbal_items", "item_type", ["synonym", "analogy"]],
    ["prep_verbal_items", "difficulty_level", ["ssat_middle", "ssat_upper"]],
    ["prep_verbal_items", "vocab_tier", ["tier_2", "tier_3"]],
    ["prep_verbal_items", "status", ["draft", "published", "archived"]],
    ["prep_sessions", "session_mode", ["daily_mix", "section_block"]],
    ["prep_sessions", "prep_track", ["ssat", "toefl", "mixed"]],
    ["prep_sessions", "checkin_status", ["created", "deduped", "skipped", "failed"]],
    ["prep_item_attempts", "domain", PREP_DOMAINS],
    ["prep_item_attempts", "action_state", ["answered", "skipped", "flagged_guess"]],
    ["prep_mistakes", "domain", PREP_DOMAINS],
    ["prep_mistakes", "root_cause", ["unknown_vocab", "bridge_misread", "inference_gap", "careless", "pacing_timeout", "unclassified"]],
    ["prep_mistakes", "status", ["active", "mastered"]],
    ["prep_mistakes", "source", ["auto_drill", "photo_ocr", "csv_import"]],
  ])("%s.%s accepts only the modeled values", (table, column, values) => {
    const definition = checkConstraints(core).get(`${table}_${column}_check`);
    expect(definition, `${table}_${column}_check`).toBeDefined();
    expect(enumValues(definition!)).toEqual(values);
  });

  it("requires a verbal item to carry its options as a JSON array", () => {
    expect(checkConstraints(core).get("prep_verbal_items_options_check")).toBe("CHECK (jsonb_typeof(options) = 'array')");
  });

  it("requires a mistake to name an item or carry a snapshot", () => {
    expect(checkConstraints(core).get("prep_mistakes_item_or_snapshot_check")).toBe(
      "CHECK (item_ref_id IS NOT NULL OR custom_snapshot IS NOT NULL)"
    );
  });

  it("defaults new verbal items to draft so nothing reaches a child by accident", () => {
    expect(tableColumns(core, "prep_verbal_items").get("status")).toBe("TEXT NOT NULL DEFAULT 'draft'");
  });
});

describe("SRS state mirrors the SrsState contract", () => {
  const srsState = tableColumns(core, "prep_vocab_cards").get("srs_state") ?? "";

  it("starts a new card at revision 0, due immediately", () => {
    for (const key of ["schemaVersion", "revision", "intervalDays", "ease", "reps", "lapses", "dueAt", "lastReviewedAt"]) {
      expect(srsState, key).toContain(`'${key}'`);
    }
    expect(srsState).toContain("'schemaVersion', 1");
    expect(srsState).toContain("'revision', 0");
    expect(srsState).toContain("'lastReviewedAt', NULL");
    expect(srsState).toMatch(/'dueAt', to_char\(now\(\) AT TIME ZONE 'UTC'/);
  });

  it("requires every stored state to carry the full frozen shape", () => {
    expect(checkConstraints(core).get("prep_vocab_cards_srs_state_check")).toBe(
      "CHECK (public.prep_srs_state_problem(srs_state) IS NULL)"
    );
    expect(core).toContain("RETURN 'schemaVersion'");
    expect(core).toContain("ARRAY['revision', 'intervalDays', 'ease', 'reps', 'lapses']");
    expect(core).toContain("RETURN 'dueAt'");
    expect(core).toContain("RETURN 'lastReviewedAt'");
  });

});

describe("Uniqueness and lookup indexes", () => {
  const sql = flat(core);

  it("holds one vocabulary card per child and word", () => {
    expect(sql).toContain("created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(child_id, word)");
  });

  it("holds one attempt per session, domain and item", () => {
    expect(sql).toContain("created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(session_id, domain, item_ref_id)");
  });

  it("holds one automatic Mistake Vault entry per child, domain and item", () => {
    expect(sql).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_prep_mistakes_child_domain_item ON public.prep_mistakes (child_id, domain, item_ref_id) WHERE item_ref_id IS NOT NULL"
    );
  });

  it.each([
    "idx_prep_vocab_cards_child_due ON public.prep_vocab_cards (child_id, ((srs_state ->> 'dueAt')))",
    "idx_prep_verbal_items_published ON public.prep_verbal_items (item_type, difficulty_level) WHERE status = 'published'",
    "idx_prep_verbal_items_parent ON public.prep_verbal_items (parent_id) WHERE parent_id IS NOT NULL",
    "idx_prep_sessions_child_started ON public.prep_sessions (child_id, started_at DESC)",
    "idx_prep_item_attempts_child_domain ON public.prep_item_attempts (child_id, domain)",
    "idx_prep_mistakes_due_review ON public.prep_mistakes (child_id, next_review_at) WHERE status = 'active'",
  ])("creates %s", (definition) => {
    expect(sql).toContain(`CREATE INDEX IF NOT EXISTS ${definition}`);
  });
});

describe("Prep routines keep their signatures", () => {
  it.each([
    ["prep_save_vocab_card", "p_child_id uuid, p_word text, p_payload jsonb", core],
    ["prep_start_session", "p_child_id uuid, p_session_mode text, p_prep_track text", core],
    ["prep_reclassify_mistake", "p_mistake_id uuid, p_root_cause text, p_status text", core],
    ["prep_import_mistakes", "p_child_id uuid, p_items jsonb, p_source text", core],
    ["complete_prep_session", "p_session_id uuid, p_child_id uuid, p_duration_seconds integer, p_answers jsonb, p_vocab_updates jsonb", completion],
  ] as const)("defines %s(%s) returning jsonb", (name, parameterList, sql) => {
    const text = flat(sql);
    const opened = text.indexOf(`FUNCTION public.${name}(`);
    expect(opened, name).toBeGreaterThan(-1);
    // The signature up to RETURNS; 073 carries comments inside the parameter list.
    const signature = text.slice(opened, text.toLowerCase().indexOf(" returns ", opened));
    expect(signature).toBe(`FUNCTION public.${name}(${parameterList})`);
  });
});

describe("072 reading exam profiles", () => {
  const checks = checkConstraints(profiles);

  it("SCEN-READ-01: every existing article reads as general_ib after the migration", () => {
    // NOT NULL with a default backfills existing rows; no data rewrite runs.
    expect(flat(profiles)).toContain(
      "ALTER TABLE public.reading_articles ADD COLUMN IF NOT EXISTS passage_profile TEXT NOT NULL DEFAULT 'general_ib'"
    );
  });

  it("SCEN-READ-02: a Passage Profile outside the three values is rejected", () => {
    expect(checks.get("reading_articles_passage_profile_check")).toBe(
      "CHECK (passage_profile IN ('general_ib', 'ssat_passage', 'toefl_passage'))"
    );
  });

  it("adds an optional vocabulary tier focus for tier_2 or tier_3", () => {
    expect(flat(profiles)).toContain("ADD COLUMN IF NOT EXISTS vocab_tier_focus TEXT");
    expect(checks.get("reading_articles_vocab_tier_focus_check")).toBe(
      "CHECK (vocab_tier_focus IS NULL OR vocab_tier_focus IN ('tier_2', 'tier_3'))"
    );
  });

  it("adds a nullable evidence_span that must be a JSON object", () => {
    expect(flat(profiles)).toContain("ADD COLUMN IF NOT EXISTS evidence_span JSONB");
    expect(checks.get("reading_questions_evidence_span_check")).toBe("CHECK (evidence_span IS NULL OR jsonb_typeof(evidence_span) = 'object')");
  });

  it("extends question_type with the five exam types and keeps the seven existing ones", () => {
    const types = enumValues(checks.get("reading_questions_question_type_check") ?? "");
    expect(sorted(types)).toEqual(
      sorted([
        "main_idea", "detail", "inference", "vocabulary", "sequence", "evaluate", "synthesize",
        "tone_attitude", "literary_device", "insert_text", "negative_factual", "prose_summary",
      ])
    );
    // Replaces the 067 constraint in place, which is what makes the file re-runnable.
    expect(flat(profiles).indexOf("DROP CONSTRAINT IF EXISTS reading_questions_question_type_check")).toBeLessThan(
      flat(profiles).indexOf("ADD CONSTRAINT reading_questions_question_type_check")
    );
  });

  it("stays general_ib neutral: no policy or data change on the reading tables", () => {
    const sql = flat(profiles);
    expect(sql).not.toMatch(/\b(?:CREATE|ALTER|DROP) POLICY\b/);
    expect(sql).not.toMatch(/\b(?:DELETE FROM|UPDATE \w+ SET|TRUNCATE|DROP TABLE|DROP COLUMN)\b/);
    expect(flat(profiles)).toContain("CREATE INDEX IF NOT EXISTS idx_reading_articles_exam_profile ON public.reading_articles (passage_profile, status) WHERE passage_profile <> 'general_ib'");
  });
});

describe("src/lib/supabase/types.ts mirrors the migrations", () => {
  // The Prep tables, plus the three existing tables that gained a column.
  const MODEL: Array<[table: string, migration: string, columns: string[]]> = [
    ...Object.keys(BRIEF_COLUMNS).map((table) => [table, core, []] as const),
    ["children", core, ["prep_daily_minutes", "prep_enabled", "prep_tracks", "prep_weekend_minutes"]],
    ["reading_articles", profiles, ["passage_profile", "vocab_tier_focus"]],
    ["reading_questions", profiles, ["evidence_span"]],
  ];

  /** `ALTER TABLE ... ADD COLUMN IF NOT EXISTS <column> <definition>` for one added column. */
  function addedColumn(sql: string, column: string): string {
    const statement = flat(sql)
      .split("ADD COLUMN IF NOT EXISTS ")
      .find((part) => part.startsWith(`${column} `));
    if (!statement) throw new Error(`${column} is not added`);
    return statement.slice(column.length + 1).split(";")[0].trim().replace(/,\s*$/, "").replace(/,$/, "");
  }

  /** NOT NULL, explicitly or through PRIMARY KEY, and without a default. */
  const isRequired = (definition: string) =>
    (/\bNOT NULL\b/.test(definition) || /PRIMARY KEY/.test(definition)) && !/\bDEFAULT\b/.test(definition);

  /** Column name to SQL definition for the Prep columns of one table. */
  function modeledColumns(table: string, migration: string, added: string[]): Array<[column: string, definition: string]> {
    const base = added.length > 0
      ? added.map((column) => [column, addedColumn(migration, column)] as const)
      : [...tableColumns(migration, table)];
    // PREP5-1 added the graded review snapshot columns in the completion migration.
    if (table === "prep_item_attempts") {
      return [...base, ...["explanation_snapshot", "sequence"].map((column) => [column, addedColumn(completion, column)] as const)];
    }
    return base;
  }

  it.each(Object.keys(BRIEF_COLUMNS))("%s Row, Insert and Update list exactly the SQL columns", (table) => {
    const columns = sorted(modeledColumns(table, core, []).map(([column]) => column));
    expect(sorted(typeProperties(databaseTypes, table, "Row"))).toEqual(columns);
    expect(sorted(typeProperties(databaseTypes, table, "Insert"))).toEqual(columns);
    expect(sorted(typeProperties(databaseTypes, table, "Update"))).toEqual(columns);
  });

  it.each(MODEL.map(([table]) => table))("%s Insert requires exactly the NOT NULL columns without a default", (table) => {
    const [, migration, added] = MODEL.find(([name]) => name === table)!;
    const scoped = modeledColumns(table, migration, added);
    const requiredInSql = scoped
      .filter(([, definition]) => isRequired(definition))
      .map(([column]) => column);
    const insert = databaseTypes.slice(
      databaseTypes.indexOf(`      ${table}: {`),
      databaseTypes.indexOf("Update: {", databaseTypes.indexOf(`      ${table}: {`))
    );
    const requiredInTypes = [...insert.slice(insert.indexOf("Insert: {")).matchAll(/^\s{10}(\w+):/gm)].map((match) => match[1]);
    // An existing table is only checked for the columns this change added.
    const scope = new Set(scoped.map(([column]) => column));
    expect(sorted(requiredInTypes.filter((column) => scope.has(column)))).toEqual(sorted(requiredInSql));
  });

  it.each(MODEL.map(([table]) => table))("%s Row is nullable exactly where the SQL column is nullable", (table) => {
    const [, migration, added] = MODEL.find(([name]) => name === table)!;
    const columns = modeledColumns(table, migration, added);
    expect(columns.length).toBeGreaterThan(0);
    for (const [column, definition] of columns) {
      const nullable = !/\bNOT NULL\b|PRIMARY KEY/.test(definition);
      expect(rowPropertyType(databaseTypes, table, column).includes("| null"), `${table}.${column}`).toBe(nullable);
    }
  });

  it("declares the five routines with the SQL parameter names", () => {
    for (const [sql, name] of [
      [core, "prep_save_vocab_card"],
      [core, "prep_start_session"],
      [core, "prep_reclassify_mistake"],
      [core, "prep_import_mistakes"],
      [completion, "complete_prep_session"],
    ] as const) {
      expect(typeArguments(databaseTypes, name), name).toEqual(sqlParameters(sql, name));
    }
  });
});
