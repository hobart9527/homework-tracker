# prep-parent-score-band Specification

## Purpose
Gives an owning parent an explicitly labelled, heuristic score-band estimate across the SSAT and TOEFL tracks, derived only from stored Prep attempts and rubrics, with no child-facing exposure.

## ADDED Requirements

### Requirement: Parent-only score-band endpoint

`GET /api/prep/score-band?childId=...` SHALL verify identity with `supabase.auth.getUser()`, allow only the owning parent, and return the same 401/400/403/404 authorization matrix as the parent insights route. A child session SHALL be denied. The response SHALL always carry `official: false` and the method name.

#### Scenario: SCEN-BAND-01 Owning parent receives bands
- **WHEN** the owning parent requests bands for their child
- **THEN** the response contains both track groups with `official: false` and `method: "accuracy_heuristic_v1"`
- **Verify:** npx vitest run tests/unit/prep-score-band-route.test.ts

#### Scenario: SCEN-BAND-02 Child and foreign parent denied
- **WHEN** the child itself, a non-parent, or another household's parent calls the endpoint
- **THEN** the route returns 403 before any child data is read
- **Verify:** npx vitest run tests/unit/prep-score-band-route.test.ts

#### Scenario: SCEN-BAND-03 Tampered session rejected
- **WHEN** `getSession` claims a user but `getUser()` fails or returns no user
- **THEN** the route returns 401 before any ownership or metric work
- **Verify:** npx vitest run tests/unit/prep-score-band-route.test.ts

### Requirement: TOEFL section and total bands

The endpoint SHALL derive TOEFL Reading and Listening bands from stored answer accuracy, Writing from the latest stored five-dimension rubric, and Speaking from the latest stored speaking rubric. Each section SHALL be a 0–30 band with ±3 width, and the total SHALL be the sum of section band lows and highs clamped to 0–120.

#### Scenario: SCEN-BAND-04 Accuracy-based TOEFL sections
- **WHEN** the child has Reading and Listening attempts
- **THEN** each section returns an estimated band derived from `accuracy × 30` with confidence from sample size
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

#### Scenario: SCEN-BAND-05 Rubric-based TOEFL sections
- **WHEN** the child has stored TOEFL writing or speaking rubrics
- **THEN** the section band is derived from the rubric overall mapped onto 0–30, never from a fabricated attempt count
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

#### Scenario: SCEN-BAND-06 TOEFL total band
- **WHEN** at least one TOEFL section is estimated
- **THEN** the total band is the sum of available section lows and highs clamped to 0–120, and unavailable sections do not contribute a zero
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

### Requirement: SSAT section and total bands

The endpoint SHALL derive SSAT Verbal, Quantitative and Reading bands from stored answer accuracy using `440 + accuracy × 270`, rounded to the nearest 10, with a ±30 band clamped to 440–710. The total SHALL be the sum of section band lows and highs clamped to 1320–2130.

#### Scenario: SCEN-BAND-07 Verbal and Quantitative bands
- **WHEN** the child has SSAT verbal and quantitative attempts
- **THEN** each section returns an estimated 440–710 band with confidence from sample size
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

#### Scenario: SCEN-BAND-08 Reading band includes exam quiz attempts
- **WHEN** the child has Prep reading attempts or exam-profile reading quiz answers
- **THEN** both sources contribute to the Reading band
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

#### Scenario: SCEN-BAND-09 SSAT total band
- **WHEN** at least one SSAT section is estimated
- **THEN** the total band is the sum of available section lows and highs clamped to 1320–2130
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

### Requirement: Insufficient data is explicit

A section with fewer than five answered items (or fewer than one graded rubric) SHALL return `status: "insufficient_data"`, its sample size, and a reason. It SHALL NOT return a zero, midpoint, or fabricated band.

#### Scenario: SCEN-BAND-10 Insufficient sample
- **WHEN** a section has no data or fewer than five answers
- **THEN** the section is `insufficient_data` with no `band` object
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

#### Scenario: SCEN-BAND-11 Confidence follows sample size
- **WHEN** a section has 5–9, 10–29, or 30+ answers
- **THEN** confidence is `low`, `medium`, or `high` respectively; rubric sections use 1–2 / 3+ graded responses
- **Verify:** npx vitest run tests/unit/prep-score-band.test.ts

### Requirement: No child-facing exposure

The child Prep pages and child APIs SHALL NOT call or import the score-band module, and the parent dashboard SHALL render the estimate label, method and confidence. No predicted or scaled score SHALL appear in a child response.

#### Scenario: SCEN-BAND-12 Child UI has no band
- **WHEN** the child Prep pages are rendered
- **THEN** no score-band request is made and no band value is shown
- **Verify:** npx vitest run tests/unit/prep-score-band-ui.test.ts

#### Scenario: SCEN-BAND-13 Parent dashboard labels the estimate
- **WHEN** the parent insights page renders a band
- **THEN** it shows the range, confidence, sample size, and an explicit estimate label
- **Verify:** npx vitest run tests/unit/prep-score-band-ui.test.ts
