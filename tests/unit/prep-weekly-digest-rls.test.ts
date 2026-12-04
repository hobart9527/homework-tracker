import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Ledger privacy (SCEN-DIG-10/11). Static checks on migration 079: the
 * delivery table enables RLS, every client privilege is revoked, the only
 * policy admits the service role, and the schema cannot hold a digest body.
 * The live database denial is proven by tests/integration/prep-rls.test.ts,
 * which is UNVERIFIABLE without TEST_DATABASE_URL.
 */

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/079_prep_weekly_digest.sql"),
  "utf8"
);

/** Drops comments so rollback notes never count as live SQL. */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

const sql = stripSqlComments(migration);
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

describe("prep_weekly_digest_deliveries is a service-role-only ledger (SCEN-DIG-10)", () => {
  it("creates the table with the frozen columns and a per-parent/week unique key", () => {
    expect(sql).toContain(
      "CREATE TABLE IF NOT EXISTS public.prep_weekly_digest_deliveries ("
    );
    for (const column of [
      "id UUID PRIMARY KEY",
      "parent_id UUID NOT NULL REFERENCES public.parents(id) ON DELETE CASCADE",
      "week_start DATE NOT NULL",
      "status TEXT NOT NULL DEFAULT 'sending'",
      "sent_at TIMESTAMPTZ",
      "error TEXT",
      "created_at TIMESTAMPTZ NOT NULL DEFAULT now()",
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT now()",
    ]) {
      expect(normalize(sql)).toContain(normalize(column));
    }
    expect(normalize(sql)).toContain(
      "UNIQUE (parent_id, week_start)"
    );
  });

  it("accepts only the four frozen statuses", () => {
    expect(normalize(sql)).toContain(
      "CHECK (status IN ('sending', 'sent', 'skipped', 'failed'))"
    );
  });

  it("bounds a stored error to 1000 characters", () => {
    expect(normalize(sql)).toContain(
      "CHECK (error IS NULL OR char_length(error) <= 1000)"
    );
  });

  it("enables RLS in the creating migration", () => {
    expect(sql.indexOf("CREATE TABLE IF NOT EXISTS public.prep_weekly_digest_deliveries (")).toBeLessThan(
      sql.indexOf("ALTER TABLE public.prep_weekly_digest_deliveries ENABLE ROW LEVEL SECURITY;")
    );
    expect(sql).toContain(
      "ALTER TABLE public.prep_weekly_digest_deliveries ENABLE ROW LEVEL SECURITY;"
    );
  });

  it("revokes every client privilege and grants nothing back", () => {
    const grants = sql
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^(?:GRANT|REVOKE)\b/.test(line) && line.includes("prep_weekly_digest_deliveries"));
    expect(grants).toEqual([
      "REVOKE ALL ON TABLE public.prep_weekly_digest_deliveries FROM PUBLIC, anon, authenticated;",
    ]);
  });

  it("admits only the service role through one guarded policy", () => {
    const policies = [...sql.matchAll(/CREATE POLICY "([^"]+)"\s+ON\s+([\w.]+)\s+FOR\s+(\w+)/g)];
    expect(policies).toHaveLength(1);
    const [name, table, command] = [policies[0][1], policies[0][2], policies[0][3]];
    expect(name).toBe("Service role full access on prep weekly digest deliveries");
    expect(table).toBe("public.prep_weekly_digest_deliveries");
    expect(command).toBe("ALL");

    const statement = sql.slice(policies[0].index);
    expect(normalize(statement)).toContain(
      "USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role')"
    );
    // The policy is re-runnable on a second apply.
    const blockEnd = sql.indexOf("END $$", policies[0].index);
    expect(sql.slice(policies[0].index, blockEnd)).toMatch(/EXCEPTION WHEN duplicate_object/);
  });

  it("never grants anon or authenticated a role in a GRANT line", () => {
    const clientGrants = [...sql.matchAll(/^GRANT .*\bTO\b.*\b(?:anon|authenticated)\b.*$/gm)];
    expect(clientGrants).toEqual([]);
  });
});

describe("the ledger cannot store a digest body (SCEN-DIG-11)", () => {
  it("has no column for a message, essay, transcript or answer key", () => {
    const tableStart = sql.indexOf("CREATE TABLE IF NOT EXISTS public.prep_weekly_digest_deliveries (");
    const tableEnd = sql.indexOf(");", tableStart);
    const definition = sql.slice(tableStart, tableEnd);
    const columns = [...definition.matchAll(/^\s*([a-z_]+)\s+(?:UUID|DATE|TEXT|TIMESTAMPTZ)\b/gim)].map(
      (match) => match[1].toLowerCase()
    );
    expect(columns).toEqual([
      "id",
      "parent_id",
      "week_start",
      "status",
      "sent_at",
      "error",
      "created_at",
      "updated_at",
    ]);
    for (const forbidden of ["message", "body", "essay", "transcript", "answer", "prompt"]) {
      expect(columns, forbidden).not.toContain(forbidden);
    }
  });
});

describe("migration 079 is re-runnable", () => {
  it("uses guarded DDL and no destructive live statement", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS");
    expect(sql).toContain("EXCEPTION WHEN duplicate_object");
    expect(sql).not.toMatch(/\bDROP TABLE\b/);
    expect(sql).not.toMatch(/\bTRUNCATE\b/);
    expect(sql).not.toMatch(/\bDELETE FROM\b/);
  });
});
