# Database contract

The views service reads HappyView's current PostgreSQL state directly. HappyView owns the tables, migrations, indexes, and ingestion. This document describes the schema and current-state semantics consumed by independently deployed repositories; it does not make this service an ingestion owner.

## Readiness and compatibility

`/ready` checks that PostgreSQL is reachable, supports `pg_input_is_valid`, and is running with a read-only session. It does not check HappyView tables or columns, migration history, subscription health, label completeness, backfill state, or ingestion freshness. Schema mismatches fail the view queries or the explicit integration preflight, not readiness.

PostgreSQL 16 or newer is required because the view queries use `pg_input_is_valid` to guard casts from HappyView's TEXT-backed JSON records and timestamp fields.

## Runtime schema

The service reads these HappyView-owned tables in `public`:

```text
happyview_records.uri          text, primary key
happyview_records.did           text
happyview_records.collection    text
happyview_records.rkey          text
happyview_records.record        text (JSON-encoded record)
happyview_records.cid           text
happyview_records.indexed_at    text, nullable (timestamp text)
happyview_records.created_at    text (timestamp text)

happyview_labels.src            text
happyview_labels.uri            text
happyview_labels.val            text
happyview_labels.cts            text (timestamp text)
happyview_labels.exp            text, nullable (timestamp text)

happyview_record_refs.source_uri text, references happyview_records.uri
happyview_record_refs.target_uri text
happyview_record_refs.collection text (source record collection)
```

`happyview_labels` has a primary key on `(src, uri, val)`. `happyview_record_refs` has a primary key on `(source_uri, target_uri)`, a foreign key from `source_uri` to `happyview_records.uri` with `ON DELETE CASCADE`, and an index on `(target_uri, collection)`. HappyView fills one row for every `at://` string found anywhere in a source record: `source_uri` is the referencing record, `collection` is that source record's collection, and `target_uri` is the referenced URI. It is current state, rewritten when a source record changes and removed through the cascade when a source record is deleted. A refs row therefore proves only that the source record mentions the target URI somewhere, not why.

The service does not read an `actor` table. Record reads use `uri`, `did`, `collection`, `record`, `cid`, and `indexed_at`; `created_at` is HappyView's database-ingestion timestamp and is not a feed timestamp. The integration fixture uses `rkey` and supplies a TEXT `created_at` value because the migration removes its default.

The adapter expects HappyView's prefixed table names. Migration `20260318000000_uuid_to_text.sql` converts record JSON and the relevant timestamps to TEXT. `20260325000000_text_to_timestamptz.sql` is explicitly a no-op; later migrations add an index or rename the tables to `happyview_records` and `happyview_labels` without restoring native types. This repository must not apply those migrations, create compatibility views, or write to the production database.

## Read-only access

Use a dedicated role with `SELECT` only on the three HappyView tables and the optional validator columns below. `default_transaction_read_only=on` is defense in depth, not a replacement for grants.

```sql
CREATE ROLE hypercerts_feed_reader LOGIN PASSWORD '<managed-secret>';
GRANT CONNECT ON DATABASE happyview TO hypercerts_feed_reader;
GRANT USAGE ON SCHEMA public TO hypercerts_feed_reader;
GRANT SELECT ON TABLE public.happyview_records, public.happyview_labels, public.happyview_record_refs
  TO hypercerts_feed_reader;
ALTER ROLE hypercerts_feed_reader SET default_transaction_read_only = on;
```

Before configuring `DATABASE_URL`, verify using that login that it can connect, select all three tables, and reports a read-only session. Keep the database private to the service network.

### Optional record validator

When `hc_validation.invalid_records` exists, the reader also needs:

```sql
GRANT USAGE ON SCHEMA hc_validation TO hypercerts_feed_reader;
GRANT SELECT (uri, cid, collection) ON TABLE hc_validation.invalid_records
  TO hypercerts_feed_reader;
```

`certified-profile`, `certified-timeline` and `certified-workspace` treat a HappyView row as missing when its URI, CID and collection all match a validator entry. An older verdict leaves a newer version visible. This applies before grouping and paging, to secondary lookups, and to actor, record and engagement hydration, including fallback reads. A visible record may still name a missing target. `certified-network` and `following-activity` keep their existing queries.

`src/views/record-visibility.ts` checks the PostgreSQL catalog once on first use per database pool. Only confirmed absence skips filtering. Lookup errors propagate and the next request retries discovery. If the table exists, missing privileges or a broken schema fail the filtered read. Restart replicas after installing or removing the validator table. Changes to validator rows take effect on subsequent reads without a restart.

Keep `happyview_records` unqualified in participating queries: the service inserts a non-recursive `NOT MATERIALIZED` CTE of that name before the existing CTEs. PostgreSQL can inline it and use the original lookup predicates. Schema-qualified reads would bypass it.

## Source records and identity

View selection reads current rows from `happyview_records`. The service does not query PDS, AppView, HappyView APIs, or actor-status tables. A missing source row produces no feed event; there is no history or snapshot guarantee across requests. Because rows are keyed by URI and hold only the current version of each record, strong references from other records match by URI. A strong reference must still carry a URI and a present, non-empty CID string of at most 512 characters; its stored CID is not compared with the current row, so it can be stale after an edit.

The supported source collections are listed below. `certified-network` selects events from `org.hypercerts.claim.activity`, `org.hypercerts.collection`, `org.hypercerts.context.evaluation`, `org.hypercerts.context.measurement`, `org.hypercerts.context.attachment` (only `contentType` `"update"`), and `app.certified.badge.award`; it resolves scope from `app.certified.graph.follow` plus valid endorsement awards and definitions, and reads `app.certified.badge.response` to evaluate award responses. `following-activity` reads `org.hypercerts.context.attachment`, `app.certified.graph.follow`, `app.certified.graph.entityFollow`, `app.certified.feed.repost`, and `org.hypercerts.collection`. Engagement counts read `app.certified.feed.like`, `app.certified.feed.repost`, and `org.hypercerts.context.attachment` source rows through `happyview_record_refs`. Actor hydration for both feeds reads current `app.certified.actor.profile` and `app.certified.actor.organization` rows.

```text
app.certified.graph.follow
app.certified.graph.entityFollow
app.certified.feed.repost
app.certified.feed.like
app.certified.actor.organization
app.certified.actor.profile
app.certified.badge.award
app.certified.badge.definition
app.certified.badge.response
org.hypercerts.claim.activity
org.hypercerts.collection
org.hypercerts.context.evaluation
org.hypercerts.context.measurement
org.hypercerts.context.attachment
```

Hydration makes one later actor batch query for the current `app.certified.actor.profile/self` row and current `app.certified.actor.organization/self` presence of each requested DID. A valid, meaningful Certified profile can supply the display name and avatar; otherwise the actor view contains only the DID and organization presence, with no handle or Bluesky fallback. The service does not join HappyView handles or `app.bsky.actor.profile` records. Missing profile rows do not remove feed items; actor-query failures fail the hydrated request. Empty selected pages skip hydration.

## Public aggregate and portfolio queries

`src/queries/` owns the SQL and parameter bindings for `getAccountStats`, `getPortfolio` and `getFundingSummary`. Each reads current HappyView records through the same `exclude-invalid` projection as the Certified timelines. Validation exclusions match collection, URI and current CID so that a corrected version can reappear. The caller supplies public account identifiers and, for receipt reads, the platform recorder policy. No membership tables, new indexes or database objects are required.

The first validation capability check per pool also looks for the API's valid partial expression indexes `hc_follow_subject`, `hc_award_subject_string`, `hc_award_subject_did`, `hc_receipt_from_did` and `hc_receipt_to_did`. Their predicates and expressions parse JSON for follows, awards and receipts. Where all five exist the planner can use the indexed subject or party expressions to narrow candidates. Without them the same statements use guarded JSON parsing and exact field checks. Invalid-record filtering applies to both paths. Restart the service when changing this index set or the optional validator schema.

## Query ownership and view feeds

The view feeds under `views/<feed>/query.sql` own their selection and fixed bind order; `views/<feed>/config.ts` owns parameter parsing, row mapping, grouping config, record-view configuration, and any feed-owned hydration hook. Feed folders are kebab-case: the feed id equals the folder name, the feed lexicon id is `org.hypercerts.view.<camelCase folder>`, and `paramsType` references a def in that folder's `lexicon.json`; discovery and build checks enforce this. `src/views/sql-feed.ts` owns shared cursor, grouping, and execution policy; `src/views/grouping.ts` owns group page boundaries; `src/views/registry.ts` owns dispatch; `src/views/service.ts` owns hydration orchestration. `src/views/registered.ts` is generated from the discovered `views/<feed>/` folders and is never hand-edited.

### `certified-network` selection

`views/certified-network/query.sql` owns the single statement and its fixed bind order is owned by `views/certified-network/config.ts`. The statement performs these steps:

1. Resolve the viewer's current Certified follows.
2. Resolve valid account-subject awards from configured trusted evaluators, using the same award rules as visible endorsement events.
3. Union and deduplicate the scope, then remove the viewer.
4. Identify organizations by the exact current `app.certified.actor.organization/self` URI and collection.
5. Apply the optional trusted quality-label policy to the complete resolved scope.
6. Materialize that full scope for project pairing and event selection.
7. Pair collections with their referenced activities by URI before kind filtering and pagination.
8. Select eligible current records, classify them, apply the kind filter and keyset cursor, and order by effective timestamp descending then URI descending.
9. Select `limit + 1` rows.

Every caller-controlled SQL value is bound. TEXT-backed JSON is decoded only in per-consumer guarded projections; no whole-table JSON conversion is materialized. Selection returns only the fields needed for flat row mapping and cursor positions, never raw source JSON. Invalid source records do not abort the page and are not selected. Hydration is a separate later read, so dropping or falling back display views never changes selection or cursor advancement.

### `certified-profile` and `certified-timeline` selection

Each feed owns its scope query. Both append `src/views/event-page.sql`, binding the profile DID or subject URI, trusted recorder DIDs, kinds, cursor timestamp, cursor URI and limit plus one. Profile selection checks inbound DID fields after a text prefilter that retains escaped JSON. Timeline selection expands current project members, looks up candidates with `happyview_record_refs`, checks the actual subject or funding `for` field and deduplicates by source URI.

Eligibility checks the current badge definition, allowed issuers and latest valid recipient response, payment amount and currency, and event time. The timestamp preference is attachment capture or receipt occurrence, then creation, then indexing. The upper bound is statement time plus five minutes. Daily groups rank all eligible members before the cursor comparison. Only selected groups contribute to display refs and monetary totals. As with other feeds, a page reflects current records; edits between requests can move a group.

### `certified-workspace` selection

`views/certified-workspace/query.sql` binds explicit author DIDs, kinds, cursor timestamp, cursor URI and limit plus one. It selects current authored records, including activities, projects, lists, attachments, likes, reposts, awards, evaluations, measurements and direct follows. Award definitions determine eligible issuers and classification. An issued award describes the author's action only. Attachment parent lookup is limited to the selected page. No private membership data is queried.

### `following-activity` selection

`views/following-activity/query.sql` resolves the viewer graph, followed projects, matching target rows, classification, timestamp normalization, and keyset pagination in one parameterized statement. Both endpoints use the same selection; `getFeed` additionally runs its combined record-and-engagement hydration batch after selection. Each candidate record must have `$type` equal to its row's collection; invalid JSON or a mismatched `$type` is absent.

- **Direct follows only.** `via` must be absent or JSON `null` on `app.certified.graph.follow` and `app.certified.graph.entityFollow`, both when resolving scope and when selecting follow items. A mediated follow neither widens scope nor appears as an item.
- **Projects.** A project is a current `org.hypercerts.collection` row, found by exact URI in the same statement, whose guarded-parsed JSON `type` is `'project'`. Missing, unparseable and other-typed (`favorites`, `portfolio`, `program`, absent) rows are not projects. The collection record's own `$type` is not checked.
- **Updates about projects.** An `org.hypercerts.context.attachment` item appears only with JSON `contentType` `"update"` and a matching `$type`; it appears when authored by the viewer or a followed account, or when any `subjects[].uri` equals a followed project's collection URI or an `org.hypercerts.claim.activity` URI in that collection's current `items[].itemIdentifier.uri`. Matching is by URI only, never CID.
- **Follow targets.** A direct entity follow must target a current project collection and either target a followed project or be authored by a followed account. A direct account follow must target a valid DID string of at most 2048 characters and either target a followed account or be authored by a followed account. `project-follow` returns the followed project URI; `account-follow` returns the followed DID.
- **Repost targets.** A repost must be authored by a followed account and target an `org.hypercerts.context.attachment` AT-URI that passes output validation: a record key of 1–512 characters that is neither `.` nor `..`, an authority DID of at most 2048 characters, and a non-empty `subject.cid` string. Other reposts are excluded, so a malformed target cannot fail a page. The item returns the target URI and CID.
- **Timestamps.** The effective timestamp must be 0001-01-01T00:00:00Z or later. An unparseable `createdAt`, or one before year 1 in UTC, falls back to `indexed_at` under the same guards; if that is also before year 1 or invalid the row is excluded. A row whose effective timestamp is later than the database's `statement_timestamp()` plus five minutes is excluded and never re-dated, so returned values stay in a valid datetime range and cursor domain. A `createdAt` that parses as a real future timestamp, including one beyond year 9999 after its offset, does not fall back to `indexed_at`. `certified-network` applies no such year floor or future cutoff.
- **Reads.** Author-driven rows are read by `(did, collection)`; target-driven rows (strangers' follows of followed accounts or projects, and updates about followed projects) scan the selected collections. The `kinds` filter selects collections before reading them, so a single-kind request reads only that kind's collection plus the viewer graph and project lookups. The service creates no indexes.

### Hydration and engagement counts

`getFeedSkeleton` executes the feed selection statement once and performs no hydration. `getFeed` adds one actor batch and one record batch for the emitted refs, including capped group arrays. Both feeds can use `src/views/engagement-reader.ts` to read records and engagement in one statement. `following-activity` builds `engagementView` records. `certified-network` defaults to the generic record reader. Only with `params.includeEngagement: true` does it bind the resolved viewer DID as `$2` to select the viewer's public reaction URIs and return engagement alongside its typed display records. If the hydrator rejects, the service falls back to the generic record reader without custom views or engagement. Empty pages skip hydration. Missing or invalid display records retain `recordViewBasic` with any valid requested/ref CID.

Both feeds count current state at response time. The combined query starts from `happyview_record_refs` using the requested target URIs and static collection literals (`app.certified.feed.like`, `app.certified.feed.repost`, `org.hypercerts.context.attachment`), then joins current `happyview_records` sources. The `target_uri = ANY($1::text[])` filter and collection list are designed to use the `(target_uri, collection)` index. The query has no per-URI `LIMIT`: every current matching ref for the requested page URIs is counted, while the requested URI array itself is bounded by the refs emitted in that page. Because HappyView records every `at://` string found anywhere in a source record, the query re-checks the defining field before counting:

- **Likes and reposts** count distinct source account DIDs (`happyview_records.did`) whose current record in the matching collection has `subject.uri` equal to the target URI. Unrelated `via` or other refs do not inflate counts.
- **Replies** count distinct source comment record URIs in `org.hypercerts.context.attachment` whose JSON `contentType` is `'comment'` and whose `subjects` array contains an object whose `uri` equals the target URI. Every matching direct comment counts, not distinct authors, so two comments from the same author count twice and a comment listing the target twice counts once. Replies to replies list the parent comment URI and are excluded from the original count.
- **Malformed JSON** is guarded with `pg_input_is_valid(source.record, 'jsonb')` before casting and behaves as absent. A source row missing from `happyview_records` contributes no count; a requested target record missing from `happyview_records` still gets an `engagementView` whose counts come from current refs when the query succeeds (a count is zero only when no matching ref exists), with only `cid` falling back to the ref/requested CID.
- **Completeness and fallback.** Counts are only as complete as HappyView's `happyview_record_refs` projection; a source record whose refs were not written is not counted. A successful count batch returns an explicit count for every requested target URI, using `0` when no refs match and omitting an individual count only when it is unavailable. If the combined query fails, the page never fails: it falls back to the generic record reader and configured shared record views without custom views, and issues no extra query to retry or refill.

## Organization-quality labels

Only label sources in `TRUSTED_QUALITY_LABELER_DIDS` participate in `certified-network` quality filtering. The feed matches organization labels to the bare DID in `happyview_labels.uri`; record AT-URIs do not match. The recognized values are `high-quality`, `standard`, `draft`, and `likely-test`.

HappyView stores a positive current-state projection keyed by `(src, uri, val)`. A received negation deletes the matching row. The projection has no `neg` column, label CID, or history, so the service cannot evaluate negation ordering, recover prior labels, distinguish CID-specific label events, or prove that all labels have been ingested. A row means only that HappyView currently projects that source, subject, and value.

`cts` and `exp` are TEXT values converted from the label event's PostgreSQL timestamps. Both must have a complete, finite timestamp shape: RFC3339 with a timezone, or the legacy PostgreSQL `timestamptz::text` form (`YYYY-MM-DD HH:MM:SS[.fraction]±HH[:MM[:SS]]`). SQL checks the shape, validates with `pg_input_is_valid`, and rejects nonfinite values before casting. `cts` is validated but does not order labels; an absent `exp` is active, a valid future expiry is active, and malformed, date-only, nonfinite, or elapsed expiries are ignored. Invalid `cts` rows are ignored. Values outside the recognized quality set do not count as active known labels.

When an organization-quality policy is supplied, an organization with any active trusted recognized label is included only if at least one such value is allowed. `includeUnrated` applies only when there is no active trusted recognized label; it does not admit an organization that has an active but disallowed recognized label. Non-organizations bypass the organization-quality filter. If no trusted labelers are configured, known organizations count as unrated whenever the request includes a policy.

The PostgreSQL integration fixture inserts synthetic `happyview_labels` rows directly. This tests feed policy against the projection schema, not label ingestion. The suite does not prove that a real label stream is connected, current, or complete. HappyView's labeler client validates TLS using standard Web PKI roots; a self-signed local mock cannot feed labels through the real subscription. Do not describe fixture-loaded labels as labels ingested from a real HappyView stream.

## Record timestamps, ordering, and cursors

For each record, the effective feed timestamp is a valid top-level JSON `createdAt` when present, otherwise `happyview_records.indexed_at`. Both `record` and `indexed_at` are TEXT. Each consuming SQL projection validates JSON text with `pg_input_is_valid(..., 'jsonb')` before casting; invalid JSON behaves as absent for selection and timestamp extraction. The service accepts `createdAt` only in its complete RFC3339 timestamp form, rejects the unknown-offset marker `-00:00`, validates it before casting, and safely falls back to `indexed_at` when missing, malformed, or unsupported. The `indexed_at` fallback accepts complete RFC3339 or legacy PostgreSQL `timestamptz::text` values as described above; shape, input validity, and finiteness are checked before casting. Null, malformed, date-only, and nonfinite fallback timestamps make the record ineligible unless a valid JSON `createdAt` supplies the effective time. Timestamp ordering and latest-response tie-breaking compare parsed timestamp values, never TEXT lexically. HappyView's `created_at` is not used.

`following-activity` additionally requires an effective timestamp at or after `0001-01-01T00:00:00Z` and hides rows later than `statement_timestamp() + interval '5 minutes'`. A `createdAt` that parses as a real future timestamp is hidden by that cutoff rather than replaced by `indexed_at`; only an unparseable `createdAt` or one before year 1 falls back to `indexed_at`. `certified-network` applies no year-1 floor or future cutoff.

Feed ordering is:

```text
effective timestamp DESC, URI DESC
```

View cursor version 1 is unpadded base64url JSON containing exactly `{ version: 1, feedId, value: { value, uri } }`. The cursor is scoped to the selected feed and records the last consumed underlying item position before hydration. Its descending keyset predicate is:

```sql
effective_at < position.value
OR (effective_at = position.value AND uri < position.uri)
```

When grouping is active, the cursor is positioned on the last complete grouped or ungrouped row: for a group, its oldest member's timestamp and URI. If the scan budget ends with an open trailing group, that group is not emitted and the cursor stays at the last complete row so no page splits a group. Pagination is deterministic for each query but does not create a snapshot across separate requests while HappyView state changes.

## Project pairing and endorsement selection

`certified-network` pairs a collection and activity into one `project-with-cert` event only when they have the same DID, the collection item is a valid strong reference (URI plus a present, non-empty CID string of at most 512 characters) whose URI resolves to the current activity, and their effective timestamps differ by strictly less than 60 seconds. HappyView stores only the current activity at each URI, so the reference's CID is not compared with the activity row; an activity edited after the item was written still pairs. The `project-with-cert` subject ref uses the current activity row's CID. Pairing is computed before kind filtering or pagination; paired activities remain suppressed on later pages.

Evaluator expansion and visible endorsement events share one SQL rule. An award must have an account subject typed as `app.certified.defs#did`, a valid subject DID, and a non-self issuer. Its badge strong reference must carry a URI and a present, non-empty CID string of at most 512 characters and match the current definition URI; the definition must be an endorsement. HappyView stores only the current definition at that URI, so the reference's CID is not compared with the definition row; the current definition's `badgeType` and `allowedIssuers` apply. If `allowedIssuers` is present, it must be an array containing the exact issuer DID; malformed values fail closed. The latest non-empty subject-authored response whose `badgeAward` strong reference carries a URI and a present, non-empty CID string of at most 512 characters and matches the award URI controls activity. The CID is not compared because an award edit can leave the response's stored CID stale; only `rejected` deactivates it, and no response leaves it active. Record-target awards do not expand or expose an account endorsement. The service does not use derived endorsement adjacency data.

## Schema preflight and integration tests

Run the behavior suite on an explicitly selected, empty, disposable PostgreSQL database. It creates the minimal HappyView-shaped tables if absent and inserts synthetic records and labels; it does not drop or truncate existing tables. Never target a shared, staging, or production database.

To check an isolated database already migrated with HappyView's schema before running the same suite:

```bash
TEST_DATABASE_URL='postgresql://postgres:postgres@localhost:5432/happyview_views_test' \
  npm run test:integration:happyview
```

The command requires `psql`, checks PostgreSQL 16+ and the table columns used by the contract, and then runs `npm run test:integration`. It does not apply migrations. The suite's direct SQL fixture loading does not exercise HappyView's record or labeler ingestion path.

## Performance ownership

Before production traffic, measure the view queries against production-shaped data with `EXPLAIN (ANALYZE, BUFFERS)` for small and large follow scopes, evaluator expansion, organization-quality filtering, project pairing, following-activity target-driven scans, and the combined record/engagement batch. Verify that the engagement count query uses the `happyview_record_refs` `(target_uri, collection)` index and that hydration batches stay bounded to requested DIDs/URIs. HappyView owns indexes and query-plan changes; do not add migrations or indexes from this repository.
