# prep-ssat-writing Specification

## Purpose
Delivers SSAT 25-minute Writing practice with seeded prompts, timed essay submission, server-side LLM rubric grading with honest failure states, and parent-visible feedback.
## Requirements
### Requirement: Writing prompt catalog and essay privacy

The system SHALL seed published SSAT-style writing prompts and store submissions privately. A child SHALL read and create only their own submissions; an owning parent SHALL read household submissions; neither SHALL write grading columns. Prompts SHALL be readable only when published, and only the service role SHALL write prompts or grading results.

#### Scenario: SCEN-WRITE-01 Published prompts visible
- **WHEN** an authenticated Prep child lists writing prompts
- **THEN** only published prompts are returned with their prompt text and genre
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-WRITE-02 Cross-child essay denied
- **WHEN** a child or another household's parent selects a submission they do not own
- **THEN** RLS returns no row
- **Verify:** npx vitest run tests/integration/prep-rls.test.ts

#### Scenario: SCEN-WRITE-03 Grading columns are server-owned
- **WHEN** an authenticated client attempts to update `status`, rubric, score, or feedback on a submission
- **THEN** the database denies the write and the row is unchanged
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

### Requirement: Timed writing submission

The server SHALL accept an essay for a published prompt, compute `word_count` from the stored text, cap `duration_seconds` at the 25-minute limit plus a small grace, reject oversized or empty text, and store the submission with status `grading` before grading. A client SHALL NOT set the score or rubric.

#### Scenario: SCEN-WRITE-04 Essay stored with server-computed word count
- **WHEN** a child submits a valid essay
- **THEN** the stored word count is computed by the server, the duration is capped, and the submission starts in `grading`
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-05 Empty or oversized essay rejected
- **WHEN** the essay is empty, only whitespace, or beyond the text limit
- **THEN** the route returns 400 and stores nothing
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-06 Overlong duration capped
- **WHEN** the client reports more than 25 minutes plus grace
- **THEN** the stored duration is the cap, not the claimed value
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

### Requirement: LLM rubric grading

The server SHALL grade a submission through an injectable OpenAI-compatible client requesting strict JSON with four 1–4 dimensions (ideas and development, organization, language use, conventions), a 1–4 overall, and bounded strengths and improvements. Malformed or out-of-range output SHALL be rejected as `grading_failed`; the system SHALL never store a fabricated score.

#### Scenario: SCEN-WRITE-07 Valid rubric stored
- **WHEN** the provider returns valid rubric JSON
- **THEN** the submission becomes `graded` with the four dimensions, overall, and bounded feedback stored
- **Verify:** npx vitest run tests/unit/prep-writing-grader.test.ts tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-08 Malformed output rejected
- **WHEN** the provider returns non-JSON, missing dimensions, out-of-range values, or unbounded arrays
- **THEN** grading fails as `grading_failed` and no score is stored
- **Verify:** npx vitest run tests/unit/prep-writing-grader.test.ts

#### Scenario: SCEN-WRITE-09 Missing provider is explicit
- **WHEN** no LLM key is configured
- **THEN** the submission becomes `grading_unavailable` and the response says grading is unavailable
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

### Requirement: Grading retry and immutability

`grading_unavailable` and `grading_failed` submissions SHALL be retryable through the submit route; a retry SHALL proceed only from a non-graded status and write the result with a conditional update, so concurrent retries cannot double-grade. A `graded` submission SHALL be immutable.

#### Scenario: SCEN-WRITE-10 Failed grading retries
- **WHEN** a `grading_unavailable` submission is retried after the provider is configured
- **THEN** it is graded and the rubric is stored
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-11 Graded submission is immutable
- **WHEN** a retry targets an already-graded submission
- **THEN** the existing rubric is returned unchanged and no provider call is made
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-12 Concurrent retries grade once
- **WHEN** two retries race for the same non-graded submission
- **THEN** at most one writes the result and the other observes the stored rubric
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

### Requirement: Writing endpoint security

`GET /api/prep/writing` and `POST /api/prep/writing/submit` SHALL verify identity with `supabase.auth.getUser()`, allow a child or owning parent to read, allow only the child to submit, require `prep_enabled` and the `ssat` track, and reject a tampered session before any database or provider work.

#### Scenario: SCEN-WRITE-13 Eligible child reads and submits
- **WHEN** an eligible SSAT child lists prompts or submits an essay
- **THEN** the request succeeds with only their own submissions and no other household's data
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-14 Ineligible or foreign child denied
- **WHEN** Prep is disabled, the `ssat` track is absent, or `childId` is not the verified child or their child
- **THEN** the route returns 403 and stores nothing
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-15 Parent may view but not submit
- **WHEN** an owning parent submits an essay for the child
- **THEN** the route returns 403 and no submission is stored
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

#### Scenario: SCEN-WRITE-16 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership, write, or provider call
- **Verify:** npx vitest run tests/unit/prep-writing-route.test.ts

### Requirement: Writing drill UI

`/prep/writing` SHALL show the prompt, a 25-minute countdown, a live word count, and a submit action; after grading it SHALL show the four rubric dimensions, overall, and concrete next steps. It SHALL not show a predicted SSAT score and SHALL not fake feedback when grading is unavailable.

#### Scenario: SCEN-WRITE-17 Timer and word count
- **WHEN** the child writes
- **THEN** the countdown starts at 25 minutes, the word count updates, and the page never auto-submits with fabricated results
- **Verify:** npx vitest run tests/unit/prep-writing-ui.test.ts

#### Scenario: SCEN-WRITE-18 Rubric shown after grading
- **WHEN** grading succeeds
- **THEN** the four dimensions, overall, and improvements are rendered without a predicted exam score
- **Verify:** npx vitest run tests/unit/prep-writing-ui.test.ts

#### Scenario: SCEN-WRITE-19 Unavailable grading shown honestly
- **WHEN** grading is unavailable or failed
- **THEN** the page shows the explicit state and a retry action, not a score
- **Verify:** npx vitest run tests/unit/prep-writing-ui.test.ts

### Requirement: Parent writing insight

Parent diagnostics SHALL include a writing group with submission count and the latest graded rubric when writing submissions exist, and an empty group otherwise.

#### Scenario: SCEN-WRITE-20 Parent sees writing feedback
- **WHEN** a parent requests insights for a child with writing submissions
- **THEN** the response includes the writing count and latest rubric without changing existing groups
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

