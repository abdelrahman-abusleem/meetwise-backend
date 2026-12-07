# MeetWise Backend

MeetWise is a self-hosted meeting-to-action backend for a single organization. It brings meeting records, transcript provenance, structured analysis, human review and destination-specific actions into one scoped workflow.

**Current status: Phase 1–7 implementation candidate.** Hosted verification has exercised PostgreSQL, Redis, HTTP and worker integration on disposable fixtures. The latest candidate still requires a green verification run, independent acceptance, deployment configuration, and separately authorized live provider tests.

## What it solves

Meeting notes lose context when they become tasks or sales follow-ups. MeetWise keeps source evidence, revision history and approval boundaries attached to proposed actions. Transcript and model output remain untrusted; administrative access does not automatically grant private-content access or permission to execute an external action.

## Implemented source capabilities

| Area                    | Source scope                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup and identity      | First-owner bootstrap, license-independent setup, canonical system and department roles, scoped memberships and configuration boundaries.                                                 |
| Authentication          | Per-device refresh-session families, token rotation, replay revocation, logout, password-reset protections and a separate owner-recovery CLI.                                             |
| Meetings                | Scoped creation, metadata access, cancellation and lifecycle policies, assignment and transfer rules.                                                                                     |
| Capture and evidence    | Scheduling/capture policies, encrypted transcript envelopes, revision membership, ingestion receipts and evidence-source constraints.                                                     |
| Analysis and review     | Analysis-run state and repair limits, item review/approval policies and prepared item/evidence persistence sources.                                                                       |
| Asynchronous processing | Outbox and notification repositories, delivery/recovery policies, queue-facing adapters and controlled composition tests.                                                                 |
| External actions        | Destination-scoped execution identities, attempt/lease fencing and unknown-effect reconciliation policies.                                                                                |
| Export                  | JSON/CSV rendering, private local-object storage, export request/download-audit schema sources and settled-state guards. Full source selection and authorization bindings remain pending. |

These capabilities have different integration depths. Much of the meeting-to-action pipeline is library/application source. API route and worker registration remain incomplete for some components.

## Technology

- Node.js 24 and TypeScript 5.9.
- NestJS 11 API, worker and command-line applications.
- Prisma 7.10.1 with PostgreSQL schema and migration sources.
- BullMQ 5 and ioredis for queue infrastructure.
- Cookie-based JWT authentication, Argon2 password hashing and validated DTOs.
- Nodemailer transport source, with real delivery unverified.
- Jest, Node's test runner and Python offline tooling.

The lockfile is authoritative for dependency versions. No paid provider or hosted service is required to inspect the code or run the pure offline test suites.

## Architecture

HTTP controllers handle transport concerns; application services coordinate use cases; domain policies hold state and authorization invariants. Infrastructure adapters implement persistence, queue, storage and provider boundaries through explicit contracts.

PostgreSQL is the intended source of truth. Outbox publication and queue delivery are at least once, so consumers need durable receipts and reconciliation. Provider calls must stay outside short database transactions. Domain and application code depend on focused ports, with NestJS providers composing the infrastructure adapters.

```text
apps/api/          HTTP API and feature modules
apps/worker/       Worker entry point and processors
apps/bootstrap/    First-owner bootstrap CLI
apps/recovery/     Owner-recovery CLI
libs/meetings/     Meeting, transcript, analysis, notification and export logic
libs/external-actions/  Execution policies and application services
libs/security/     Shared security controls
libs/infrastructure/  Configuration, database, Redis, health and queue support
prisma/            Schema and immutable migration sources
contracts/         Proposed and implemented API contract sections
test/              Offline, security, integration and E2E test infrastructure
scripts/           Contract validation and transcription-quality utilities
```

## Local development

Use Node.js 24 and npm. PostgreSQL and Redis are required for an actual API/worker runtime. Python 3 is needed for the optional contract and transcription-quality tools.

```bash
git clone https://github.com/abdelrahman-abusleem/meetwise-backend.git
cd meetwise-backend
npm ci --ignore-scripts
```

The lockfile records dependency versions. A fresh dependency installation was not performed for this source review. Native dependencies may require platform-specific setup.

Copy `.env.example` to a private local `.env` and replace every placeholder. Use separate random access-token, refresh-token and password-reset secrets. Never commit credentials, private keys or database dumps.

Prisma uses `prisma.config.ts` for its datasource configuration. Generated client files are intentionally untracked. The publication checks used an existing local client; clean-clone client generation and database initialization remain prerequisites for runtime development and were not executed here. Do not apply migration sources blindly to an existing installation.

After those runtime prerequisites are prepared in an authorized environment:

```bash
npm run start:dev
npm run start:worker:dev
```

First-owner setup and owner recovery have separate CLI entry points, `npm run setup:token` and `npm run owner:recovery`. They require their built applications, configured database and explicit operator authorization; they are not offline smoke commands.

## Local installation and database backup

For a new disposable development installation, create the private environment file with an explicitly chosen password-reset TTL in seconds:

```bash
npm run init:local-env -- --password-reset-ttl YOUR_APPROVED_SECONDS
docker compose -f docker-compose.dev.yml up --build
```

The initializer refuses to overwrite an existing .env and generates independent secrets. It does not start services. Choose the TTL rather than relying on an invented product default. Review SMTP and origin settings before startup. The Compose API is loopback-only; the worker and API wait for a successful migration service, rather than both running migrations concurrently. This is a development stack, not a production TLS/reverse-proxy installer.

For a database-only backup of the explicitly identified local Compose PostgreSQL container, use its full 64-character container ID. Run from a private directory on encrypted storage:

```bash
node scripts/local-postgres-backup.cjs backup FULL_CONTAINER_ID ./new-private-backup
node scripts/local-postgres-backup.cjs verify ./new-private-backup
node scripts/local-postgres-backup.cjs rehearse FULL_CONTAINER_ID ./new-private-backup --synthetic-only
```

The tool never overwrites a bundle, validates the custom-format archive using pg_restore, records a SHA-256 checksum, and restores only into a new randomized rehearsal database. The rehearsal requires a synthetic data set; it never activates a restored database or drops the original. A failed backup can leave an incomplete directory and a failed rehearsal can leave a new scratch database for explicit operator cleanup. A checksum detects accidental corruption, not malicious tampering. Database backups contain sensitive data even when some application columns are encrypted; protect access and separately back up the actual encryption keyring, export object storage and required private configuration. No retention interval or automatic removal is assumed.

**Do not use this rehearsal command to recover live data.** Production recovery must first enter restore quarantine, validate keys, replay the authoritative external deletion journal, and check retention decisions before opening API/worker access. Those gates remain incomplete.

## Offline validation

```bash
npm run test:meetings
npm test -- --runInBand --no-cache
npm run test:security
npm run typecheck
npm run lint
npm run schema:validate:offline
npm run build
```

Additional strict feature typechecks are listed in `package.json`. Builds require an available compatible generated client. The schema-validation command uses a separate configuration without a datasource, environment loading or generation hooks.

`node --test test/infrastructure/` runs local test-runner, contract and source-tree checks. Python offline tests can be run with `python -B -m unittest discover -s scripts -p 'test_s1_quality_*.py'` and `python -B -m unittest discover -s deploy/s1 -p test_toolkit.py`.

`npm run test:integration` and `npm run test:e2e` require explicitly authorized disposable PostgreSQL/Redis fixtures. They run in the separate verification branch via the Phase 7 workflow. A green older run does not establish acceptance of the current commit.

## API documentation

The API configures Swagger UI at `/docs` and its document at `/docs-json` outside production mode. An actual running, configured API is required. `contracts/openapi.yaml` also contains proposed sections; a documented path is not proof that the complete feature is registered or operational.

## Limitations and publication policy

- Database-backed synthetic verification exists; full acceptance of the current commit is pending.
- Migrations have been exercised on disposable fixtures; never apply them blindly to an existing installation.
- Live meeting capture, transcription quality, real email and external-provider actions remain unverified or gated.
- Export source selection, current content-purpose authorization, expiry configuration and final download bindings are incomplete.
- Complete API/worker composition, recovery validation and retention policies remain outstanding.
- Current hosted verification and final acceptance remain distinct release gates.

Protected transcript export, encrypted analysis outputs, approval snapshots, review revisions, execution adapters and Vexa capture candidates have concrete opt-in bindings. Production policy/key/provider configuration, other export source types, durable recovery, calendar/meeting lifecycle integration and full Phase 7 acceptance still require work.

The product-license activation implementation and key-path configuration have been removed. The historical `License` model, enums and migration sources remain to preserve existing-data upgrade compatibility. No destructive migration is included.

The dependency audit reported 18 moderate and two low affected packages, with zero high or critical findings. It exited nonzero. These findings include tooling dependency chains and Nodemailer address parsing and remain open.

## Development infrastructure

`deployment/docker/` and `docker-compose.dev.yml` provide development containers. Their commands include database services, client generation and migrations and require separate operator authorization before use. They were inspected as source and have not been executed for this snapshot.

`deploy/s1/` contains a pinned, test-only Vexa/STT preparation toolkit and local safety tests. Its lockfile describes immutable artifact inputs. The toolkit can perform downloads and infrastructure operations when explicitly invoked, so inspect its command and target safeguards before use. Public source contains no host identity, meeting URLs or credentials. Live Vexa and transcription acceptance remain gated.

Internal documentation, agent tooling, and workflow definitions are maintained locally and temporarily excluded from the public tree. This README contains the public development and implementation-status information.

## License

No repository license file is included, and `package.json` is marked `UNLICENSED`. This snapshot does not claim an open-source license grant.
