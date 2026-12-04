## Context

Phase 1 established Prep Studio: per-child activation and tracks, server-graded sessions, an exam-profile reader, a Mistake Vault, and Auto Check-ins. Quantitative Studio (Phase 2 item 1) added deterministic math drills and extended the attempt domain. TOEFL Listening is the second Phase 2 item; the `toefl` track currently has exam reading but no listening practice.

Existing owners to extend, not duplicate: `src/lib/reading/tts-azure-client.ts` (Azure Speech REST), `src/lib/reading/audio-uploader.ts` (`reading-audios` bucket), `complete_prep_session` (trusted grading), `assembleDailyMix`, `PrepDomain`, and the `(prep)/prep` route group.

## Decisions

### Lecture curriculum and lazy audio

Migration 075 seeds a small curated set of academic lectures (2–3, TOEFL-style, 60–120 seconds of speech) with questions, `status = 'draft'`. Audio is prepared lazily on first child access through the trusted server: if `audio_path` is empty, the server synthesizes English speech, uploads MP3 to `reading-audios` at `audio/listening/<lectureId>.mp3`, and marks the lecture `published` with `audio_url`. When `AZURE_SPEECH_KEY` is absent, the lecture becomes `audio_unavailable` and the API returns that state explicitly; it never pretends to be playable.

Rejected alternative: generating audio in the migration or at deploy time. It makes deployment depend on Azure, hides failures from the child, and cannot recover when a key is provisioned later.

### English synthesis in the existing TTS owner

Add `synthesizeEnglish` to `tts-azure-client.ts`, sharing the SSML builder, timeout, error handling, and `MissingTtsKeyError` with `synthesizeChinese`. Default voice `en-US-JennyNeural`, neutral rate. No second HTTP client. Add `uploadListeningAudio` to `audio-uploader.ts` with path `audio/listening/<lectureId>.mp3`, reusing the bucket and upsert behavior.

### Answer keys and transcripts stay server-side

`prep_listening_lectures` grants authenticated `id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at` only: `script` is excluded (it is the transcript). `prep_listening_questions` grants `id, lecture_id, sequence, question_type, stem, options`; `correct_answer` and `explanation` are service-role-only. RLS exposes lectures only when `status = 'published'`; draft and `audio_unavailable` rows are invisible to authenticated clients. Only the service role writes.

### Grading in the existing routine

Migration 075 extends the two domain CHECK constraints with `listening` and adds a branch to `complete_prep_session`: `listening` answers read `prep_listening_questions` by id, require the parent lecture to be published, and copy `explanation` into the attempt snapshot. Net-score semantics are unchanged; TOEFL listening has no guessing penalty beyond the shared rule, and Skip stays 0.

### API

- `GET /api/prep/listening?childId=...` lists published lectures for an eligible child or owning parent (verified `getUser()`, `prep_enabled`, `toefl` track), with question counts and no keys.
- `POST /api/prep/listening/prepare` takes `{ childId, lectureId }`, prepares audio when missing, and returns the lecture's safe questions for a drill. It never returns `correct_answer`, `explanation`, or `script`.
- Failures to synthesize/upload return an explicit `audio_unavailable` state (HTTP 200 with `status`), not a silent success or a fake URL.

### Daily Mix and UI

`assembleDailyMix` gains `listening` candidates for `toefl` children only; `/prep/listening` plays the lecture with a two-play limit, hides the transcript until results, and then shows per-question explanations. No predicted TOEFL score.

## Frozen TypeScript contract (v3)

Supersedes the Quantitative Studio frozen block: `PrepDomain` gains `listening`. Everything else is unchanged, so session payloads stay compatible.

```ts
type PrepDomain = "verbal_synonym" | "verbal_analogy" | "reading" | "quantitative" | "listening";
type PrepActionState = "answered" | "skipped" | "flagged_guess";
type SrsState = { schemaVersion: 1; revision: number; intervalDays: number; ease: number; reps: number; lapses: number; dueAt: string; lastReviewedAt: string | null };
type CompletePrepSessionInput = { sessionId: string; childId: string; durationSeconds: number; answers: Array<{ itemRefId: string; domain: PrepDomain; selectedAnswer: string | null; actionState: PrepActionState; timeSpentMs: number }>; vocabUpdates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> };
type CompletePrepSessionResult = { status: "completed" | "already_completed"; sessionId: string; rawScore: number; netScore: number; correct: number; incorrect: number; skipped: number; attempts: number; vocabApplied: number; items: Array<{ itemRefId: string; domain: PrepDomain; isCorrect: boolean; actionState: PrepActionState; explanation: string | null }> };
```

## Risks

- Real Azure synthesis cannot run in tests; request shape and failure paths are unit-tested with mocked `fetch`, and the live call is recorded `UNVERIFIABLE`.
- Audio storage growth is out of scope; the bucket is public-read, as with reading audio.
- Lecture content is seeded, not generated; broad content coverage is a later content task, not silently implied here.

## Migration

`supabase/migrations/075_toefl_listening_lab.sql`, additive and idempotent: create both tables with RLS and column grants; seed lectures/questions with fixed ids and `ON CONFLICT DO NOTHING`; extend the domain CHECK constraints; replace `complete_prep_session` with the listening branch, keeping all earlier branches and grants.

Rollback: drop the two new tables, restore the constraints without `listening`, and restore the 074 function body. No production apply in this change.

## Review amendment (claimed preparation)

The first delivery prepared audio without cross-request coordination: two requests could both synthesize/upload, and a slow failure could overwrite a lecture another request had just published. Preparation now takes an atomic claim on the lecture row:

1. `UPDATE prep_listening_lectures SET status = 'preparing' WHERE id = ? AND audio_url IS NULL AND status IN ('draft','audio_unavailable') RETURNING id`. Exactly one request wins.
2. A loser re-reads the row: `published` returns the stored audio and questions; `preparing` returns an explicit `preparing` state for a short client retry; otherwise it may attempt the claim again only if the row is retryable.
3. Success publishes with `UPDATE ... WHERE id = ? AND status = 'preparing'`, so a lost claim cannot overwrite newer state.
4. Failure sets `audio_unavailable` through the same guard. The status stays retryable, so a restored key or transient network error recovers on a later request without a manual database edit.

The status CHECK gains `preparing`. RLS still exposes only `published` rows to authenticated readers. This is a database-claim mechanism, not a new service.
