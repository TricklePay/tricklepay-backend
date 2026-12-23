# Documentation Index

This directory contains technical documentation and operational guides for the TricklePay backend service.

## What belongs in the README vs. docs/

**The main [README.md](../README.md)** is the entry point for developers and operators getting started with the service. It includes:
- Quick start and setup instructions
- High-level architecture overview ("How it works")
- API endpoint reference and example responses
- Configuration reference (environment variables)
- Running locally and testing instructions
- Project structure and contribution guidelines

**The `docs/` directory** holds focused technical documentation and operational guides that are too detailed for the README or cover specialized topics. Documents here assume the reader is already familiar with the service's basic concepts and is looking for depth on a specific area.

## Documents in this directory

The architecture overview is listed first; the remaining documents are listed alphabetically by file name, ignoring case.

- [architecture.md](architecture.md): Overview of how the poller, the `Stream` and `IndexedEvent` tables, the in-process event bus, and the HTTP routes fit together, with links to the detailed guides.
- [adding-metrics.md](adding-metrics.md): Guide to registering a new Prometheus metric (`Counter`, `Gauge`, or `Histogram`) and exposing it from `/metrics`.
- [alerting.md](alerting.md): Example Prometheus alert rules for indexer lag, consecutive failures, poll errors, a stale poll and rate limiting, with threshold rationale and runbook links.
- [api-error-codes.md](api-error-codes.md): Reference for the stable, machine-readable error codes returned in API failures, their response shape, and the log redaction behaviour that prevents sensitive information from reaching clients.
- [api-versioning.md](api-versioning.md): Stability guarantees, versioning policy, and change-management rules for the HTTP API.
- [backfill-duration.md](backfill-duration.md): Explains what determines how long an indexer backfill takes, how to estimate remaining progress, and the metric that shows it.
- [code-scanning.md](code-scanning.md): CodeQL static analysis for JavaScript and TypeScript, when it runs, and where to view alerts on GitHub.
- [CONFIGURATION.md](CONFIGURATION.md): How configuration is loaded from the process environment and the optional `.env` file, which of the two wins when they disagree, and the variables that are read outside `loadConfig()`.
- [contract-event-changes.md](contract-event-changes.md): Guide to adding or changing a contract event in the backend indexer, covering the decoder, apply, schema, fixtures and docs steps, and why unknown events are skipped silently.
- [container-image.md](container-image.md): What the two-stage Dockerfile builds, what the runtime image contains, and how the container starts; the base image tag policy; the CI build, health check and vulnerability scan; SBOMs; and the images published to GHCR on release tags.
- [connection-pool.md](connection-pool.md): Database connection pool sizing, startup configuration, and Prisma/PostgreSQL pool behavior.
- [csv-export-design.md](csv-export-design.md): Design specification for CSV export support on `GET /streams` via `Accept: text/csv` header, covering RFC 4180 compliance, field formatting, content negotiation, and spreadsheet compatibility.
- [cursor-compatibility.md](cursor-compatibility.md): Why `nextCursor` is opaque, what clients may rely on, how long cursors stay usable, and what an invalid or pre-upgrade cursor returns.
- [DATABASE.md](DATABASE.md): Supported PostgreSQL versions and compatibility requirements; this is about the database server, whereas [database-schema.md](database-schema.md) documents the tables the application creates.
- [database-migrations.md](database-migrations.md): Prisma workflow for creating, reviewing, and applying schema migrations.
- [database-outage-runbook.md](database-outage-runbook.md): Operator checklist for database outage symptoms, relevant metrics, automatic recovery behavior, and actions for unresolved event failures.
- [database-schema.md](database-schema.md): Reference for the PostgreSQL tables and Prisma models (`Stream`, `IndexedEvent`, `FailedEvent`, `IndexerState`) that store indexed stream state, audit history, and indexer progress.
- [debugging-a-stream.md](debugging-a-stream.md): SQL queries to reconstruct a single stream from its `IndexedEvent` history and spot a gap, duplicate, or over-counted balance.
- [dependency-updates.md](dependency-updates.md): How Dependabot groups and limits version updates without delaying security updates, and what the weekly canary build against the latest dependency versions does when it fails.
- [derived-figures.md](derived-figures.md): How `vested`, `withdrawable`, `locked`, and `progress` are computed on demand and why they agree with the smart contract.
- [endpoint-failure-modes.md](endpoint-failure-modes.md): Every API failure mode, the HTTP status it returns, and its machine-readable error code.
- [event-replay.md](event-replay.md): Operator guide for the event replay recovery CLI tool (`npm run replay-failed-events`), detailing how to inspect, dry-run, and reprocess failed events.
- [failed-events-retention.md](failed-events-retention.md): Recommended data retention windows and SQL cleanup instructions for pruning unresolved records from the `FailedEvent` table.
- [glossary.md](glossary.md): Terminology definitions for domain and indexer concepts, including cursors, ledgers, backfill, lag, and event application.
- [indexer-failure-policy.md](indexer-failure-policy.md): Explanation of the skip-and-record failure policy, the liveness vs. completeness trade-off, and where failed events are recorded for operator review.
- [indexer-lag.md](indexer-lag.md): Explains what the `lagLedgers` figure in `GET /status` measures, how it is calculated, what a large value does and does not imply, and how to distinguish a healthy-but-quiet indexer from one that has stopped.
- [indexer-retry-backoff.md](indexer-retry-backoff.md): Describes poll retry timing, exponential backoff, configuration bounds, and the distinction between startup failures and poll-loop retries.
- [indexer-stalled-runbook.md](indexer-stalled-runbook.md): Operator checklist for diagnosing a stalled indexer using `/status`, `/metrics`, and application logs, followed by ordered recovery steps.
- [indexer-start-ledger.md](indexer-start-ledger.md): Guide for choosing the `INDEXER_START_LEDGER` configuration value for new deployments, explaining the trade-offs between backfill duration and historical data completeness.
- [INDEXER_VERIFICATION.md](INDEXER_VERIFICATION.md): Procedure for comparing the indexed database state with on-chain state to detect drift caused by missed events or reorgs.
- [load-testing.md](load-testing.md): Guide for running the load test script that seeds 100,000 streams and benchmarks query performance (list, filters, cursor pagination, aggregations) with recorded p95 latencies and advisory thresholds.
- [local-network.md](local-network.md): Configuration and setup for running the indexer and API against a local Stellar/Soroban development network.
- [logging.md](logging.md): Pino log structure, severity levels, standard fields, and how request logs are correlated.
- [multi-contract-design.md](multi-contract-design.md) — **Proposed**: Design specification for indexing multiple stream contracts simultaneously, covering schema changes, API filters, per-contract cursors, and backward compatibility. Not yet implemented.
- [node-version-policy.md](node-version-policy.md): States the minimum supported, CI-tested, and production Node versions, and why `.nvmrc` deliberately pins the floor rather than matching the Dockerfile.
- [openapi-client-generation.md](openapi-client-generation.md): Guide for generating a typed TypeScript client from the `/docs/json` OpenAPI document, and why amount and time fields are decimal strings rather than numbers.
- [poll-tick-sequence.md](poll-tick-sequence.md): Mermaid sequence diagram of a single poll tick, from fetching a page of events through decoding, applying, recording failures, and saving the new position.
- [public-url-and-metrics-token.md](public-url-and-metrics-token.md): Setting `PUBLIC_BASE_URL` behind a reverse proxy and its effect on `/docs/json`, and scraping a `METRICS_TOKEN`-protected `/metrics` from Prometheus, with defaults and failure behaviour.
- [query-parameters.md](query-parameters.md): Decision record for repeated query parameters: why a parameter given more than once is rejected with `400` rather than silently using the first or last value.
- [rate-limiting.md](rate-limiting.md): Per-route-group rate limiting guide, including default limits, configuration, and troubleshooting for different endpoint categories (detail, list, summary).
- [repairing-missed-contract-events.md](repairing-missed-contract-events.md): Symptoms, suspect-row queries, and repair steps for stream rows that missed `topped_up` or `recipient_transferred` contract events.
- [request-ids.md](request-ids.md): Documentation on Request ID behavior, client-supplied header validation (`x-request-id`), and traceability in responses and logs.
- [request-lifecycle.md](request-lifecycle.md): End-to-end path of an HTTP request from connection through routing, validation, handlers, and response serialization.
- [request-size-limits.md](request-size-limits.md): Documentation on request body and query string size limits, including defaults, configuration, and rejection behavior.
- [resource-footprint.md](resource-footprint.md): Indicative deployment sizing, per-process Prisma connection usage, and how retained event volume affects PostgreSQL storage growth.
- [response-headers.md](response-headers.md): Table of which `Cache-Control`, `ETag`, and other headers each endpoint sets, and why, matched against the route code.
- [shutdown-ordering.md](shutdown-ordering.md): Ordered `SIGTERM`/`SIGINT` shutdown sequence and why each step must complete before the next.
- [stream-updates.md](stream-updates.md): Server-Sent Events endpoint (`GET /streams/:id/updates`) for real-time stream updates: headers, event payload, limits, timeout, and reconnection guidance.
- [test-coverage.md](test-coverage.md): How unit test coverage is measured and reported in CI, and the recorded baseline figures.
- [verification-cli-design.md](verification-cli-design.md) — **Proposed**: Design specification for the `npm run verify-streams` CLI tool that automates verification of indexed database state against on-chain state, including sampling strategies, output formats, and monitoring integration. Not yet implemented.
- [webhook-design.md](webhook-design.md) — **Proposed**: Design specification for webhook notification system that delivers real-time stream events (created, withdrawn, cancelled) to registered HTTP endpoints with HMAC signatures, automatic retries, and SSRF protection. Not yet implemented.

## When to add a new document here

Add a new file to `docs/` when:
- The topic is too detailed for the main README (e.g., complete schema field descriptions, detailed operational procedures)
- It documents operator or maintenance workflows (e.g., data retention, manual intervention procedures)
- It explains internal behavior or design decisions that are not immediately needed for basic usage

Keep it in the main README when:
- It's needed to get the service running (setup, installation, configuration)
- It's part of the high-level overview of what the service does and how
- It's a reference that will be consulted frequently (API endpoints, configuration variables)
