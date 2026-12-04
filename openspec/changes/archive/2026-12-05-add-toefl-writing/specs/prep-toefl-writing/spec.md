# prep-toefl-writing Specification

## Purpose
Delivers TOEFL writing practice with two task types (integrated and academic discussion), seeded prompts, timed essay submission, server-side LLM rubric grading with honest failure states, privacy-preserving integrated lecture audio, and parent-visible feedback.

## ADDED Requirements

### Requirement: TOEFL writing prompt catalog and privacy

The system SHALL seed published TOEFL writing prompts for both `integrated` and `academic_discussion` tasks. A child SHALL read and create only their own submissions; an owning parent SHALL read household submissions; neither SHALL write grading columns. Prompts SHALL be readable only when published, the integrated lecture script SHALL never be readable by a client role, and only the service role SHALL write prompts or grading results.

#### Scenario: SCEN-PTW-01 Published prompts visible without lecture script
- **WHEN** an authenticated Prep caller lists writing prompts
- **THEN** only published prompts are returned with their task type, prompt text, reading passage, word targets, time limit, and audio state, and no response includes `lecture_script`
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-rls.test.ts

#### Scenario: SCEN-PTW-02 Cross-child submission denied
- **WHEN** a child or another household's parent selects a submission they do not own
- **THEN** RLS returns no row
- **Verify:** npx vitest run tests/integration/prep-rls.test.ts

#### Scenario: SCEN-PTW-03 Grading columns are server-owned
- **WHEN** an authenticated client attempts to update `status`, rubric, or feedback on a TOEFL writing submission
- **THEN** the database denies the write and the row is unchanged
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-rls.test.ts tests/integration/prep-rls.test.ts

### Requirement: Integrated lecture audio preparation

The server SHALL prepare integrated lecture audio lazily and atomically. Only one concurrent request SHALL synthesize and upload a prompt; a losing request SHALL return the stored state or an explicit `preparing` state. Synthesis or upload failure SHALL leave the prompt `audio_unavailable` and retryable. A missing Azure key SHALL produce `audio_unavailable`, never a playable URL or fabricated audio.

#### Scenario: SCEN-PTW-04 First prepare claims and publishes audio
- **WHEN** an eligible child requests preparation for a `draft` integrated prompt
- **THEN** the prompt is claimed as `preparing`, synthesized from the stored script, uploaded, and published with a public audio URL
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-prepare-route.test.ts

#### Scenario: SCEN-PTW-05 Concurrent prepare synthesizes once
- **WHEN** two prepare requests race for the same prompt
- **THEN** only one wins the claim and synthesizes; the other observes `preparing` or the published state and neither duplicates the upload
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-prepare-route.test.ts

#### Scenario: SCEN-PTW-06 Missing key or provider failure is explicit and retryable
- **WHEN** `AZURE_SPEECH_KEY` is absent or synthesis/upload fails
- **THEN** the prompt is `audio_unavailable`, the response says audio is unavailable, and a later prepare may retry
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-prepare-route.test.ts

### Requirement: Timed writing submission

The server SHALL accept an essay for a published prompt, compute `word_count` from the stored text, cap `duration_seconds` at the prompt's time limit plus a small grace, reject empty or oversized text, and store the submission with status `grading` before grading. A client SHALL NOT set the score, rubric, or task type.

#### Scenario: SCEN-PTW-07 Essay stored with server-computed word count
- **WHEN** a child submits a valid essay for an integrated or academic-discussion prompt
- **THEN** the stored word count and task type come from the server, the duration is capped from the prompt limit, and the submission starts in `grading`
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-08 Empty or oversized essay rejected
- **WHEN** the essay is empty, only whitespace, or beyond the text limit
- **THEN** the route returns 400 and stores nothing
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-09 Overlong duration capped
- **WHEN** the client reports more duration than the prompt limit plus grace
- **THEN** the stored duration is the cap, not the claimed value
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

### Requirement: TOEFL rubric grading

The server SHALL grade a submission through an injectable OpenAI-compatible client requesting strict JSON with five 1–5 dimensions (`task_fulfillment`, `organization`, `language_use`, `development_and_accuracy`, `overall`) and bounded strengths and improvements. Malformed or out-of-range output SHALL be rejected as `grading_failed`; the system SHALL never store a fabricated score.

#### Scenario: SCEN-PTW-10 Valid rubric stored
- **WHEN** the provider returns valid TOEFL rubric JSON
- **THEN** the submission becomes `graded` with the five dimensions and bounded feedback stored
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-grader.test.ts tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-11 Malformed output rejected
- **WHEN** the provider returns non-JSON, missing dimensions, out-of-range values, or unbounded arrays
- **THEN** grading fails as `grading_failed` and no score is stored
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-grader.test.ts

#### Scenario: SCEN-PTW-12 Missing provider is explicit
- **WHEN** no LLM key is configured
- **THEN** the submission becomes `grading_unavailable` and the response says grading is unavailable
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

### Requirement: Grading retry and immutability

`grading_unavailable` and `grading_failed` submissions SHALL be retryable through the submit route; a retry SHALL proceed only from a non-graded status and write the result with a conditional update, so concurrent retries cannot double-grade. A `graded` submission SHALL be immutable.

#### Scenario: SCEN-PTW-13 Failed grading retries
- **WHEN** a `grading_unavailable` submission is retried after the provider is configured
- **THEN** it is graded and the rubric is stored
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-14 Graded submission is immutable
- **WHEN** a retry targets an already-graded submission
- **THEN** the existing rubric is returned unchanged and no provider call is made
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-15 Concurrent retries grade once
- **WHEN** two retries race for the same non-graded submission
- **THEN** at most one writes the result and the other observes the stored rubric
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

### Requirement: TOEFL writing endpoint security

`GET /api/prep/toefl-writing`, `POST /api/prep/toefl-writing/prepare`, and `POST /api/prep/toefl-writing/submit` SHALL verify identity with `supabase.auth.getUser()`, allow a child or owning parent to read, allow only the child to prepare or submit, require `prep_enabled` and the `toefl` track, and reject a tampered session before any database or provider work.

#### Scenario: SCEN-PTW-16 Eligible child reads and submits
- **WHEN** an eligible TOEFL child lists prompts or submits an essay
- **THEN** the request succeeds with only their own submissions and no other household's data
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-17 Ineligible or foreign child denied
- **WHEN** Prep is disabled, the `toefl` track is absent, or `childId` is not the verified child or their child
- **THEN** the route returns 403 and stores nothing
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-18 Parent may view but not submit
- **WHEN** an owning parent submits an essay or prepares audio for the child
- **THEN** the route returns 403 and nothing is stored or synthesized
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

#### Scenario: SCEN-PTW-19 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership, write, or provider call
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-route.test.ts

### Requirement: TOEFL writing drill UI

`/prep/toefl-writing` SHALL show the selected task with its reading passage and audio player (integrated) or discussion posts (academic discussion), a prompt-derived countdown, a live word count, and a submit action. The integrated lecture SHALL play at most twice and never expose a transcript. After grading it SHALL show the five rubric dimensions and concrete next steps. It SHALL not show a predicted TOEFL score and SHALL not fake feedback when grading or audio is unavailable.

#### Scenario: SCEN-PTW-20 Task flow, timer and word count
- **WHEN** the child starts an integrated or academic-discussion task
- **THEN** the matching passage/audio or discussion posts render, the countdown starts at the prompt limit, the word count updates, and the page never auto-submits with fabricated results
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-ui.test.ts

#### Scenario: SCEN-PTW-21 Integrated audio limited and transcript-free
- **WHEN** the child plays the integrated lecture
- **THEN** playback is capped at two plays, no transcript is rendered, and an unavailable audio state is shown honestly
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-ui.test.ts

#### Scenario: SCEN-PTW-22 Rubric shown after grading
- **WHEN** grading succeeds
- **THEN** the five dimensions and improvements are rendered without a predicted exam score
- **Verify:** npx vitest run tests/unit/prep-toefl-writing-ui.test.ts
