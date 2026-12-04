# prep-quantitative-studio Specification

## Purpose
Delivers SSAT Quantitative practice with deterministic, answer-verified math items, no-calculator pacing, Skip/Guessing Flag strategy, and server grading that reuses the Phase 1 Prep Session and Mistake Vault seams.
## Requirements
### Requirement: Deterministic quantitative item generation

The system SHALL generate SSAT Quantitative items from seeded, parameterized code templates across the domains `arithmetic`, `algebra`, `geometry`, `data_probability`, and `word_problem`, at difficulties `ssat_middle` and `ssat_upper`. The numeric solution and every distractor SHALL be computed by code; an LLM SHALL NOT supply an answer key. Each item SHALL include intentional trap distractors and a step-by-step explanation derived from the same template parameters.

#### Scenario: SCEN-QS-01 Five domains render
- **WHEN** a quantitative item is requested for each supported domain and both difficulties
- **THEN** every request renders a stem, four distinct options, exactly one computed correct answer, and a non-empty explanation
- **Verify:** npx vitest run tests/unit/prep-quantitative-templates.test.ts

#### Scenario: SCEN-QS-02 Determinism
- **WHEN** the same template, difficulty, and seed are requested twice
- **THEN** both renders produce identical stem, options, correct answer, and explanation
- **Verify:** npx vitest run tests/unit/prep-quantitative-templates.test.ts

#### Scenario: SCEN-QS-03 Trap distractors are plausible and wrong
- **WHEN** an item is rendered
- **THEN** every option except the answer matches a declared trap type such as sign error, unit mismatch, off-by-one, or reversed ratio, and never equals the correct value under numeric equivalence
- **Verify:** npx vitest run tests/unit/prep-quantitative-templates.test.ts

#### Scenario: SCEN-QS-04 Unknown template rejected
- **WHEN** a caller requests a template id or domain outside the registry
- **THEN** generation throws a typed error and no item row is written
- **Verify:** npx vitest run tests/unit/prep-quantitative-templates.test.ts

### Requirement: Quantitative item storage and answer-key protection

Generated items SHALL be persisted in `prep_quantitative_items` with a unique identity per template, seed, domain, and difficulty, so grading and replay read a stored key. Row-level security SHALL allow authenticated reads only for `published` rows, column grants SHALL exclude `correct_answer` and `explanation`, and only the trusted server path SHALL insert items.

#### Scenario: SCEN-QS-05 Child cannot read answer keys
- **WHEN** an authenticated child selects `correct_answer` or `explanation` from `prep_quantitative_items`
- **THEN** the database denies the column read while a safe-column read of a published row succeeds
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-QS-06 Generation is idempotent
- **WHEN** the same template, seed, domain, and difficulty is generated twice concurrently
- **THEN** exactly one row exists and both callers receive the same item id
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts

#### Scenario: SCEN-QS-07 Client cannot insert curriculum items
- **WHEN** an authenticated client attempts to insert or update a `prep_quantitative_items` row
- **THEN** the database denies the write and no row changes
- **Verify:** npx vitest run tests/integration/prep-rls.test.ts

### Requirement: Quantitative drill endpoint

`POST /api/prep/quantitative` SHALL serve a requested number of items to a child with `prep_enabled` and the `ssat` track, or to an owning parent. It SHALL accept optional `itemIds` and `mistakeIds` so a launched session plan executes scheduled quantitative items and due mistake re-drills instead of a fresh listing. It SHALL verify identity with `supabase.auth.getUser()`, persist generated items through the trusted server client, and return only safe fields (`id`, `domain`, `difficulty`, `stem`, `options`). It SHALL never return `correct_answer`, `explanation`, or `trap_types` before grading.

#### Scenario: SCEN-QS-08 Child receives safe items
- **WHEN** an eligible child requests three quantitative items
- **THEN** the response contains three items with safe fields only and no answer, explanation, or trap metadata
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts

#### Scenario: SCEN-QS-09 Ineligible child denied
- **WHEN** a child has Prep disabled or no `ssat` track, or the requested `childId` is not the verified user or their child
- **THEN** the route returns 403 and generates nothing
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts

#### Scenario: SCEN-QS-10 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership lookup, item generation, or service-role write
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts

### Requirement: Quantitative grading in Prep Sessions

The trusted completion routine SHALL grade `quantitative` attempts from the stored item key, count them under the existing raw/net score rule (`correct − 0.25 × incorrect`, Skip = 0), return the item explanation in the per-attempt snapshot, and keep completion replay stable. A forged or unpublished item reference SHALL be rejected without recording an attempt.

#### Scenario: SCEN-QS-11 Quantitative attempt graded server-side
- **WHEN** a session completes with quantitative answers, including a Skip and a Guessing Flag
- **THEN** raw and net scores match the stored keys, attempt rows record the action state, and the result `items[]` carries each explanation
- **Verify:** npx vitest run tests/unit/prep-quantitative-completion.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-QS-12 Client-claimed correctness ignored
- **WHEN** a completion payload claims a quantitative answer is correct but the stored key differs
- **THEN** the stored key wins and the attempt is recorded as incorrect
- **Verify:** npx vitest run tests/unit/prep-quantitative-completion.test.ts

#### Scenario: SCEN-QS-13 Wrong-domain item rejected
- **WHEN** a completion references a quantitative item under another domain, or an unpublished item
- **THEN** the database rejects the reference and records no attempt
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

### Requirement: Quantitative Daily Mix and Mistake Vault integration

For a child with the `ssat` track, the Adaptive Daily Mix SHALL include quantitative drills alongside Verbal and Reading content, respecting the existing time budget, and quantitative mistakes SHALL be eligible for Mistake Vault capture and due re-drilling.

#### Scenario: SCEN-QS-14 Quantitative included for SSAT child
- **WHEN** a child with only the `ssat` track assembles a Daily Mix
- **THEN** the mix can include quantitative items and still respects the weekday or weekend budget
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-QS-15 TOEFL-only child gets no quantitative drills
- **WHEN** a child has only the `toefl` track
- **THEN** the Daily Mix excludes quantitative items
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-QS-16 Quantitative mistakes re-drill
- **WHEN** a quantitative mistake is due for review and the child launches the quantitative drill from the Daily Mix
- **THEN** the queue entry reaches `/prep/quantitative`, the drill requests that mistake's item, and it is practiced before any newly generated item
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts tests/unit/prep-quantitative-route.test.ts tests/unit/prep-quantitative-ui.test.ts

#### Scenario: SCEN-QS-23 Scheduled quantitative plan executes
- **WHEN** the launcher hands `/prep/quantitative` a session plan containing `quantitative` entries
- **THEN** the drill requests exactly those item ids, in plan order, instead of generating a substitute listing
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts tests/unit/prep-quantitative-ui.test.ts

#### Scenario: SCEN-QS-24 Mistake re-drill resolves to its item
- **WHEN** the drill supplies due `mistake_redrill` ids from the plan
- **THEN** the server returns the stored quantitative items those mistakes reference and ignores non-quantitative mistakes
- **Verify:** npx vitest run tests/unit/prep-quantitative-route.test.ts

### Requirement: Quantitative child drill UI

`/prep/quantitative` SHALL present one item at a time with a per-item pacing timer that resets between items, selectable options, explicit Skip (0 points) and Guessing Flag (`-0.25` awareness) controls, and a per-item explanation after submission. It SHALL not offer a calculator and SHALL not show a predicted exam score.

#### Scenario: SCEN-QS-17 Timer resets per item
- **WHEN** a child advances to the next quantitative item
- **THEN** the pacing timer restarts and the previous item's time is recorded
- **Verify:** npx vitest run tests/unit/prep-quantitative-ui.test.ts

#### Scenario: SCEN-QS-18 Skip and flag submit honestly
- **WHEN** a child skips an item or marks an answer as a guess
- **THEN** the submission carries the action state and the post-submit feedback shows the net-score effect without a predicted score
- **Verify:** npx vitest run tests/unit/prep-quantitative-ui.test.ts

#### Scenario: SCEN-QS-19 No calculator affordance
- **WHEN** the quantitative drill renders
- **THEN** no calculator control or scratchpad answer helper is present
- **Verify:** npx vitest run tests/unit/prep-quantitative-ui.test.ts

### Requirement: Parent quantitative accuracy

Parent diagnostics SHALL include quantitative accuracy by domain when quantitative attempts exist, without exposing answer keys or changing existing metric shapes.

#### Scenario: SCEN-QS-20 Parent sees quantitative accuracy
- **WHEN** a parent requests insights for a child with quantitative attempts
- **THEN** the response includes per-domain quantitative accuracy and the existing groups remain unchanged
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

#### Scenario: SCEN-QS-21 No quantitative attempts
- **WHEN** a child has no quantitative attempts
- **THEN** the insights response reports an empty quantitative group instead of an error
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

