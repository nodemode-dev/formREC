# Analytics export

FormREC writes one stable, versioned analytics schema (version 1) to files, to your own PostgreSQL, BigQuery or
Snowflake, or to a webhook. A query written once works against every destination. No new dependency is used: the
PostgreSQL wire protocol runs over `node:net` and `node:tls`, and the BigQuery and Snowflake JWTs are signed with
`node:crypto`.

## Model

- Facts are things that happened. Each has a primary key and `updated_at`. A row that changes after it was exported
  (a view gains plays, a comment is resolved) is exported again with a later `updated_at`; a warehouse load upserts on
  the key, so the latest row per key is the truth.
- Dimensions describe what facts point at. They are small and are written whole: the new snapshot replaces the old one,
  and an unchanged snapshot is skipped.
- Cursors are kept per table per destination as `{after, ids[]}`: a row is sent when its `updated_at` is strictly later,
  or equal and not yet seen. A cursor advances only after the loader has finished that table, so a failed run repeats.
- A view is `qualified` by the same rule as Insights: 5 seconds watched, 75 percent, finished, or a CTA click.

## Tables

Facts: `fact_views` (key recording_id, view_id), `fact_cta_clicks` (event_id), `fact_downloads` (event_id),
`fact_comments` (comment_id), `fact_reactions` (reaction_id), `fact_activity` (event_id).

Dimensions: `dim_recordings` (recording_id), `dim_people` (person_id), `dim_spaces` (space_id), `dim_tags` (tag),
`dim_recording_tags` (recording_id, tag), `dim_recording_spaces` (recording_id, space_id), `dim_shares` (share_id).

`fact_views` columns: recording_id, view_id, share_id, source (share or local), viewer_id, viewer_name, viewer_email,
is_owner, started_at, percent (0 to 100), watched_ms, duration_ms, plays, seeks, speed, quality (video height served,
when the share page reported it), cta_clicks, downloads, completed, qualified, updated_at.

The full column list with types and descriptions is served by `GET /api/analytics/schema` and by the MCP tool
`formrec_analytics_export` with `action: "schema"`.

## Files

CSV and NDJSON, on demand (`GET /api/analytics/export?table=...&format=csv|ndjson&since=...`) or on a schedule into a
folder you pick. Two CSV flavours: `sheet` (text that begins with `=`, `+`, `-` or `@` is defused so a spreadsheet will
not run it; empty means null) and `load` (no defusing; null is empty and an empty string is `""`, so a warehouse can
tell them apart). Timestamps are ISO 8601 UTC. No columnar format is offered, since Parquet needs a dependency.

## Destinations

Credentials are stored in `secrets.json`, sealed with AES-256-GCM (its key is in your config folder), with mode 0600, and are write-only: no endpoint returns them.

- PostgreSQL: protocol 3.0 over TCP, `SSLRequest` then TLS (`tls: verify` by default; `encrypt` encrypts without checking the certificate;
  `off` is plaintext and only allowed to this computer), SCRAM-SHA-256 (no channel binding). Each table loads in one transaction: a `COPY ... FROM
  STDIN (FORMAT csv)` into a temporary stage and `INSERT ... ON CONFLICT DO UPDATE` for facts; `TRUNCATE` and `COPY` for
  dimensions.
  https://www.postgresql.org/docs/current/protocol-flow.html
  https://www.postgresql.org/docs/current/sql-copy.html
  https://www.rfc-editor.org/rfc/rfc7677
- BigQuery: a service-account key signs an RS256 JWT (scope `https://www.googleapis.com/auth/bigquery`, audience the
  key's `token_uri`, lifetime one hour) exchanged with the `jwt-bearer` grant. Rows load as NDJSON through a multipart
  load job into a stage table and are merged with `MERGE`; dimensions replace the table.
  https://developers.google.com/identity/protocols/oauth2/service-account
  https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs
- Snowflake: SQL API v2 with a key-pair JWT (`iss` ACCOUNT.USER.SHA256:fingerprint, `sub` ACCOUNT.USER, lifetime at most
  one hour, header `X-Snowflake-Authorization-Token-Type: KEYPAIR_JWT`). Statements are posted with positional bindings;
  a 202 answer is polled by statement handle.
  https://docs.snowflake.com/en/developer-guide/sql-api/authenticating
  https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests
- Webhook: fact batches of 500 rows are sent as the new `analytics` event through the Integrations webhooks.
- Folder: one file per table per run, named with the run's UTC stamp.

## Schedules

`manual`, `stream` (every minute, and about 3 seconds after a share event or an engage notification), `hourly`, `daily`.
Settings, then Analytics export, shows each destination with its last run and last error, and Run now.

## MCP

`formrec_analytics_export` with `action`: `schema`, `status`, `run` (a destination id), `export` (a table and format).
