# MeetWise Backend

MeetWise is a self-hosted backend that turns a meeting into reviewed, traceable actions. It keeps the meeting record, the transcript it came from, the analysis derived from that transcript, and the human approval that turns an item into an action, all in one scoped workflow. It is meant to run on one organization's own infrastructure.

**Status:** Phase 1–7 implementation complete for all provider-independent and synthetic-verified requirements (`81` `IMPLEMENTED_LOCAL` non-wizard operations in `contracts/openapi.yaml`). Full Linux unit/embedded/POSIX suites, Docker PostgreSQL 17 + Redis security integration, and E2E verification have passed on disposable fixtures. Live-provider acceptance (Google Calendar, Google Meet / Vexa, Gemini, GitHub, Jira, SMTP with real credentials and participant consent) remains a separate external gate. See [What is verified](#what-is-verified) and [Live acceptance prerequisites](#live-acceptance-prerequisites).

## Why it exists

A task that comes out of a meeting usually loses its context the moment it is created. The ticket has no link to the sentence that produced it, no record of who approved it, and no way to tell whether the extraction ran against the current transcript revision.

MeetWise keeps that chain: transcript revision, extracted item, evidence, review decision, execution attempt. Transcripts and model output are treated as untrusted input. Administrative access does not by itself grant access to private meeting content, and it does not grant permission to act in an external system.

## What the code does today

The layers have different depth. Each item below is source code in this repository, not a promise of a running feature.

- **Setup and identity.** First-owner bootstrap, a setup wizard with drafts and activation, canonical system roles, and department memberships scoped to a department.
- **Authentication.** Cookie-based access tokens, Argon2 password hashing, per-device refresh session families, password change and reset, account activation by invite, administrative reset, and a separate owner-recovery CLI.
- **Meetings & management.** Creation with scope and visibility policies, read/list/patch (`PATCH /meetings/{meetingId}` with `If-Match`), manual scheduling and rescheduling with versioned revisions, durable management transfer (`POST /meetings/{meetingId}/transfers`), cancellation requests and decisions (including `REASSIGN` and post-start `IN_PROGRESS` `MW-043` stop semantics), reviewer/approver assignment and audited revocation, and explicit audited transcript access grants/revocations (`MW-025`: `POST/DELETE /meetings/{meetingId}/transcript-access`).
- **Google Calendar (`MW-016`).** OAuth 2.0 PKCE (`calendar.events.readonly`), encrypted credential and `syncToken` storage, incremental sync with `410 Gone` full-resync recovery, recurring series & individual occurrence binding, rescheduling/cancellation handling, and background worker synchronization.
- **Vexa capture lifecycle & transcripts (`MW-032` / `MW-043`).** Explicit durable capture consent (`GRANT`/`REVOKE`), bounded Auto-Join dispatch worker, mid-call capture stop (`POST /meetings/{meetingId}/capture/stop`), partial transcript preservation (`RECEIVING -> PARTIAL`), late-callback fencing via `schedule_version`, crash-stuck `DISPATCHING` promotion & `UNKNOWN` reconciliation, signed webhook verification (`POST /webhooks/vexa/{connectionId}`), encrypted transcript ingestion, and explicit-consent transcript reading (`GET /meetings/{meetingId}/transcript`).
- **Speaker identity (`MW-017`).** Provider speaker ingestion, participant association (`GET/POST /meetings/{meetingId}/participants`), `VERIFIED`/`SUGGESTED`/`AMBIGUOUS`/`UNRESOLVED` status tracking, authorized human correction (`GET /meetings/{meetingId}/speakers`, `PATCH /meetings/{meetingId}/speakers/{mappingId}`), immutable correction audit history, and preservation of original transcript evidence.
- **Long-transcript & mixed-language analysis (`MW-015` / `MW-018`).** Durable chunked planning, token-budget enforcement, crash recovery, versioned job redrive, overflow review batches, per-run Arabic/English output language selection (`POST /meetings/{meetingId}/analysis-runs` with `analysisOutputLanguage: 'ar' | 'en'`), mixed Arabic/English technical terminology preservation, and verbatim evidence verification.
- **Duplicate detection, review & approval (`MW-021`).** Keyed HMAC-SHA256 exact/normalized Arabic+English title fingerprinting (zero plaintext leakage), visibility-isolated candidate discovery (`GET /analysis-items/{itemId}/duplicates`), explicit human decisions (`POST /analysis-items/{itemId}/duplicates/decision`), canonical item edit/approve/reject (`PATCH /analysis-items/{itemId}`, `POST /analysis-items/{itemId}/{approve,reject}`), zero-execution `LINK_EXISTING` references, immutable approval snapshots, and signed preview/confirm bulk internal approval (`POST /meetings/{meetingId}/approve-remaining/{preview,confirm}`).
- **Asynchronous work.** Postgres outbox and inbox with durable receipts, BullMQ publisher, notification creation and delivery (`GET /notifications`, `POST /notifications/{notificationId}/read`) with retry scheduling and stuck-delivery recovery, and SMTP delivery adapter.
- **External actions & optional CRM (`MW-031`).** Dispatch state machine with lease fencing, attempt tracking, `UNKNOWN` reconciliation and audited operator resolution (`GET /executions/{executionId}`, `POST /executions/{executionId}/{retry,resolve-unknown}`), opt-in GitHub/Jira creation adapters, and provider-independent `CrmAdapterPort` (`UnconfiguredCrmAdapter`) allowing `SALES` to operate end-to-end without a mandatory CRM provider.
- **Directory, audit & integrations.** Scoped department directory (`GET /departments`), user directory and safe role/active management with atomic last-`OWNER` protection (`GET/PATCH /users`), redacted metadata-only audit event feed (`GET /audit-events`), SSRF-validated masked integration connections (`GET/POST /integrations/connections`, `POST /integrations/connections/{connectionId}/test`), and protected encrypted transcript exports (`POST /meetings/{id}/exports`, `GET /exports/{id}`, `GET /exports/{id}/download`).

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

Synthetic verification on `feat/phase1-7-delivery` (all checks run on Node.js 24 with zero weakened security/POSIX invariants):

| Check | Environment | Result |
| --- | --- | --- |
| Schema validation, Prisma client generation, ESLint, 5 strict typecheck targets, 4 NestJS builds | Local Node 24 | Passed (`0` errors, `0` warnings) |
| Jest unit & OpenAPI contract suites | Local Node 24 | `37/37` suites (`332/332` tests) passed |
| Infrastructure, OpenAPI structural/R04 security & source-tree suites | Local Node 24 | `68/68` tests passed (`81` `IMPLEMENTED_LOCAL` non-wizard operations) |
| Security advisory & offline persistence/migration-manifest suites | Local Node 24 | `100/100` security + `10/10` persistence tests passed |
| POSIX `O_DIRECTORY`/`O_NOFOLLOW`/symlink export & all `13` embedded PostgreSQL suites (incl. failure-injection matrix) | Linux Node `v24.18.0` container | `10/10` POSIX export + `104/104` embedded/domain tests passed |
| Security integration suite (`worker-crash`, `password-reset`, `system-worker`, `protected-transcript-export`) | Docker Redis | `4/4` suites (`26/26` tests) passed |
| PostgreSQL 17 / Redis HTTP & worker E2E suites (non-POSIX) | Docker PostgreSQL 17 + Redis | `22/22` suites (`292/292` tests) passed |
| Hosted Linux CI (`mw/build`, `mw/typecheck`, `mw/lint`, `mw/unit`, `mw/security`, `mw/e2e`) | GitHub Actions Ubuntu Linux | Required on PR to `main` (covers all `24` E2E suites including the `2` POSIX export E2E suites) |

These are synthetic acceptance checks, not evidence of live external provider operations.

## Vexa capture lifecycle & consent (`MW-032` / `MW-043`)

Configure `vexa.connections[]` in `PHASE7_SECRETS_FILE` (`connectionId`, `baseUrl`, `botToken`, `transcriptToken`, `botName` <= 80 UTF-8 bytes, `webhookSecret`, `providerUserId`, `transcriptionProvider`) and set `PHASE7_VEXA_PAGE_SIZE <= 100`.

1. Grant durable capture consent (`POST /meetings/{meetingId}/capture-consent` with `action: 'GRANT'`, `policyVersion`, `jurisdiction`, `disclosureMode`, `Idempotency-Key`, and `Origin`) before a scheduled meeting becomes due. Without `GRANTED` consent, the capture worker refuses to dispatch.
2. The worker (`VexaCaptureWorkerDispatcher`) auto-joins due `SCHEDULED` meetings, tracks provider status, promotes crash-stuck `DISPATCHING` rows to `UNKNOWN`, reconciles aged `UNKNOWN` dispatches via `GET /meetings` (zero blind retries), and processes signed completion webhooks at `POST /webhooks/vexa/{connectionId}`.
3. Revoking consent (`action: 'REVOKE'`), stopping capture (`POST /meetings/{meetingId}/capture/stop`), or approving post-start cancellation transitions `IN_PROGRESS` meetings to `ENDED`, increments `schedule_version` (fencing late callbacks/ingestion), marks `RECEIVING` transcripts as `PARTIAL`, and enqueues a durable stop command executed via `DELETE /bots/google_meet/{nativeMeetingId}`.

## Live acceptance prerequisites

All provider-independent backend logic, migrations, runtime wiring, and synthetic tests are complete. Full production sign-off requires the following external inputs and live trials (never fabricated or bypassed):

1. **Google Calendar (`MW-016`):** Real Google Cloud OAuth 2.0 Web Client (`clientId`, `clientSecret`, HTTPS callback `/calendar/oauth/google/callback`, scope `calendar.events.readonly`) + live user OAuth consent + live incremental/recurring event sync test.
2. **Vexa & Google Meet (`MW-032`):** Real Vexa deployment URL, bot/transcript tokens, HMAC webhook secret, live Google Meet link, and verified participant recording consent for an authorized live S1 trial (join, partial stop, completion webhook, transcript import).
3. **Gemini API (`MW-015` / `MW-018`):** Real `PHASE7_GEMINI_API_KEY` (or `gemini.apiKey` in `PHASE7_SECRETS_FILE`) for live Arabic, English, and mixed-language long-transcript extraction verification.
4. **GitHub & Jira (`MW-031` / Phase 4):** Real scoped GitHub App/PAT token (`api.github.com`) and Jira Cloud API token (`<site>.atlassian.net`) configured in `PHASE7_SECRETS_FILE` `providerRoutes` for live issue creation and `UNKNOWN` correlation verification.
5. **SMTP & Production Operations:** Real SMTP credentials (`SMTP_*`), production KMS/secret-file custody (`TRANSCRIPT_KEYRING_FILE`, `PHASE7_SECRETS_FILE`), `0700` POSIX export directory (`PHASE7_EXPORT_ROOT`), and verified hosted GitHub Actions CI (`mw/build`, `mw/typecheck`, `mw/lint`, `mw/unit`, `mw/security`, `mw/e2e`) on the pull request to `main`.

## License

No license file is included. Until one is added, the default is all rights reserved.
