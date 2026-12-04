# prep-verbal-drills Specification

## Purpose
Delivers timed SSAT Verbal practice with explicit metaphor and analogy bridge reasoning, plus honest Skip and Guessing Flag scoring feedback.
## Requirements
### Requirement: Synonym Speed Drill

The system SHALL present synonym items one at a time with a 20–30 second per-item pacing target, optional root/affix hints, and a preference for Beck `tier_2` vocabulary.

#### Scenario: SCEN-VERB-01 Timed synonym item
- **WHEN** a child starts a Synonym Speed Drill
- **THEN** each item displays a pacing timer within the 20–30 second band and records the time spent
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-02 Hint available on request
- **WHEN** a child requests a root or affix hint on a synonym item
- **THEN** the system reveals the hint without revealing the correct answer
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

### Requirement: Analogy Bridge Drill

The system SHALL require the child to identify or construct the relationship bridge before selecting the matching option pair for analogy items.

#### Scenario: SCEN-VERB-03 Bridge step precedes options
- **WHEN** an analogy item is presented
- **THEN** the child must record a bridge relationship before the answer options become selectable
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-04 Bridge types recorded
- **WHEN** a bridge is submitted
- **THEN** the system records one of the supported bridge types such as degree, part-whole, function, antonym, or cause-effect
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

### Requirement: Skip Strategy and Guessing Flag

The system SHALL provide an explicit Skip action worth zero points and a Guessing Flag action that marks an answer as a guess subject to the `-0.25` penalty.

#### Scenario: SCEN-VERB-05 Skip records zero-point attempt
- **WHEN** a child skips an item
- **THEN** the attempt is stored with action state `skipped`, earns zero points, and is eligible for Mistake Vault capture
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-06 Guessing flag marks a guess
- **WHEN** a child answers and flags the answer as a guess
- **THEN** the attempt is stored with action state `flagged_guess` and is graded with the `-0.25` penalty when incorrect
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

### Requirement: Raw accuracy and net-score feedback

After submission, the system SHALL show both raw accuracy and SSAT net-score impact calculated as `correct - 0.25 × incorrect`, with skips contributing zero.

#### Scenario: SCEN-VERB-07 Net score after mixed attempts
- **WHEN** a child submits a drill with 8 correct, 4 incorrect, and 2 skipped items
- **THEN** the system shows raw accuracy and a net score of `8 - 0.25 × 4 = 7.00`
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-08 Guessed wrong answer penalized
- **WHEN** a child flags a guess and answers incorrectly
- **THEN** the net-score impact accounts for a `-0.25` penalty for that item
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-09 Guessed correct answer rewarded
- **WHEN** a child flags a guess and answers correctly
- **THEN** the net-score impact awards the normal correct-item point with no penalty
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

### Requirement: Verbal content status

Verbal items SHALL carry source type, item type, difficulty level, vocabulary tier, and a status of `draft`, `published`, or `archived`; only published items are eligible for child drills, and parent-private items are visible only to that household.

#### Scenario: SCEN-VERB-10 Draft item excluded from drills
- **WHEN** a child requests the daily mix
- **THEN** items in `draft` or `archived` status are excluded
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

#### Scenario: SCEN-VERB-11 Private item stays in household
- **WHEN** a parent imports a private verbal item
- **THEN** only children in that parent's household can receive that item
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

### Requirement: No predicted exam score for child

Child-facing Verbal feedback SHALL NOT display a predicted SSAT scaled score or projected test result.

#### Scenario: SCEN-VERB-12 Child sees process feedback
- **WHEN** a child completes a Verbal drill
- **THEN** the feedback shows accuracy, net-score impact, timing, and concrete explanations without a projected test score
- **Verify:** npx vitest run tests/unit/prep-verbal-scoring.test.ts

