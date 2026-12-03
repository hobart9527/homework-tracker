# Isolate US High-School Prep as a Modular Prep Studio Context

- **Status**: accepted

We are extending `homework-tracker` to prepare a Grade 7 student for SSAT (Middle-to-Upper transition) and TOEFL iBT (with US high-school interview prep deferred for now), while preserving the existing G4–G7 habit-tracking experience. Instead of adding exam-prep fields into `homeworks`/`check_ins` or splitting out a separate repository, we will implement `Prep Studio` as an isolated domain module and dedicated UI shell inside the same app, enabled per child and connected to the core system only by an `Auto Check-in` seam and the shared `Graded Reading` engine. SSAT Quantitative training will also live natively inside `Prep Studio` rather than depending on IXL or Khan Academy sync.

## Considered Options

- **Extend `homeworks` and `check_ins` directly**: Rejected because homework tracking models binary task fulfillment and proof, whereas test prep requires spaced repetition, timed pacing, error diagnostics, and multi-stage speaking/writing feedback; mixing them would bloat forms and turn the child's home screen into an exam checklist.
- **Separate standalone app and database**: Rejected because it forfeits the daily high-frequency habit entry point and duplicates Supabase auth/RLS, the iPad design system, Azure TTS, audio recording, LLM generation pipelines, and Telegram parent reporting.

## Consequences

- `Prep Studio` owns its own tables and immersive workspace routes, keeping the core homework experience clean for children who have not enabled prep mode.
- Completing a `Prep Studio` session emits completion evidence that can trigger an `Auto Check-in` for any matching daily habit `Homework`.
- `Graded Reading` becomes the shared bridge context, evolving to serve both general IB reading and exam-calibrated passage profiles.
