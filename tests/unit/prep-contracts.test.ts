/**
 * Checks src/lib/prep/contracts.ts, the protocol the Prep backend packets
 * (PREP-2, PREP-3) consume.
 *
 * The contract is types only, so its behavior is what the TypeScript compiler
 * accepts. These tests run the compiler on small probe programs: an exact
 * equality against the frozen block in design.md, the payload types of the
 * checked RPCs, valid and invalid usage, and that the module compiles to
 * nothing at runtime. `expectTypeOf` alone would not do, because the frozen
 * Verify command runs vitest without type checking.
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const contractsPath = resolve(root, "src/lib/prep/contracts.ts");
const contractsSource = readFileSync(contractsPath, "utf8");

/**
 * The frozen contract lives in the design of the change that last extended it.
 * Changes move to `openspec/changes/archive/` when shipped, so search active
 * changes first (newest contract), then archived changes newest-first.
 */
function latestDesignSource(): string {
  const changesRoot = resolve(root, "openspec/changes");
  const active = readdirSync(changesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "archive")
    .map((entry) => resolve(changesRoot, entry.name, "design.md"));
  const archived = readdirSync(resolve(changesRoot, "archive"))
    .sort()
    .reverse()
    .map((name) => resolve(changesRoot, "archive", name, "design.md"));
  for (const candidate of [...active, ...archived]) {
    if (existsSync(candidate) && readFileSync(candidate, "utf8").includes("type PrepDomain =")) {
      return readFileSync(candidate, "utf8");
    }
  }
  throw new Error("no design.md carries the frozen TypeScript contract");
}

const designSource = latestDesignSource();

/** Virtual files: compiled, never written to disk. */
const probePath = resolve(root, "src/lib/prep/__contracts_probe__.ts");
const designPath = resolve(root, "src/lib/prep/__design_contract__.ts");

/** The frozen TypeScript contract from design.md, turned into a module of exported types. */
function frozenDesignContract(): string {
  const block = /```ts\r?\n(type PrepDomain =[\s\S]*?)```/.exec(designSource)?.[1];
  if (!block) throw new Error("design.md no longer carries the frozen TypeScript contract");
  return block.replace(/\btype\s+(\w+)\s*=/g, "export type $1 =");
}

type Diagnostic = { message: string; file: string; line: number };

function compile(files: Record<string, string>): Diagnostic[] {
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true, incremental: false, types: [] };
  const host = ts.createCompilerHost(options, true);
  const readSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  // Module resolution asks fileExists and readFile before it asks for a source file.
  host.fileExists = (fileName) => resolve(fileName) in files || fileExists(fileName);
  host.readFile = (fileName) => files[resolve(fileName)] ?? readFile(fileName);
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
    resolve(fileName) in files
      ? ts.createSourceFile(fileName, files[resolve(fileName)], languageVersionOrOptions, true)
      : readSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram({ rootNames: Object.keys(files), options, host });
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    file: diagnostic.file ? resolve(diagnostic.file.fileName) : "",
    line: diagnostic.file && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 : 0,
  }));
}

const PRELUDE = `
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
`;

const SRS_STATE = `{ schemaVersion: 1, revision: number, intervalDays: number, ease: number, reps: number, lapses: number, dueAt: string; lastReviewedAt: string | null }`;

function exportedTypeNames(): string[] {
  const file = ts.createSourceFile(contractsPath, contractsSource, ts.ScriptTarget.Latest, true);
  return file.statements
    .filter((statement) => (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Export) !== 0)
    .map((statement) => (ts.isTypeAliasDeclaration(statement) ? `type ${statement.name.text}` : `value ${(statement as ts.Statement).getText(file)}`));
}

describe("contracts.ts exports the frozen protocol", () => {
  it("is a types-only module: every export is a type alias", () => {
    const names = exportedTypeNames();
    expect(names.filter((name) => name.startsWith("value "))).toEqual([]);
    expect(names.map((name) => name.replace(/^type /, ""))).toEqual([
      // Frozen protocol.
      "PrepDomain",
      "PrepActionState",
      "SrsState",
      "CompletePrepSessionInput",
      "CompletePrepSessionResult",
      // Checked RPC payloads (clarification of the "mutations via checked RPCs" decision).
      "PrepVocabTier",
      "VocabCardPayload",
      "MistakeRootCause",
      "MistakeStatus",
      "MistakeImportItem",
      "MistakeImportResult",
      "PrepSessionMode",
      "PrepSessionTrack",
      "StartPrepSessionInput",
      "StartPrepSessionResult",
    ]);
  });

  it("matches the frozen TypeScript contract in design.md exactly", () => {
    const probe = `${PRELUDE}
import * as C from "@/lib/prep/contracts";
import * as D from "@/lib/prep/__design_contract__";
export type F1 = Expect<Equal<C.PrepDomain, D.PrepDomain>>;
export type F2 = Expect<Equal<C.PrepActionState, D.PrepActionState>>;
export type F3 = Expect<Equal<C.SrsState, D.SrsState>>;
export type F4 = Expect<Equal<C.CompletePrepSessionInput, D.CompletePrepSessionInput>>;
export type F5 = Expect<Equal<C.CompletePrepSessionResult, D.CompletePrepSessionResult>>;
`;
    expect(compile({ [probePath]: probe, [designPath]: frozenDesignContract() })).toEqual([]);
  });

  // Otherwise the equality probe above could pass without comparing anything.
  it("does report a frozen type that drifted", () => {
    const probe = `${PRELUDE}
import * as C from "@/lib/prep/contracts";
import * as D from "@/lib/prep/__design_contract__";
export type F3 = Expect<Equal<C.SrsState, Omit<D.SrsState, "revision">>>;
`;
    const diagnostics = compile({ [probePath]: probe, [designPath]: frozenDesignContract() });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("does not satisfy the constraint 'true'");
  });
});

describe("checked RPC payload types", () => {
  it("describe the four routines in migrations 071", () => {
    const probe = `${PRELUDE}
import * as C from "@/lib/prep/contracts";
import type { Json, Tables } from "@/lib/supabase/types";
export type A1 = Expect<Equal<C.PrepVocabTier, "tier_1" | "tier_2" | "tier_3">>;
export type A2 = Expect<Equal<C.VocabCardPayload, { phonetic?: string | null; definitionEn?: string | null; definitionZh?: string | null; rootsAffixes?: Json | null; synonyms?: string[] | null; antonyms?: string[] | null; vocabTier?: C.PrepVocabTier; sourceArticleId?: string | null; contextSentence?: string | null }>>;
export type A3 = Expect<Equal<C.MistakeRootCause, "unknown_vocab" | "bridge_misread" | "inference_gap" | "careless" | "pacing_timeout" | "unclassified">>;
export type A4 = Expect<Equal<C.MistakeStatus, "active" | "mastered">>;
export type A5 = Expect<Equal<C.MistakeImportItem, { domain: C.PrepDomain; customSnapshot: Record<string, Json>; rootCause?: C.MistakeRootCause }>>;
export type A6 = Expect<Equal<C.MistakeImportResult, { inserted: number; errors: Array<{ index: number; reason: string }> }>>;
export type A7 = Expect<Equal<C.PrepSessionMode, "daily_mix" | "section_block">>;
export type A8 = Expect<Equal<C.PrepSessionTrack, "ssat" | "toefl" | "mixed">>;
export type A9 = Expect<Equal<C.StartPrepSessionInput, { childId: string; sessionMode: C.PrepSessionMode; prepTrack: C.PrepSessionTrack }>>;
// The routine returns the stored row, so its result is the generated prep_sessions Row.
export type A10 = Expect<Equal<C.StartPrepSessionResult, Tables<"prep_sessions">>>;
`;
    expect(compile({ [probePath]: probe })).toEqual([]);
  });
});

describe("the protocol accepts its valid payloads", () => {
  it("compiles a completion request, a vocabulary save and a session start", () => {
    const probe = `${PRELUDE}
import * as C from "@/lib/prep/contracts";
const state: C.SrsState = { schemaVersion: 1, revision: 4, intervalDays: 3, ease: 2.6, reps: 1, lapses: 0, dueAt: "2026-12-05T00:00:00Z", lastReviewedAt: null };
const request: C.CompletePrepSessionInput = {
  sessionId: "s", childId: "c", durationSeconds: 600,
  answers: [
    { itemRefId: "i", domain: "verbal_synonym", selectedAnswer: "brave", actionState: "answered", timeSpentMs: 12000 },
    { itemRefId: "q", domain: "reading", selectedAnswer: null, actionState: "skipped", timeSpentMs: 0 },
    { itemRefId: "a", domain: "verbal_analogy", selectedAnswer: "x", actionState: "flagged_guess", timeSpentMs: 20000 },
  ],
  vocabUpdates: [{ cardId: "v", expectedRevision: 3, nextState: state }],
};
const result: C.CompletePrepSessionResult = { status: "completed", sessionId: "s", rawScore: 1, netScore: 0.75, correct: 1, incorrect: 1, skipped: 1, attempts: 3, vocabApplied: 1, items: [{ itemRefId: "i", domain: "verbal_synonym", isCorrect: true, actionState: "answered", explanation: null }] };
const payload: C.VocabCardPayload = { definitionEn: "able to recover", rootsAffixes: { roots: ["re-"] }, synonyms: ["tough"], vocabTier: "tier_2" };
const item: C.MistakeImportItem = { domain: "reading", customSnapshot: { stem: "Why did the author…", options: ["A", "B"] } };
const imported: C.MistakeImportResult = { inserted: 1, errors: [{ index: 0, reason: "customSnapshot must be a JSON object" }] };
const start: C.StartPrepSessionInput = { childId: "c", sessionMode: "section_block", prepTrack: "mixed" };
export const usage = [request, result, payload, item, imported, start].length;
`;
    expect(compile({ [probePath]: probe })).toEqual([]);
  });
});

describe("the protocol rejects everything outside it", () => {
  const DECLARATIONS = `
import * as C from "@/lib/prep/contracts";
const answer: C.CompletePrepSessionInput["answers"][number] = { itemRefId: "i", domain: "verbal_synonym", selectedAnswer: "brave", actionState: "answered", timeSpentMs: 12000 };
const state: C.SrsState = { schemaVersion: 1, revision: 4, intervalDays: 3, ease: 2.6, reps: 1, lapses: 0, dueAt: "2026-12-05T00:00:00Z", lastReviewedAt: null };
const input: C.CompletePrepSessionInput = { sessionId: "s", childId: "c", durationSeconds: 600, answers: [answer], vocabUpdates: [] };
const result: C.CompletePrepSessionResult = { status: "completed", sessionId: "s", rawScore: 2, netScore: 1.5, correct: 2, incorrect: 2, skipped: 1, attempts: 5, vocabApplied: 1, items: [{ itemRefId: "i", domain: "verbal_synonym", isCorrect: false, actionState: "answered", explanation: null }] };
`;

  const REJECTED = `
const r1: C.CompletePrepSessionResult = { ...result, status: "pending" }; // @rejects unknown completion status
const r2: C.CompletePrepSessionResult = { ...result, netScore: "7.00" }; // @rejects a score is a number
const r3: C.CompletePrepSessionResult = { status: "completed", sessionId: "s", netScore: 1, correct: 1, incorrect: 0, skipped: 0, attempts: 1, vocabApplied: 0 }; // @rejects rawScore is required
const s1: C.SrsState = { ...state, schemaVersion: 2 }; // @rejects only schemaVersion 1 is stored
const s2: C.SrsState = { ...state, revision: "4" }; // @rejects the revision is numeric
const s3: C.SrsState = { ...state, lastReviewedAt: undefined }; // @rejects null, not undefined
const i1: C.CompletePrepSessionInput = { ...input, answers: [{ ...answer, domain: "math" }] }; // @rejects math is not a Phase 1 domain
const i2: C.CompletePrepSessionInput = { ...input, answers: [{ ...answer, actionState: "guessed" }] }; // @rejects unknown action state
const i3: C.CompletePrepSessionInput = { ...input, answers: [{ ...answer, timeSpentMs: "12000" }] }; // @rejects time is a number
const i4: C.CompletePrepSessionInput = { ...input, vocabUpdates: [{ cardId: "v", expectedRevision: "0", nextState: state }] }; // @rejects the expected revision is numeric
const i5: C.CompletePrepSessionInput = { ...input, answers: [{ ...answer, isCorrect: true }] }; // @rejects the client never claims correctness
const v1: C.VocabCardPayload = { vocabTier: "tier_9" }; // @rejects unknown vocabulary tier
const v2: C.VocabCardPayload = { srsState: state }; // @rejects a save never carries the schedule
const m1: C.MistakeImportItem = { domain: "reading" }; // @rejects an import carries its snapshot
const m2: C.MistakeImportItem = { domain: "reading", customSnapshot: { q: 1 }, rootCause: "lazy" }; // @rejects unknown root cause
const p1: C.StartPrepSessionInput = { childId: "c", sessionMode: "timed", prepTrack: "ssat" }; // @rejects unknown session mode
const p2: C.StartPrepSessionInput = { childId: "c", sessionMode: "daily_mix", prepTrack: "sat" }; // @rejects unknown track
`;

  it("compiles the declarations the rejected lines are built on", () => {
    expect(compile({ [probePath]: `${PRELUDE}${DECLARATIONS}` })).toEqual([]);
  });

  it("reports an error on every line marked // @rejects, and nowhere else", () => {
    const diagnostics = compile({ [probePath]: `${PRELUDE}${DECLARATIONS}${REJECTED}` });
    const marked = `${REJECTED}`.split("\n").map((line, index) => (line.includes("// @rejects") ? index + 1 : 0)).filter(Boolean);
    const linesWithOffset = diagnostics.filter((diagnostic) => diagnostic.file === probePath).map((diagnostic) => diagnostic.line - `${PRELUDE}${DECLARATIONS}`.split("\n").length + 1);
    expect(marked).toHaveLength(17);
    expect(linesWithOffset.filter((line) => line !== 0 && !marked.includes(line))).toEqual([]);
    expect(marked.filter((line) => !linesWithOffset.includes(line))).toEqual([]);
    expect(diagnostics.filter((diagnostic) => diagnostic.file !== probePath)).toEqual([]);
  });
});

describe("the contract has no runtime footprint", () => {
  it("compiles to an empty module", () => {
    const { outputText } = ts.transpileModule(contractsSource, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2017, isolatedModules: true },
    });
    // `export {};` is the marker TypeScript emits to keep an empty file a module.
    // Nothing else may survive: no import of the generated types at runtime.
    expect(outputText.trim()).toBe("export {};");
  });
});
