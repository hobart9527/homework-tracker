# prep-vocabulary-srs Specification

## Purpose
Provides English vocabulary lookup and a child-owned, spaced-repetition vocabulary store that preserves the sentence where each word was encountered.
## Requirements
### Requirement: English dictionary lookup

The dictionary endpoint SHALL accept a word with a language selector and, for English, return the word, phonetic transcription, English definition, Chinese definition when available, roots and affixes, synonyms, antonyms, and Beck vocabulary tier (`tier_1`, `tier_2`, or `tier_3`).

#### Scenario: SCEN-VOC-01 English word lookup
- **WHEN** a client requests the dictionary for an English word with language `en`
- **THEN** the response contains phonetic, definition, roots/affixes, synonyms, antonyms, and vocabulary tier fields
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-02 Existing Chinese lookup preserved
- **WHEN** a client requests a Chinese character sequence without an English language selector
- **THEN** the response preserves the existing Chinese lookup contract and fields
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-03 Unknown English word
- **WHEN** the requested English word cannot be resolved from the local lexicon or fallback provider
- **THEN** the endpoint returns an explicit not-found result and does not create a vocabulary card
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

### Requirement: Vocabulary card persistence

The system SHALL store vocabulary cards per child with a uniqueness constraint on `(child_id, word)` and SHALL upsert idempotently when the same word is saved again.

#### Scenario: SCEN-VOC-04 Save from article context
- **WHEN** a child taps an English word in the reader and chooses to save it
- **THEN** the system creates or updates one card for that child and word and stores the source article and context sentence
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-05 Duplicate save does not duplicate card
- **WHEN** a child saves a word that already exists in their vocabulary store
- **THEN** the system updates the existing card instead of creating a second row
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

### Requirement: Spaced repetition scheduling

Every vocabulary card SHALL carry an SRS state with interval, ease, repetitions, and due time; new cards SHALL be due immediately, successful reviews SHALL move the due time forward, and failed reviews SHALL schedule the card again in the current session.

#### Scenario: SCEN-VOC-06 New card enters due queue
- **WHEN** a vocabulary card is created
- **THEN** its due time is at or before the current time and it is eligible for the next Adaptive Daily Mix
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-07 Successful review advances due time
- **WHEN** a child answers a due card correctly
- **THEN** the interval increases according to the SRS schedule and the next due time moves forward
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-08 Failed review re-queues card
- **WHEN** a child answers a due card incorrectly
- **THEN** the card is scheduled for another review in the same session and is retained in the Mistake Vault flow when applicable
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

### Requirement: Child-scoped vocabulary access

The system SHALL enforce row-level security so a child can read and mutate only their own vocabulary cards, while a parent can read cards for children in their household and cannot mutate a child's review state.

#### Scenario: SCEN-VOC-09 Cross-child vocabulary read blocked
- **WHEN** child A requests vocabulary cards belonging to child B
- **THEN** the system returns no rows for child B
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-10 Parent reads household vocabulary
- **WHEN** a parent requests vocabulary cards for a child they own
- **THEN** the system returns that child's cards without exposing other households
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

#### Scenario: SCEN-VOC-12 Parent cannot mutate review state
- **WHEN** a parent attempts to update a child's `srs_state` directly
- **THEN** the database rejects the write and the card's scheduling state is unchanged
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts

### Requirement: Source sentence context

A vocabulary card created from the reader SHALL retain the source article identifier and the sentence containing the word when those values are available.

#### Scenario: SCEN-VOC-11 Context captured on save
- **WHEN** a child saves a word from an exam-profile article
- **THEN** the card stores the article identifier and the containing sentence
- **Verify:** npx vitest run tests/unit/prep-vocabulary.test.ts

### Requirement: Legacy vocabulary preservation

Upgrading from the localStorage `hw-vocabulary-v1` collection SHALL NOT delete or silently attribute existing entries; importing legacy English entries into a child's Supabase cards SHALL require an explicit child action, and unsupported Chinese entries SHALL remain readable in the legacy collection.

#### Scenario: SCEN-VOC-13 Legacy entries preserved on upgrade
- **WHEN** a child opens the reader with existing `hw-vocabulary-v1` entries and does not import them
- **THEN** all legacy entries remain in localStorage and the Supabase collection starts empty

#### Scenario: SCEN-VOC-14 Legacy import is explicit
- **WHEN** a child confirms import of English legacy entries
- **THEN** those English entries are attributed to the signed-in child, duplicates are not created, and Chinese entries remain in the legacy collection
- **Verify:** npx vitest run tests/unit/reading-exam-profiles.test.ts

