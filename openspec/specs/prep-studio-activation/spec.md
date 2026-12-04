# prep-studio-activation Specification

## Purpose
Controls whether and how a child participates in Prep Studio, including prep tracks and weekday/weekend practice quotas, without changing the experience of children who have not enabled prep.
## Requirements
### Requirement: Per-child Prep activation

The system SHALL store Prep activation per child with `prep_enabled` defaulting to `false`, `prep_tracks` restricted to the values `ssat` and `toefl`, and an integer weekday daily target of 30–35 minutes.

#### Scenario: SCEN-ACT-01 New child defaults to prep disabled
- **WHEN** a child record is created without Prep fields
- **THEN** the child has `prep_enabled = false`, no Prep tracks, and the default weekday target of 30 minutes
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

#### Scenario: SCEN-ACT-02 Parent enables Prep with tracks
- **WHEN** a parent sets `prep_enabled = true` and selects `ssat` and/or `toefl`
- **THEN** the system persists exactly the selected tracks and rejects any value outside `ssat` and `toefl`
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

### Requirement: Pacing quotas

The system SHALL support a weekday `Adaptive Daily Mix` target within 30–35 minutes and an optional weekend `Section Block` target within 40–60 minutes, and SHALL reject out-of-range values.

#### Scenario: SCEN-ACT-03 Weekday target outside range rejected
- **WHEN** a parent submits a weekday target of 45 minutes
- **THEN** the system rejects the update with a validation error and leaves the stored value unchanged
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

#### Scenario: SCEN-ACT-04 Weekend section block optional
- **WHEN** a parent leaves the weekend target empty and enables Prep
- **THEN** the child receives the weekday Adaptive Daily Mix only and no automatic weekend Section Block
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

### Requirement: Disabled Prep is invisible

The system SHALL NOT expose any Prep entry point, Prep data, or Prep UI change to a child whose `prep_enabled` is `false`.

#### Scenario: SCEN-ACT-05 Disabled child sees unchanged home
- **WHEN** a child with `prep_enabled = false` opens the child home screen
- **THEN** no Prep entry, Prep navigation item, or Prep data request is rendered
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

#### Scenario: SCEN-ACT-06 Enabled child sees Prep entry
- **WHEN** a child with `prep_enabled = true` opens the child home screen
- **THEN** a single Prep entry is shown alongside the existing homework experience
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

### Requirement: Parent-only configuration

The system SHALL allow only a parent who owns the child to change Prep activation, tracks, and quotas; children MUST NOT be able to change these settings.

#### Scenario: SCEN-ACT-07 Child attempts to change activation
- **WHEN** an authenticated child submits a Prep activation change for their own record
- **THEN** the system rejects the mutation and keeps the parent-configured values
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

#### Scenario: SCEN-ACT-08 Parent outside household attempts change
- **WHEN** a parent who does not own the child submits a Prep setting change
- **THEN** the system rejects the mutation and reveals no child data
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

#### Scenario: SCEN-ACT-10 Child cannot update Prep columns directly
- **WHEN** an authenticated child writes `prep_enabled`, `prep_tracks`, `prep_daily_minutes`, or `prep_weekend_minutes` directly on their own `children` row
- **THEN** the database rejects the write and the parent-configured values remain unchanged
- **Verify:** npx vitest run tests/unit/prep-rls-policies.test.ts

### Requirement: Quota drives daily mix size

The system SHALL use the configured weekday or weekend target as the time budget for the corresponding `Adaptive Daily Mix` and `Section Block` session, and SHALL NOT silently exceed the stored budget by more than one item.

#### Scenario: SCEN-ACT-09 Weekday budget respected
- **WHEN** the assembled Adaptive Daily Mix reaches the configured weekday target
- **THEN** the system stops adding items, allowing at most one final item to complete the current drill
- **Verify:** npx vitest run tests/unit/prep-activation.test.ts

