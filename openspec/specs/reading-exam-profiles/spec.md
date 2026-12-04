# reading-exam-profiles Specification

## Purpose
Adds exam-calibrated passage presets and question formats to the shared Graded Reading engine while preserving the existing general IB reading experience.
## Requirements
### Requirement: Passage Profile classification

Every Reading Article SHALL carry a Passage Profile of `general_ib`, `ssat_passage`, or `toefl_passage`, defaulting to `general_ib` for existing and newly created general articles.

#### Scenario: SCEN-READ-01 Existing article defaults
- **WHEN** an existing Reading Article is read after the migration
- **THEN** its Passage Profile is `general_ib`
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-02 Invalid profile rejected
- **WHEN** a writer submits a Passage Profile outside the three supported values
- **THEN** the system rejects the write and preserves the previous value
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Exam word-count bands

The system SHALL validate generated and imported passages against profile-specific word-count bands: `ssat_passage` 250–400 words and `toefl_passage` 650–750 words.

#### Scenario: SCEN-READ-03 SSAT passage within band
- **WHEN** an SSAT passage is generated with 320 words
- **THEN** it passes profile validation
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-04 TOEFL passage outside band
- **WHEN** a TOEFL passage is submitted with 540 words
- **THEN** the system rejects or flags it as outside the profile band before publication
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Exam question types

Reading Questions SHALL support the additional types `tone_attitude`, `literary_device`, `insert_text`, `negative_factual`, and `prose_summary`, and SHALL retain all existing question types for `general_ib` articles.

#### Scenario: SCEN-READ-05 Exam question type accepted
- **WHEN** an `ssat_passage` article includes a `tone_attitude` question
- **THEN** the system stores and renders the question with that type
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-06 Existing question type preserved
- **WHEN** a `general_ib` article is read
- **THEN** its existing question types validate and render unchanged
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Single-page exam layout

For `ssat_passage` and `toefl_passage` articles, the reader SHALL render a single-page split or scroll layout with multi-chapter paging disabled.

#### Scenario: SCEN-READ-07 Exam passage uses single-page layout
- **WHEN** a child opens an article with Passage Profile `ssat_passage` or `toefl_passage`
- **THEN** the reader presents the passage in a single-page split or scroll layout and offers no chapter pagination controls
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-08 General article keeps chapter paging
- **WHEN** a child opens a `general_ib` article that has chapters
- **THEN** chapter pagination continues to work as before
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Evidence span review

An exam Reading Question MAY carry an evidence anchor containing a paragraph index and quote; after submission, the reader SHALL highlight the anchored evidence when present.

#### Scenario: SCEN-READ-09 Evidence highlighted after quiz
- **WHEN** a child submits an answer for a question with an evidence span
- **THEN** the review view highlights the quoted span in the passage at the recorded paragraph index
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-10 Question without evidence
- **WHEN** a question has no evidence span
- **THEN** the review view renders normally without a highlight
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Gentle WPM pacing indicator

The exam reader SHALL show a non-blocking words-per-minute pacing indicator for exam passages and SHALL NOT force navigation or submission based on pace.

#### Scenario: SCEN-READ-11 Pacing is advisory
- **WHEN** a child reads an exam passage slower or faster than the target pace
- **THEN** the indicator updates but the child can continue reading and submit without a pacing gate
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: English tap-to-lookup in reader

The shared reader SHALL support tap-to-lookup for English words in exam passages and SHALL allow saving the word and its context sentence to the child's vocabulary cards.

#### Scenario: SCEN-READ-12 Save word from exam passage
- **WHEN** a child taps an English word in an exam passage and chooses save
- **THEN** the word is stored with the source article and context sentence
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-13 Lookup failure is explicit
- **WHEN** an English word cannot be resolved
- **THEN** the reader shows an explicit lookup failure state and offers no silent empty panel
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: Generation route priority

The reading content pipeline SHALL retain the existing `Route A (Tier 1 source-direct) → Route B (Tier 2 factual-gated rewrite) → Route C (Tier 3 LLM fallback)` priority and SHALL tag target vocabulary with Beck `tier_2` or `tier_3`.

#### Scenario: SCEN-READ-14 Route A available
- **WHEN** a suitable source passage exists for a requested profile
- **THEN** the pipeline uses Route A before considering Route B or Route C
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

#### Scenario: SCEN-READ-15 Fallback tagged
- **WHEN** Route C generates a passage
- **THEN** the generated article records the vocabulary tier focus and generation route used
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

### Requirement: General IB regression safety

Enabling Passage Profiles SHALL NOT change the rendering, grading, or data contract of `general_ib` articles.

#### Scenario: SCEN-READ-16 General IB suite unchanged
- **WHEN** the existing general reading regression suite runs after the upgrade
- **THEN** all existing `general_ib` tests pass without modification
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

