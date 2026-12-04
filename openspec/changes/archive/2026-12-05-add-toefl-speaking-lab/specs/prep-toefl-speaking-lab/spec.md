# prep-toefl-speaking-lab Specification

## Purpose
Delivers TOEFL speaking practice with independent and integrated tasks, server-side Azure Speech-to-Text, LLM rubric grading with a model rewrite, privacy-preserving transcript storage, and no retained audio.

## ADDED Requirements

### Requirement: Speaking prompt catalog and privacy

The system SHALL seed published TOEFL speaking prompts for both `independent` and `integrated` tasks. A child SHALL read only their own submissions; an owning parent SHALL read household submissions; no client role SHALL insert, update, or delete submissions. Prompts SHALL be readable only when published, the integrated lecture script SHALL never be readable by a client role, and only the service role SHALL write prompts or submissions.

#### Scenario: SCEN-SPK-01 Published prompts visible without lecture script
- **WHEN** an authenticated Prep caller lists speaking prompts
- **THEN** only published prompts are returned with task type, prompt text, preparation/response seconds, and audio state, and no response includes `lecture_script`
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-rls.test.ts

#### Scenario: SCEN-SPK-02 Cross-child submission denied
- **WHEN** a child or another household's parent selects a speaking submission they do not own
- **THEN** RLS returns no row
- **Verify:** npx vitest run tests/integration/prep-rls.test.ts

#### Scenario: SCEN-SPK-03 Client writes to submissions denied
- **WHEN** an authenticated client attempts to insert, update status/rubric/transcript, or delete a speaking submission
- **THEN** the database denies the write and the row is unchanged
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-rls.test.ts tests/integration/prep-rls.test.ts

### Requirement: Integrated lecture audio preparation

The server SHALL prepare integrated speaking lecture audio lazily and atomically. Only one concurrent request SHALL synthesize and upload a prompt; a losing request SHALL return the stored state or an explicit `preparing` state. Failure SHALL leave the prompt `audio_unavailable` and retryable. A missing Azure key SHALL produce `audio_unavailable`, never a playable URL or fabricated audio.

#### Scenario: SCEN-SPK-04 First prepare claims and publishes audio
- **WHEN** an eligible child requests preparation for a `draft` integrated prompt
- **THEN** the prompt is claimed as `preparing`, synthesized from the stored script, uploaded, and published with a public audio URL
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-prepare-route.test.ts

#### Scenario: SCEN-SPK-05 Concurrent prepare synthesizes once
- **WHEN** two prepare requests race for the same prompt
- **THEN** only one wins the claim and synthesizes; the other observes `preparing` or the published state and neither duplicates the upload
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-prepare-route.test.ts

#### Scenario: SCEN-SPK-06 Missing key or provider failure is explicit and retryable
- **WHEN** `AZURE_SPEECH_KEY` is absent or synthesis/upload fails
- **THEN** the prompt is `audio_unavailable`, the response says audio is unavailable, and a later prepare may retry
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-prepare-route.test.ts

### Requirement: Audio upload validation

The server SHALL accept only `audio/webm`, `audio/ogg`, or `audio/wav` uploads of at most 10 MB, cap the reported duration at the prompt's response time plus grace, and reject missing, empty, oversized, or unsupported uploads without storing anything. Audio SHALL NOT be written to storage or the database.

#### Scenario: SCEN-SPK-07 Valid recording accepted and not retained
- **WHEN** a child uploads a valid recording for a published prompt
- **THEN** the server transcribes and grades it, stores no audio bytes, and the stored row contains the transcript and rubric
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-08 Unsupported or oversized upload rejected
- **WHEN** the upload is missing, empty, not one of the allowed audio types, or above 10 MB
- **THEN** the route returns 400 and stores nothing
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-09 Overlong duration capped
- **WHEN** the client reports more duration than the prompt's response time plus grace
- **THEN** the stored duration is the cap, not the claimed value
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

### Requirement: Azure transcription with honest failure

The server SHALL transcribe the uploaded audio through an injectable Azure Speech-to-Text client. A missing `AZURE_SPEECH_KEY` SHALL produce `transcription_unavailable`; a non-2xx, malformed, empty, or timed-out response SHALL produce `transcription_failed`. A failure SHALL be stored explicitly and SHALL NOT reach the rubric grader.

#### Scenario: SCEN-SPK-10 Valid transcript returned
- **WHEN** Azure returns a non-empty transcript
- **THEN** the transcript is stored and passed to the speaking grader
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-grader.test.ts tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-11 Missing STT key is explicit
- **WHEN** `AZURE_SPEECH_KEY` is absent
- **THEN** the submission is `transcription_unavailable`, no grading provider is called, and the response says transcription is unavailable
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-12 STT failure or empty transcript is explicit
- **WHEN** Azure returns a non-2xx status, malformed JSON, an empty transcript, or times out
- **THEN** the submission is `transcription_failed`, no rubric is stored, and the response says transcription failed
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

### Requirement: TOEFL speaking rubric and model rewrite

The server SHALL grade the transcript through the shared OpenAI-compatible provider requesting strict JSON with four 1–4 dimensions (`delivery`, `language_use`, `topic_development`, `overall`), bounded strengths and improvements, and one bounded `model_response` rewrite. Malformed or out-of-range output SHALL be rejected as `grading_failed`; a missing key SHALL be `grading_unavailable`. The system SHALL never store a fabricated score.

#### Scenario: SCEN-SPK-13 Valid rubric and rewrite stored
- **WHEN** the provider returns valid speaking rubric JSON with a model response
- **THEN** the submission becomes `graded` with all four dimensions, feedback, and the rewrite stored
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-grader.test.ts tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-14 Malformed output rejected
- **WHEN** the provider returns non-JSON, missing dimensions, out-of-range values, unbounded arrays, or a missing/oversized model response
- **THEN** grading fails as `grading_failed` and no score is stored
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-grader.test.ts

#### Scenario: SCEN-SPK-15 Missing LLM key is explicit
- **WHEN** no LLM key is configured after transcription succeeds
- **THEN** the submission is `grading_unavailable`, the transcript is stored, and the response says grading is unavailable
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

### Requirement: Speaking endpoint security

`GET /api/prep/toefl-speaking`, `POST /api/prep/toefl-speaking/prepare`, and `POST /api/prep/toefl-speaking/submit` SHALL verify identity with `supabase.auth.getUser()`, allow a child or owning parent to read, allow only the child to prepare or submit, require `prep_enabled` and the `toefl` track, and reject a tampered session before any database, STT, or grading work.

#### Scenario: SCEN-SPK-16 Eligible child reads and submits
- **WHEN** an eligible TOEFL child lists prompts or submits a recording
- **THEN** the request succeeds with only their own submissions and no other household's data
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-17 Ineligible or foreign child denied
- **WHEN** Prep is disabled, the `toefl` track is absent, or `childId` is not the verified child or their child
- **THEN** the route returns 403 before any STT, grading, or write
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-18 Parent may view but not submit
- **WHEN** an owning parent submits a recording or prepares audio for the child
- **THEN** the route returns 403 and nothing is transcribed, synthesized, or stored
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

#### Scenario: SCEN-SPK-19 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership, STT, grading, or write
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-route.test.ts

### Requirement: Speaking drill UI

`/prep/toefl-speaking` SHALL show the selected task with its reading passage and audio player (integrated) or prompt (independent), a preparation countdown, a recording control with a response countdown, and a submit action. The integrated lecture SHALL play at most twice and never expose a transcript before submission. After grading it SHALL show the transcript, four rubric dimensions, strengths/improvements, and the model response. It SHALL not show a predicted TOEFL score and SHALL not fake feedback when transcription or grading is unavailable.

#### Scenario: SCEN-SPK-20 Task flow, prep timer and recording
- **WHEN** the child starts an independent or integrated task
- **THEN** the matching prompt or passage/audio renders, the preparation countdown starts at the prompt value, recording is capped at the response time, and the page never auto-submits with fabricated results
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-ui.test.ts

#### Scenario: SCEN-SPK-21 Integrated audio limited and transcript-free before submit
- **WHEN** the child plays the integrated lecture
- **THEN** playback is capped at two plays, no lecture transcript is rendered before submission, and an unavailable audio state is shown honestly
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-ui.test.ts

#### Scenario: SCEN-SPK-22 Rubric, transcript and rewrite shown after grading
- **WHEN** transcription and grading succeed
- **THEN** the child's transcript, four dimensions, strengths/improvements, and model response render without a predicted exam score
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-ui.test.ts

#### Scenario: SCEN-SPK-23 Failure states shown honestly
- **WHEN** transcription or grading is unavailable or failed
- **THEN** the UI shows the explicit failure state and no fabricated transcript, rubric, or rewrite
- **Verify:** npx vitest run tests/unit/prep-toefl-speaking-ui.test.ts
