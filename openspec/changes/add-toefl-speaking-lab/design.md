## Context

Phase 3 adds TOEFL speaking practice on top of the Prep Studio foundation. Writing (SSAT and TOEFL) already established the seeded-prompt, server-owned-grading, honest-failure shape. Speaking adds a recorded audio upload and Azure Speech-to-Text before the rubric grader.

The child records in the browser, the server transcribes and grades the transcript, and the audio itself is not retained. The rubric and a model rewrite are advisory practice feedback; no predicted or scaled TOEFL score is shown.

## Decisions

### Two task types, one table pair

`prep_toefl_speaking_prompts` carries `task_type`:

- `independent`: a prompt, 15 seconds of preparation, 45 seconds to respond.
- `integrated`: a short reading passage plus a lecture, 20 seconds of preparation, 60 seconds to respond; audio is prepared lazily like the writing and listening labs.

Migration 078 seeds two prompts of each type. A submission references one prompt; task type, preparation time, and response time are server-owned.

### Prompts and submissions

Prompts are readable by authenticated Prep callers only when `published`. `lecture_script` is excluded from the authenticated column grant; only the service role selects it to synthesize audio.

RLS: a child reads only their own submissions; an owning parent reads household submissions; no client role can insert, update, or delete submissions. All submission writes go through the service role after server-side transcription and grading. A graded row carries a transcript, rubric, feedback and graded_at; a failed row carries an explicit status and no fabricated rubric.

### Audio is uploaded, transcribed, then discarded

`POST /api/prep/toefl-speaking/submit` accepts `multipart/form-data` with the audio blob, `childId`, `promptId`, and a client-reported duration. The server validates the MIME type (`audio/webm`, `audio/ogg`, `audio/wav`), a 10 MB cap, and a duration cap from the prompt plus grace. It sends the bytes to Azure Speech-to-Text, grades the returned transcript, stores the transcript/rubric/feedback, and never writes the audio to storage or the database.

No audio retention keeps the privacy surface minimal and avoids a new bucket. The consequence is explicit: a failed transcription is retried by re-recording, not by replaying a stored file.

Statuses: `graded | transcription_unavailable | transcription_failed | grading_unavailable | grading_failed`. Missing `AZURE_SPEECH_KEY` produces `transcription_unavailable`; a non-2xx, malformed, empty, or timed-out STT response produces `transcription_failed`; missing LLM key produces `grading_unavailable`; malformed grading output produces `grading_failed`. Every failure is stored honestly and returns the explicit state.

### Integrated lecture audio

`POST /api/prep/toefl-speaking/prepare` mirrors the writing preparation: a conditional claim (`draft | audio_unavailable`, no URL) to `preparing`, one winner synthesizes with `synthesizeEnglish`, uploads to `reading-audios` at `audio/toefl-speaking/<promptId>.mp3`, and publishes with a guarded update. Losers observe `preparing` or the published state. Failure leaves the prompt `audio_unavailable`, retryable.

### Shared provider and STT clients

The speaking grader reuses `src/lib/prep/writing/provider.ts` (request, timeout, envelope, failure mapping) and owns its own system prompt and strict validator: four 1–4 dimensions (`delivery`, `language_use`, `topic_development`, `overall`), bounded `strengths`/`improvements`, and one bounded `model_response` rewrite. A new `src/lib/speech/stt-azure-client.ts` wraps the Azure short-audio REST endpoint with injectable `fetch`, explicit config detection, and the same honest-failure mapping. No real network call in tests.

### API and UI

- `GET /api/prep/toefl-speaking?childId=...` returns published prompts (without `lecture_script`) and the child's submission summaries.
- `POST /api/prep/toefl-speaking/prepare` and `POST /api/prep/toefl-speaking/submit` verify `getUser()`, child-only prepare/submit, parent read-only, `prep_enabled`, and the `toefl` track.
- `/prep/toefl-speaking` shows the prompt, preparation countdown, recording control with response countdown, upload/submit, then transcript, rubric, strengths/improvements, and the model response. Integrated audio is capped at two plays and never shows a transcript before submission.
- The Prep home exposes the speaking entry when the `toefl` track is active; parent insights gain a speaking group with submission count and latest rubric.

## Risks

- Browser recording support and MIME selection cannot be exercised in jsdom; tests mock `MediaRecorder` and assert the request contract. Real microphone behavior stays `UNVERIFIABLE`.
- Azure STT request format and live LLM behavior cannot be exercised without keys; both are injectable and unit-tested.
- Transcripts are private household data; only the child and owning parent can read them.

## Migration

`supabase/migrations/078_toefl_speaking.sql`, additive and idempotent: create both tables with RLS and column grants; seed four prompts with fixed ids and `ON CONFLICT DO NOTHING`; no changes to existing tables or session completion.

Rollback: drop both tables. No production apply in this change.
