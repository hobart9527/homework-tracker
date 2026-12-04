## MODIFIED Requirements

### Requirement: Parent diagnostic insights

A parent SHALL be able to request Prep insights for a child they own, covering accuracy by question type, Tier-2 vocabulary mastery over time, WPM trend, Skip versus Guess net-score impact, and SSAT Writing submissions with the latest rubric.

#### Scenario: SCEN-SESS-13 Parent views diagnostics
- **WHEN** a parent opens Prep insights for their child
- **THEN** the system returns question-type accuracy, vocabulary mastery, WPM trend, Skip/Guess net-score metrics, and the writing group when submissions exist
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts

#### Scenario: SCEN-SESS-14 Non-parent denied
- **WHEN** a child or unrelated parent requests another household's Prep insights
- **THEN** the system returns an authorization error and no child data
- **Verify:** npx vitest run tests/unit/prep-parent-insights-route.test.ts
