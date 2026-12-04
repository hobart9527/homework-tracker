# prep-mistake-vault Specification

## Purpose
Captures every missed, skipped, guessed, or privately imported question in one review queue so weak skills return to the child's daily practice with an explicit root cause.
## Requirements
### Requirement: Automatic mistake capture

The system SHALL create a Mistake Vault entry when a child answers incorrectly, skips an item, flags a guess, or fails a reading question in a Prep flow.

#### Scenario: SCEN-VAULT-01 Wrong Verbal answer captured
- **WHEN** a child answers a synonym or analogy item incorrectly
- **THEN** a Mistake Vault entry is created linked to that item and attempt
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-02 Skipped item captured
- **WHEN** a child skips an item
- **THEN** a Mistake Vault entry is created with the skipped source attempt
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-03 Reading miss captured
- **WHEN** a child answers a Prep reading question incorrectly
- **THEN** a Mistake Vault entry is created for that reading question

#### Scenario: SCEN-VAULT-18 Correct flagged guess is captured
- **WHEN** a child flags a guess and answers correctly
- **THEN** a Mistake Vault entry is created because the Guessing Flag itself is review evidence
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

### Requirement: Root-cause taxonomy

Each Mistake Vault entry SHALL carry one root cause from `unknown_vocab`, `bridge_misread`, `inference_gap`, `careless`, `pacing_timeout`, or `unclassified`, defaulting to `unclassified` when the system cannot infer one.

#### Scenario: SCEN-VAULT-04 Default classification
- **WHEN** a mistake is captured without enough evidence to infer a cause
- **THEN** it is stored as `unclassified`
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-05 Learner or parent reclassifies
- **WHEN** a child or household parent selects a different root cause for an entry
- **THEN** the system stores the new root cause and uses it for future review grouping
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-06 Invalid root cause rejected
- **WHEN** a client submits a root cause outside the supported set
- **THEN** the system rejects the update and keeps the previous value
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

### Requirement: Review queue and re-drilling

The system SHALL track `next_review_at`, `review_streak`, and a status of `active` or `mastered`; due `active` entries SHALL be eligible for the next `Adaptive Daily Mix`.

#### Scenario: SCEN-VAULT-07 Due entry returns to daily mix
- **WHEN** an active Mistake Vault entry reaches its next review time
- **THEN** the entry is eligible for the next Adaptive Daily Mix assembly
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-08 Mastered entry leaves queue
- **WHEN** a child repeatedly answers the linked item correctly and the entry is marked mastered
- **THEN** the entry is excluded from the due review queue
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-09 Failed review keeps entry active
- **WHEN** a child fails a review of an active entry
- **THEN** the entry remains active and its next review time is scheduled again
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

### Requirement: CSV and text batch import

The system SHALL let a household parent import wordlists and multiple-choice questions by pasting CSV or plain text, SHALL validate each row before persistence, and SHALL report rejected rows without partial silent loss.

#### Scenario: SCEN-VAULT-10 Valid batch import
- **WHEN** a parent pastes a valid CSV containing words and questions
- **THEN** the system creates household-private entries and reports how many were imported
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-11 Invalid rows reported
- **WHEN** a batch contains rows with missing required fields
- **THEN** the response lists each rejected row and reason while importing the valid rows
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-12 Imported content stays private
- **WHEN** a parent imports private content
- **THEN** only children in that household can receive it and no other household can read it
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

### Requirement: Photo and screenshot OCR import

The system SHALL extract questions from a parent-uploaded photo or screenshot into a preview, and SHALL persist only entries the parent confirms; it SHALL NOT attempt full-book PDF parsing.

#### Scenario: SCEN-VAULT-13 Photo produces preview
- **WHEN** a parent uploads a photo of a question
- **THEN** the system returns extracted text and structured fields for review before persistence
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-14 Unconfirmed extraction discarded
- **WHEN** a parent abandons or rejects an OCR preview
- **THEN** no Mistake Vault entry is persisted from that extraction
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-15 PDF rejected
- **WHEN** a parent uploads a PDF file to the photo import path
- **THEN** the system rejects the file with an explicit unsupported-format message
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

### Requirement: Mistake Vault ownership

The system SHALL enforce row-level security so a child can read and update only their own Mistake Vault entries, and a household parent can read and manage entries for children they own.

#### Scenario: SCEN-VAULT-16 Cross-child mistake read blocked
- **WHEN** child A requests Mistake Vault entries belonging to child B
- **THEN** the system returns no rows for child B
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-17 Parent reclassifies household mistakes
- **WHEN** a parent changes the root cause of a Mistake Vault entry for a child they own
- **THEN** the mutation succeeds and the change is visible to that child's next daily mix
- **Verify:** npx vitest run tests/unit/prep-mistake-vault.test.ts

#### Scenario: SCEN-VAULT-19 Parent cannot mark a child's mistake mastered
- **WHEN** a parent calls the reclassification RPC with a status of `mastered` for a child they own
- **THEN** the database rejects the mutation and the entry's status, next review time, and review streak are unchanged
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts tests/integration/prep-rls.test.ts

