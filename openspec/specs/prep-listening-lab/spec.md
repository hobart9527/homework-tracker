# prep-listening-lab Specification

## Purpose
Delivers TOEFL Listening practice with academic lecture audio synthesized through the existing Azure TTS owner, safe question delivery, server grading, Daily Mix integration, and a child listening drill.
## Requirements
### Requirement: Lecture audio lifecycle

The system SHALL prepare lecture audio lazily through the trusted server. A lecture without audio SHALL be claimed through an atomic database status transition (`preparing`), synthesized with English Azure TTS, uploaded to the `reading-audios` bucket at `audio/listening/<lectureId>.mp3`, and marked `published` only while it still holds the claim; when the TTS key is absent the lecture SHALL become `audio_unavailable` with an explicit state, never a fake or silent success. Failure transitions SHALL be guarded so they cannot overwrite a published lecture, and `audio_unavailable` SHALL remain retryable on a later request. Preparation SHALL be idempotent under concurrency.

#### Scenario: SCEN-LIST-01 Audio prepared and published
- **WHEN** an eligible child opens a draft lecture without audio
- **THEN** the server synthesizes English speech, uploads the MP3, stores `audio_url`, marks the lecture `published`, and returns it for the drill
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts tests/unit/prep-listening-tts.test.ts

#### Scenario: SCEN-LIST-02 Missing key is explicit
- **WHEN** `AZURE_SPEECH_KEY` is absent during preparation
- **THEN** the lecture becomes `audio_unavailable` and the response says so instead of returning a silent success or an empty URL
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-03 Preparation is idempotent
- **WHEN** preparation is requested twice for the same lecture, including two concurrent requests
- **THEN** at most one synthesis and one upload occur, and both calls return the same stored audio URL and questions
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-22 Concurrent preparation serializes on a database claim
- **WHEN** two prepare requests race for the same lecture without audio
- **THEN** exactly one claims the lecture through an atomic status transition, the other observes the claim or the published result, and only one synthesis/upload runs
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-23 A failed request cannot overwrite a published lecture
- **WHEN** one request publishes a lecture while a slower concurrent request fails
- **THEN** the failure transition is guarded by the claim state and the already-published lecture stays published
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-24 Audio failure recovers
- **WHEN** a lecture is `audio_unavailable` and a later request finds a configured key or a working network
- **THEN** preparation is retried, the lecture can become published, and no manual database edit is required
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-04 English synthesis uses the existing TTS owner
- **WHEN** English audio is synthesized
- **THEN** the request uses the existing Azure client's SSML, timeout, and error handling with an English voice, and a missing key raises `MissingTtsKeyError`
- **Verify:** npx vitest run tests/unit/prep-listening-tts.test.ts

### Requirement: Listening curriculum and answer protection

`prep_listening_lectures` and `prep_listening_questions` SHALL protect transcripts and answer keys from authenticated clients: no authenticated grant on `script`, `correct_answer`, or `explanation`; published lectures only for reads; service-role-only writes. Questions SHALL belong to a lecture and carry a stable sequence.

#### Scenario: SCEN-LIST-05 Answer keys and transcript denied
- **WHEN** an authenticated child or parent selects `correct_answer`, `explanation`, or `script`
- **THEN** the database denies the column read while safe columns and safe questions succeed
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-LIST-06 Client writes denied
- **WHEN** an authenticated client inserts or updates a lecture or question
- **THEN** the database denies the write and no row changes
- **Verify:** npx vitest run tests/integration/prep-rls.test.ts

#### Scenario: SCEN-LIST-07 Unpublished lecture invisible
- **WHEN** an authenticated client reads a `draft` lecture
- **THEN** RLS returns no row
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

### Requirement: Listening endpoint security

`GET /api/prep/listening` and `POST /api/prep/listening/prepare` SHALL verify identity with `supabase.auth.getUser()`, allow the child or an owning parent, require `prep_enabled` and the `toefl` track, and return only safe fields. They SHALL never return `script`, `correct_answer`, or `explanation` before grading.

#### Scenario: SCEN-LIST-08 Eligible child receives lectures
- **WHEN** an eligible child lists lectures or prepares one
- **THEN** the response carries safe lecture metadata, audio URL when published, and safe questions without keys or transcript
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-09 Ineligible child denied
- **WHEN** Prep is disabled, the `toefl` track is absent, or `childId` is not the verified child or their child
- **THEN** the route returns 403 and prepares nothing
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

#### Scenario: SCEN-LIST-10 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership, preparation, or service-role work
- **Verify:** npx vitest run tests/unit/prep-listening-route.test.ts

### Requirement: Listening grading in Prep Sessions

The trusted completion routine SHALL grade `listening` attempts from `prep_listening_questions`, require a published parent lecture, apply the existing raw/net-score rule, return the stored explanation in the per-attempt snapshot, and keep replay stable. Wrong-domain or unpublished references SHALL be rejected without an attempt.

#### Scenario: SCEN-LIST-11 Listening answers graded
- **WHEN** a session completes with listening answers including a Skip
- **THEN** scores match the stored keys, attempt rows record the action state, and result `items[]` carries explanations
- **Verify:** npx vitest run tests/unit/prep-listening-completion.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-LIST-12 Client-claimed correctness ignored
- **WHEN** a completion payload claims a listening answer is correct but the stored key differs
- **THEN** the stored key wins and the attempt is incorrect
- **Verify:** npx vitest run tests/unit/prep-listening-completion.test.ts

#### Scenario: SCEN-LIST-13 Draft lecture question rejected
- **WHEN** a completion references a listening question whose lecture is draft or `audio_unavailable`
- **THEN** the database rejects the reference and records no attempt
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

### Requirement: Listening Daily Mix and Mistake Vault integration

For a child with the `toefl` track, the Adaptive Daily Mix SHALL include listening drills alongside TOEFL reading, and listening mistakes SHALL be eligible for Mistake Vault capture and due re-drilling.

#### Scenario: SCEN-LIST-14 Listening included for TOEFL child
- **WHEN** a TOEFL-track child assembles a Daily Mix
- **THEN** listening items can appear and the budget rule is respected
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-LIST-15 SSAT-only child gets no listening
- **WHEN** a child has only the `ssat` track
- **THEN** the Daily Mix excludes listening items
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts

#### Scenario: SCEN-LIST-16 Listening mistakes re-drill
- **WHEN** a listening mistake is due and the child launches the listening drill from the mix
- **THEN** the scheduled mistake's question is practiced before new lectures
- **Verify:** npx vitest run tests/unit/prep-daily-mix.test.ts tests/unit/prep-listening-route.test.ts

### Requirement: Listening drill UI

`/prep/listening` SHALL play the lecture audio with at most two plays, hide the transcript while answering, present questions after listening, and show per-question explanations after submission. It SHALL not show a predicted TOEFL score.

#### Scenario: SCEN-LIST-17 Play limit enforced
- **WHEN** a child has played the lecture twice
- **THEN** a further play attempt is blocked client-side without changing recorded answers
- **Verify:** npx vitest run tests/unit/prep-listening-ui.test.ts

#### Scenario: SCEN-LIST-18 Transcript hidden during questions
- **WHEN** the questions are shown
- **THEN** no transcript or answer key is rendered
- **Verify:** npx vitest run tests/unit/prep-listening-ui.test.ts

#### Scenario: SCEN-LIST-19 Explanations after submission
- **WHEN** the child submits
- **THEN** each question shows its graded result and explanation without a predicted score
- **Verify:** npx vitest run tests/unit/prep-listening-ui.test.ts

### Requirement: Parent listening accuracy

Parent diagnostics SHALL include listening accuracy when listening attempts exist and an empty group otherwise, without changing existing groups or exposing keys.

#### Scenario: SCEN-LIST-20 Parent sees listening accuracy
- **WHEN** a parent requests insights for a child with listening attempts
- **THEN** the response includes listening accuracy and the existing groups stay intact
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

