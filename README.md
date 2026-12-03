# MeetWise Backend

MeetWise is a self-hosted backend that turns a meeting into reviewed, traceable actions. It keeps the meeting record, the transcript it came from, the analysis derived from that transcript, and the human approval that turns an item into an action, all in one scoped workflow. It is meant to run on one organization's own infrastructure.

**Status:** backend source with offline verification. The API, worker and CLIs build, and the domain, application and security suites pass from a clean clone. No database-backed run, live meeting capture, email delivery or external-provider action has been verified yet. See [What is verified](#what-is-verified) and [Known gaps](#known-gaps).

## Why it exists

A task that comes out of a meeting usually loses its context the moment it is created. The ticket has no link to the sentence that produced it, no record of who approved it, and no way to tell whether the extraction ran against the current transcript revision.

MeetWise keeps that chain: transcript revision, extracted item, evidence, review decision, execution attempt. Transcripts and model output are treated as untrusted input. Administrative access does not by itself grant access to private meeting content, and it does not grant permission to act in an external system.

## What the code does today

The layers have different depth. Each item below is source code in this repository, not a promise of a running feature.

- **Setup and identity.** First-owner bootstrap, a setup wizard with drafts and activation, canonical system roles, and department memberships scoped to a department.
- **Authentication.** Cookie-based access tokens, Argon2 password hashing, per-device refresh session families, password change and reset, account activation by invite, administrative reset, and a separate owner-recovery CLI.
- **Meetings.** Creation with scope and visibility policies, read by id, cancellation requests and decisions, assignment and transfer policies, and lifecycle and membership-expiry rules.
- **Capture and transcripts.** Capture session policy, a bot-join port for a meeting bot, transcript ingestion with inbox receipts, segment revisions and encrypted transcript storage.
- **Analysis and review.** Analysis run state with claim, repair and settle outcomes, analysis items with evidence records, duplicate-candidate review, and item review with approve, edit and reject policies. There is no model call in this layer yet; it is the state, evidence and approval machinery the extraction step will plug into.
- **Asynchronous work.** A Postgres outbox and inbox with durable receipts, a BullMQ publisher, notification creation and delivery with retry scheduling and stuck-delivery recovery, and an SMTP adapter.
- **External actions.** A dispatch state machine with lease fencing, attempt tracking and unknown-outcome reconciliation.
- **Export.** Export requests, JSON and CSV rendering, a local object store, download auditing and a generation worker.

## Engineering decisions worth reading

**Transcripts are encrypted per record, with the binding in the associated data.** `libs/meetings/src/infrastructure/transcript-envelope.ts` seals each record with a fresh AES-256-GCM data key, wraps that key with a versioned key-encryption key, and binds the ciphertext to the record id, purpose, meeting id and bot session id. A sealed record cannot be moved to another meeting or reused for another purpose without failing authentication, and key rotation is a key-version change rather than a re-encryption of the corpus.

**An external action can end in UNKNOWN, and that is a state, not an error.** `libs/external-actions/src/domain/external-execution.policy.ts` models dispatch as `PENDING → DISPATCHING → SUCCEEDED | RETRYABLE_FAILED | PERMANENT_FAILED | UNKNOWN`. A dispatch whose outcome was never confirmed is parked in `UNKNOWN` and can only leave it through an explicit resolve command that records what was found, or through manual resolution. The code refuses to retry a call that might already have happened.

**Approval is bound to evidence and version.** `libs/meetings/src/domain/analysis-review.policy.ts` will only approve an item when the reviewer is authorized, access is verified, evidence is valid, the item version matches the one the reviewer saw, and the review revision is recorded. The approved snapshot is then immutable.

**Refresh tokens are single-use per device family.** `apps/api/src/modules/auth/services/session-family.service.ts` rotates the stored hash under a row lock and revokes the whole family when a refresh token that does not match the stored hash is presented. A stolen token that is used after the real client rotated it kills the session instead of extending it.

**Outbox instead of queue writes inside a request.** Domain events are committed to Postgres with the state change and published to BullMQ afterwards, with inbox receipts on the consumer side. Delivery is at least once, so every consumer has to be idempotent, and stuck deliveries are recovered rather than assumed lost.

**Cookie auth comes with an origin guard.** `AuthOriginGuard` rejects state-changing requests whose `Origin` header is not the configured `WEB_APP_URL`, because the session cookie would otherwise be sent by any site.

## Stack

- Node.js 24, TypeScript 5.9, NestJS 11 for the API, worker, bootstrap and recovery apps
- PostgreSQL 17 with Prisma 7.10 (44 models, 21 migrations)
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
cp .env.example .env        # fill every blank secret before starting
docker compose -f docker-compose.dev.yml up --build
```

The compose file starts PostgreSQL 17 on `127.0.0.1:6000`, Redis 7 on `127.0.0.1:6379`, the API on port `3000`, and the worker. The API container runs `prisma generate`, `prisma migrate deploy` and the dev server; the worker does the same for its own process. Swagger UI is at `/docs` outside production, and health checks are at `/health/live` and `/health/ready`.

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

## What is verified

Run from a clean clone on Node 22.23 (the project targets Node 24) after `npm ci` and `npx prisma generate`:

| Check | Command | Result |
| --- | --- | --- |
| Domain and application suite | `npm run test:meetings` | 1384 tests, 1384 pass |
| Jest specs | `npm test -- --runInBand` | 25 suites, 261 tests pass |
| Security checks | `npm run test:security` | 100 tests across 6 checks, all pass |
| Types | `npm run typecheck` | clean for all five entry points |
| Lint | `npm run lint` | clean |
| Prisma schema | `npm run schema:validate:offline` | valid |
| Build | `npm run build` | api, worker, bootstrap and recovery compile |

## Known gaps

- Nothing has been run against a real database or Redis in this snapshot: `prisma migrate deploy`, the API, the worker and the queue consumers are unverified at runtime.
- Integration and E2E suites exist (`npm run test:integration`, `npm run test:e2e`, 16 API E2E specs) but they start disposable PostgreSQL and Redis containers through Docker, so they are not part of the offline run.
- No CI workflow is published in this repository, so there is no hosted build status.
- Capture and external actions are ports without live adapters: there is no meeting-bot provider, no model provider for analysis, and no destination provider for actions.
- Email goes through a Nodemailer adapter that has not delivered a real message.
- Export still needs source selection and download authorization completed.
- Some API routes and worker bindings for the analysis and export features are not registered yet, even where the underlying service exists.

## License

No license file is included. Until one is added, the default is all rights reserved.
