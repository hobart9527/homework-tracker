## MODIFIED Requirements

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
