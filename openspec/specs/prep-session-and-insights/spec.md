# prep-session-and-insights Specification

## Purpose
Runs Prep practice as server-graded sessions that feed existing homework through idempotent Auto Check-ins and separate child process feedback from parent diagnostic reporting.
## Requirements
### Requirement: Adaptive Daily Mix assembly

The system SHALL assemble a session from due vocabulary reviews, due Mistake Vault re-drills, and targeted Verbal, Reading, Quantitative, and Listening practice, respecting the child's weekday or weekend time budget and Prep tracks.

#### Scenario: SCEN-SESS-01 Due reviews included first
- **WHEN** a child has due vocabulary cards and due Mistake Vault entries
- **THEN** those items are included in the next Adaptive Daily Mix before new targeted drills
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-SESS-02 Track filtering
- **WHEN** a child has only the `toefl` Prep track enabled
- **THEN** the daily mix includes TOEFL reading and listening content and excludes SSAT-only content
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-SESS-03 Empty due queue
- **WHEN** no reviews are due and no weak skill is targeted
- **THEN** the system still assembles a valid practice session within the time budget
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

### Requirement: Prep Session lifecycle

The system SHALL record a Prep Session with mode, Prep track, start and completion times, duration, and items completed, and SHALL grade the session on the server, including `listening` attempts graded from stored question keys.

#### Scenario: SCEN-SESS-04 Session completes with server grading
- **WHEN** a child completes a session
- **THEN** the server grades every attempt, including listening items, updates SRS state and Mistake Vault entries, and marks the session completed
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-05 Client cannot forge correctness
- **WHEN** a client submits a completion payload claiming correct answers that conflict with stored keys
- **THEN** the server ignores the claimed correctness and grades from stored keys
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-06 Duplicate completion is idempotent
- **WHEN** the same session completion request is retried
- **THEN** the system does not create a second session result or a second check-in
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-QS-22 Quantitative domain accepted
- **WHEN** a completion payload contains an answer with domain `quantitative`
- **THEN** payload validation accepts it, the trusted routine grades it from `prep_quantitative_items`, and a wrong domain pairing is rejected
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts tests/unit/prep-quantitative-completion.test.ts

#### Scenario: SCEN-LIST-21 Listening domain accepted
- **WHEN** a completion payload contains an answer with domain `listening`
- **THEN** payload validation accepts it, the trusted routine grades it from `prep_listening_questions`, and wrong-domain or unpublished references are rejected
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts tests/unit/prep-listening-completion.test.ts

### Requirement: Auto Check-in seam

On successful session completion the server SHALL attempt an Auto Check-in against matching daily habit `homeworks` and SHALL report exactly one of `created`, `deduped`, `skipped`, or `failed`.

#### Scenario: SCEN-SESS-07 Matching homework checked in
- **WHEN** a completed Prep Session matches a daily habit Homework
- **THEN** the server creates a Check-in, stores `checkin_status = created`, and links the new Check-in to the session
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-08 Duplicate UTC day is deduped
- **WHEN** a Check-in already exists for the same child, homework, and UTC day
- **THEN** the server returns `deduped` and does not create another Check-in
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-17 UTC day boundary is explicit
- **WHEN** two Prep Sessions complete on the same UTC date but different household-local dates
- **THEN** the second completion is deduped against the first, and the returned status is `deduped`
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-09 No matching homework
- **WHEN** no daily habit Homework matches the completed session
- **THEN** the server returns `skipped` and leaves the session completed
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-10 Check-in failure does not lose session
- **WHEN** the check-in write fails
- **THEN** the session remains completed with `checkin_status = failed` and the failure is visible to the caller
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

### Requirement: Explicit mutation outcomes

Prep endpoints SHALL verify that mutations return affected row data and SHALL surface an explicit error state rather than reporting success on a silent row-level-security no-op.

#### Scenario: SCEN-SESS-11 RLS no-op surfaced
- **WHEN** a Prep mutation returns no affected row because of row-level security
- **THEN** the endpoint returns an explicit authorization or not-found error and does not report success
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

### Requirement: Child process feedback

Child-facing session feedback SHALL emphasize skill mastery, reading pace trend, streak, and concrete explanations, and SHALL NOT show a predicted exam score, scaled score, or percentile.

#### Scenario: SCEN-SESS-12 Child completes a session
- **WHEN** a child finishes a Prep Session
- **THEN** the summary shows mastered skills, pace trend, streak, and per-item explanations without a predicted test score
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

### Requirement: Parent diagnostic insights

A parent SHALL be able to request Prep insights for a child they own, covering accuracy by question type, Tier-2 vocabulary mastery over time, WPM trend, Skip versus Guess net-score impact, and SSAT Writing submissions with the latest rubric.

#### Scenario: SCEN-SESS-13 Parent views diagnostics
- **WHEN** a parent opens Prep insights for their child
- **THEN** the system returns question-type accuracy, vocabulary mastery, WPM trend, Skip/Guess net-score metrics, and the writing group when submissions exist
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

#### Scenario: SCEN-SESS-14 Non-parent denied
- **WHEN** a child or unrelated parent requests another household's Prep insights
- **THEN** the system returns an authorization error and no child data
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

### Requirement: Session ownership security

Prep Session, attempt, and insight data SHALL be protected by row-level security: children can access only their own sessions and attempts, and parents can access sessions and insights for children they own.

#### Scenario: SCEN-SESS-15 Cross-child session read blocked
- **WHEN** child A requests a Prep Session belonging to child B
- **THEN** the system returns no rows for child B
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-16 Parent reads household sessions
- **WHEN** a parent requests sessions for a child they own
- **THEN** the system returns that child's sessions without exposing other households
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

### Requirement: Trusted completion boundary

Only the server completion handler SHALL invoke the session-completion routine. Direct client invocation SHALL be denied by database execute privileges, and a parent SHALL NOT complete a child's Prep Session or mutate review state, including vocabulary SRS scheduling and Mistake Vault mastery status or queue eligibility.

#### Scenario: SCEN-SESS-18 Client cannot invoke completion RPC directly
- **WHEN** an authenticated child calls the completion routine directly instead of through the server handler
- **THEN** the database denies execute permission and no session, attempt, or SRS row changes
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts

#### Scenario: SCEN-SESS-19 Parent cannot complete a child session
- **WHEN** a parent submits a session completion for a child in their household
- **THEN** the handler rejects the request with an authorization error and the child's session remains unchanged
- **Verify:** npx vitest run tests/unit/prep-session-checkin.test.ts

#### Scenario: SCEN-SESS-20 Malformed SRS transition rejected
- **WHEN** the completion routine receives a `nextState` that is missing `dueAt`, interval, ease, repetitions, lapses, or schema version
- **THEN** the database rejects the whole completion, the session stays incomplete, and no attempt, mistake, or SRS row changes
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-SESS-21 Unpublished or mismatched item rejected
- **WHEN** a completion references a draft or archived curriculum item, a synonym item submitted as an analogy (or vice versa), or a reading question from a draft article
- **THEN** the database rejects the item reference, records no attempt, and does not grade the forged item
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

