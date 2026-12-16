# MeetWise Backend

MeetWise is a self-hosted backend that turns a meeting into reviewed, traceable actions. It keeps the meeting record, the transcript it came from, the analysis derived from that transcript, and the human approval that turns an item into an action, all in one scoped workflow. It is meant to run on one organization's own infrastructure.

**Status:** Phase 1–7 implementation candidate. Hosted CI has verified the API, worker, PostgreSQL and Redis on disposable fixtures. Live-provider acceptance and production configuration remain incomplete. See [What is verified](#what-is-verified) and [Known gaps](#known-gaps).

## Why it exists

A task that comes out of a meeting usually loses its context the moment it is created. The ticket has no link to the sentence that produced it, no record of who approved it, and no way to tell whether the extraction ran against the current transcript revision.

MeetWise keeps that chain: transcript revision, extracted item, evidence, review decision, execution attempt. Transcripts and model output are treated as untrusted input. Administrative access does not by itself grant access to private meeting content, and it does not grant permission to act in an external system.

## What the code does today

The layers have different depth. Each item below is source code in this repository, not a promise of a running feature.

- **Setup and identity.** First-owner bootstrap, a setup wizard with drafts and activation, canonical system roles, and department memberships scoped to a department.
- **Authentication.** Cookie-based access tokens, Argon2 password hashing, per-device refresh session families, password change and reset, account activation by invite, administrative reset, and a separate owner-recovery CLI.
- **Meetings.** Creation with scope and visibility policies, read by id, manual scheduling and rescheduling with versioned revisions, cancellation requests and decisions, assignment and transfer policies, and lifecycle and membership-expiry rules.
- **Capture and transcripts.** Capture session policy, an opt-in Vexa gateway with durable dispatch claims and signed completion receipts, transcript ingestion with inbox receipts, segment revisions and encrypted transcript storage.
- **Analysis and review.** Analysis run state with claim, repair and settle outcomes, analysis items with evidence records, duplicate-candidate review, and item review with approve, edit and reject policies. An opt-in Gemini adapter and protected review APIs connect extraction, encrypted evidence, edit/reject, approval and signed bulk confirmation.
- **Asynchronous work.** A Postgres outbox and inbox with durable receipts, a BullMQ publisher, notification creation and delivery with retry scheduling and stuck-delivery recovery, and an SMTP adapter.
- **External actions.** A dispatch state machine with lease fencing, attempt tracking, unknown-outcome reconciliation policies and opt-in GitHub/Jira creation adapters.
- **Export.** Protected transcript export requests, JSON and CSV rendering, encrypted local object storage, download auditing and a generation worker.

## Engineering decisions worth reading

**Transcripts are encrypted per record, with the binding in the associated data.** `libs/meetings/src/infrastructure/transcript-envelope.ts` seals each record with a fresh AES-256-GCM data key, wraps that key with a versioned key-encryption key, and binds the ciphertext to the record id, purpose, meeting id and bot session id. A sealed record cannot be moved to another meeting or reused for another purpose without failing authentication, and key rotation is a key-version change rather than a re-encryption of the corpus.

**An external action can end in UNKNOWN, and that is a state, not an error.** `libs/external-actions/src/domain/external-execution.policy.ts` models dispatch as `PENDING → DISPATCHING → SUCCEEDED | RETRYABLE_FAILED | PERMANENT_FAILED | UNKNOWN`. A dispatch whose outcome was never confirmed is parked in `UNKNOWN` and can only leave it through an explicit resolve command that records what was found, or through manual resolution. The code refuses to retry a call that might already have happened.

**Approval is bound to evidence and version.** `libs/meetings/src/domain/analysis-review.policy.ts` will only approve an item when the reviewer is authorized, access is verified, evidence is valid, the item version matches the one the reviewer saw, and the review revision is recorded. The approved snapshot is then immutable.

**Refresh tokens are single-use per device family.** `apps/api/src/modules/auth/services/session-family.service.ts` rotates the stored hash under a row lock and revokes the whole family when a refresh token that does not match the stored hash is presented. A stolen token that is used after the real client rotated it kills the session instead of extending it.

**Outbox instead of queue writes inside a request.** Domain events are committed to Postgres with the state change and published to BullMQ afterwards, with inbox receipts on the consumer side. Delivery is at least once, so every consumer has to be idempotent, and stuck deliveries are recovered rather than assumed lost.

**Cookie auth comes with an origin guard.** `AuthOriginGuard` rejects state-changing requests whose `Origin` header is not the configured `WEB_APP_URL`, because the session cookie would otherwise be sent by any site.

## Stack

- Node.js 24, TypeScript 5.9, NestJS 11 for the API, worker, bootstrap and recovery apps
- PostgreSQL 17 with Prisma 7.10
- Redis 7 with BullMQ 5 and ioredis for queues and retries
- Argon2 for password hashing, `node:crypto` for transcript envelopes
- Swagger for the API surface, Jest and `node:test` for tests

## Layout

```text
apps/api/               HTTP API and feature modules (auth, onboarding, departments, meetings, settings)
apps/worker/            Worker entry point and processors (auth, system, transcript)
apps/bootstrap/         First-owner bootstrap CLI
apps/recovery/          Owner-recovery CLI
libs/meetings/          Meeting, capture, transcript, analysis, review, notification and export logic
libs/external-actions/  Dispatch policy, execution service and provider port
libs/security/          Password reset token service and CLI scripts
libs/infrastructure/    Config, database, Redis, queue, mail and health
prisma/                 Schema and migration sources
contracts/openapi.yaml  Design contract; each operation declares its own status
test/                   Offline, security, integration and E2E harnesses
deployment/docker/      Development Dockerfiles
```

## Run it

Prerequisites: Node.js 24 and npm. PostgreSQL 17 and Redis 7 are needed for the API and worker to run. Docker is optional.

```bash
npm ci
npx prisma generate
```

`prisma generate` has to run before anything imports the database layer, including the offline tests. The generated client is intentionally not committed.

### Offline checks (no database, no Redis)

```bash
npm run test:meetings
npm test -- --runInBand
npm run test:security
npm run typecheck
npm run lint
npm run schema:validate:offline
npm run build
```

### Full stack in Docker

```bash
npm run init:local-env -- --password-reset-ttl YOUR_APPROVED_SECONDS
docker compose -f docker-compose.dev.yml up --build
```

The initializer creates a new private `.env` with independent secrets and refuses to overwrite an existing file. Choose the TTL explicitly and review SMTP and origin settings. The compose file starts PostgreSQL 17 on `127.0.0.1:6000`, Redis 7 on `127.0.0.1:6379`, the API on `127.0.0.1:3000`, and the worker. A separate migration service must succeed before API and worker startup. Swagger UI is at `/docs` outside production, and health checks are at `/health/live` and `/health/ready`.

### Database backup and synthetic restore rehearsal

For a database-only backup of the explicitly identified local Compose PostgreSQL container, use its full 64-character container ID. Run from a private directory on encrypted storage:

```bash
node scripts/local-postgres-backup.cjs backup FULL_CONTAINER_ID ./new-private-backup
node scripts/local-postgres-backup.cjs verify ./new-private-backup
node scripts/local-postgres-backup.cjs rehearse FULL_CONTAINER_ID ./new-private-backup --synthetic-only
```

The tool never overwrites a bundle, validates the custom-format archive using pg_restore, records a SHA-256 checksum, and restores only into a new randomized rehearsal database. The rehearsal requires a synthetic data set; it never activates a restored database or drops the original. A failed backup can leave an incomplete directory and a failed rehearsal can leave a new scratch database for explicit operator cleanup. A checksum detects accidental corruption, not malicious tampering. Database backups contain sensitive data even when some application columns are encrypted; protect access and separately back up the actual encryption keyring, export object storage and required private configuration. No retention interval or automatic removal is assumed.

**Do not use this rehearsal command to recover live data.** Production recovery must first enter restore quarantine, validate keys, replay the authoritative external deletion journal, and check retention decisions before opening API/worker access. Those gates remain incomplete.

### Running without Docker

Start PostgreSQL and Redis yourself, point `DATABASE_URL`, `REDIS_HOST` and `REDIS_PORT` at them, then:

```bash
npx prisma migrate deploy
npm run start:dev          # API
npm run start:worker:dev   # worker, separate process
```

### First owner and recovery

```bash
npm run build
npm run setup:token        # first-owner bootstrap, needs a migrated database
npm run owner:recovery     # owner recovery, same requirement
```

Both are operator commands, not smoke tests. They refuse to run without the built apps and a configured database.

### Configuration

`.env.example` lists every variable. The ones without which nothing starts:

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_HOST`, `REDIS_PORT` | Redis endpoint used by BullMQ and health checks |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `PASSWORD_RESET_SECRET` | Must be set, must differ from each other; blank values fail validation |
| `WEB_APP_URL` | Trusted origin for cookie-authenticated writes |
| `SMTP_*` | Outgoing mail for notifications and invitations |

### Enable mixed-language analysis

In the private runtime configuration at `PHASE7_SECRETS_FILE`, append
`-mixed-v1` to the existing `gemini.promptVersion`. Keep the other Gemini
settings fixed during this rollout.
Deploy the new code to every worker first. Stop workers using the old prompt
configuration before starting workers with the new configuration. The same
workers admit and process runs. They accept the new prompt and its exact
predecessor, using the instruction text for each run's pinned version.
Before rolling workers back to the predecessor-only configuration, stop
admitting new-version runs and let existing new-version runs finish.

`gemini.analysisLanguage` sets the requested language for extraction titles and
descriptions. The mixed prompt tells Gemini to consider Arabic, Egyptian Arabic,
and English together and preserve technical terms. Local validation rejects
quotes that do not occur verbatim in the pinned source segment.

## What is verified

[Hosted verification run 47766179660](https://github.com/abdelrahman-abusleem/meetwise-backend/actions/runs/47766179660) passed on implementation commit `9411a56e7478` using disposable fixtures.

| Check | Result |
| --- | --- |
| PostgreSQL / Redis HTTP E2E | 268 tests across 19 suites passed |
| Jest | 262 tests across 25 suites passed |
| Security integration | 26 tests across 4 suites passed |
| Schema, client generation, lint, strict typechecks and build | Passed |
| Meetings, security, persistence, infrastructure and embedded PostgreSQL | Passed |

The previous full verification ran on the separate verification branch. The public quality workflow now runs the six required checks directly against pull requests to `main`. These are synthetic acceptance checks, not evidence of real provider operations.

## Meeting management

Meeting management uses `POST /meetings/{meetingId}/transfers` with a quoted
`If-Match` version, `Idempotency-Key`, and `{newMeetingAdminId, reason}`. Only
global management or the meeting department's ADMIN can transfer management.
The creator and independently granted transcript permissions remain unchanged.
An existing target REVIEWER/APPROVER assignment must be revoked first.

Reviewer and approver assignments can be revoked through
`DELETE /meetings/{meetingId}/reviewer-assignments/{userId}` and
`DELETE /meetings/{meetingId}/approver-assignments/{userId}` with
`Idempotency-Key`. Revocation prevents future review/approval; previous immutable
approval snapshots remain. Replaying a completed revocation preserves a later
regrant. A former role holder with an independent transcript grant remains a
VIEWER. Department ADMIN and global roles manage approvers; delegated meeting
administrators manage reviewers only. GENERAL requires global management.

## Google Calendar

Apply the database migrations and enable the Phase 7 runtime for both the API and worker.
In the protected Phase 7 secrets JSON, set `googleCalendar.clientId`,
`googleCalendar.clientSecret`, `googleCalendar.redirectUri`, and
`googleCalendar.keyring`. The keyring contains `activeVersion` and a `keys` map
of version names to base64-encoded 32-byte encryption keys. Keep previous
key versions available while stored credentials and cursors use them.
The redirect URI must exactly match the deployed HTTPS API callback at
`/calendar/oauth/google/callback` and the URI registered with Google.
Enable the Google Calendar API and authorize only the `calendar.events.readonly`
scope. [Google OAuth configuration](https://developers.google.com/identity/protocols/oauth2/web-server)

From a signed-in browser on the API origin, open `/calendar/oauth/google/start`
and authorize the primary calendar. `GET /calendar/connections` returns the
connection ID. For each scheduled MeetWise meeting to track, submit
`{connectionId,eventId}` to `POST /meetings/{id}/calendar-binding` using the
provider ID of the timed event or the specific recurring instance. Use the
configured web origin on writes. Each instance has its own MeetWise meeting
and lifecycle. The worker polls incrementally and a manual sync can be queued
through `POST /calendar/connections/{id}/sync`.

Calendar owns the time of a bound meeting. Keep the Meet URL configured in
MeetWise. Unlink an occurrence before rescheduling it manually. Revoked
consent, a disconnected account, cancelled source events, or management
transfer preserve the last MeetWise schedule and create an in-app notice.

## Known gaps

- Production startup composition, consent and retention authorities, real credentials and key management remain incomplete; opt-in modules are not enabled by default.
- Vexa live capture, stop/reconciliation and safe recurring-link reuse require additional implementation and a separately authorized live trial.
- Google Calendar requires an authorized live consent trial. Remaining management and lifecycle routes are still under verification.
- Real Gemini, GitHub, Jira and SMTP provider calls have not been verified in a live acceptance run.
- The local installer and database-only backup rehearsal are development tools; production restore quarantine, deletion-journal replay, key/object recovery and retention policy are not complete.
- Phase 1–7 final acceptance has not been signed off. Passing CI and merging this candidate do not waive these gates.

## License

No license file is included. Until one is added, the default is all rights reserved.
