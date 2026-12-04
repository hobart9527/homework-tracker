# prep-weekly-digest Specification

## Purpose
Sends a weekly Prep summary to a household parent through the existing Telegram channel, triggered by an authenticated cron call and deduplicated per parent/week.

## ADDED Requirements

### Requirement: Cron-authenticated digest endpoint

`GET /api/prep/weekly-digest` SHALL require an `x-cron-secret` header matching `CRON_SECRET` using a timing-safe comparison. A missing server secret SHALL return 503; a wrong or absent header SHALL return 401 before any database or Telegram work. The endpoint SHALL use the service role, not a parent session.

#### Scenario: SCEN-DIG-01 Valid cron secret accepted
- **WHEN** the caller presents the configured secret
- **THEN** the route proceeds to build and send digests
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

#### Scenario: SCEN-DIG-02 Wrong or missing secret denied
- **WHEN** the header is absent or does not match
- **THEN** the route returns 401 and reads no parent or child data
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

#### Scenario: SCEN-DIG-03 Missing server secret is explicit
- **WHEN** `CRON_SECRET` is not configured
- **THEN** the route returns 503 and sends nothing
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

### Requirement: Weekly household digest content

For each parent with a Telegram chat id, the route SHALL build one message covering only that parent's `prep_enabled` children. The message SHALL include completed sessions, item attempts, accuracy, and graded writing/speaking counts for the current UTC week (Monday start). It SHALL NOT include essays, transcripts, answer keys, or another household's data.

#### Scenario: SCEN-DIG-04 Digest covers the parent's children
- **WHEN** a parent has one or more prep-enabled children
- **THEN** one message is sent per parent with a section for each child
- **Verify:** npx vitest run tests/unit/prep-weekly-digest.test.ts

#### Scenario: SCEN-DIG-05 Digest excludes private content
- **WHEN** the digest is built
- **THEN** it contains counts, accuracy and timestamps only, with no essay, transcript, or answer key text
- **Verify:** npx vitest run tests/unit/prep-weekly-digest.test.ts

#### Scenario: SCEN-DIG-06 Parents without children or chat id are skipped
- **WHEN** a parent has no prep-enabled child or no Telegram chat id
- **THEN** no message is sent and the outcome is recorded as skipped or not claimed
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

### Requirement: Idempotent delivery ledger

The route SHALL claim `(parent_id, week_start)` in `prep_weekly_digest_deliveries` with a unique constraint before sending. A repeat call for the same week SHALL not send a second message. The row SHALL end as `sent`, `skipped`, or `failed`, with a bounded error for failure, and only the service role SHALL read or write the ledger.

#### Scenario: SCEN-DIG-07 First claim sends once
- **WHEN** the cron runs for a parent/week with no prior claim
- **THEN** the row is claimed, the message is sent, and the row becomes `sent`
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

#### Scenario: SCEN-DIG-08 Duplicate run does not resend
- **WHEN** the cron runs again for the same parent/week
- **THEN** the unique claim fails and no second Telegram call is made
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

#### Scenario: SCEN-DIG-09 Send failure is recorded
- **WHEN** Telegram returns an error
- **THEN** the row becomes `failed` with a bounded error and the route reports the failure without throwing
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-route.test.ts

### Requirement: Ledger privacy

`prep_weekly_digest_deliveries` SHALL enable RLS and revoke all client grants. No authenticated or anonymous caller SHALL read or write delivery rows.

#### Scenario: SCEN-DIG-10 Client access denied
- **WHEN** an authenticated or anonymous client selects or writes the ledger
- **THEN** the database denies access
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-rls.test.ts tests/integration/prep-rls.test.ts

#### Scenario: SCEN-DIG-11 Ledger rows carry no private content
- **WHEN** a delivery row is written
- **THEN** it stores only parent, week, status, timestamp and a bounded error, never a message body containing essays or transcripts
- **Verify:** npx vitest run tests/unit/prep-weekly-digest-rls.test.ts
