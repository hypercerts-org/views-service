# API reference

The Hypercerts Views Service exposes these XRPC endpoints:

```text
POST /xrpc/org.hypercerts.view.getFeedSkeleton
POST /xrpc/org.hypercerts.view.getFeed
POST /xrpc/org.hypercerts.view.getAccountStats
POST /xrpc/org.hypercerts.view.getPortfolio
POST /xrpc/org.hypercerts.view.getFundingSummary
GET  /xrpc/org.hypercerts.view.describeViews
```

All POST procedures accept optional AT Protocol service authentication. `describeViews` is a public GET query with no authentication, no input, and no feed data query. Operational endpoints (`/`, `/health`, `/ready`, `/.well-known/did.json`) are documented in [operations.md](operations.md).

The procedure and JSON-body design is intentional. A Lexicon query cannot have an input body, and Lexicon's HTTP query-parameter `params` type cannot contain references, nested objects, or the open union needed for different feed algorithms to define different parameter shapes. Procedures can have both URL parameters and a body, but splitting `feedId`, `limit`, and `cursor` into the URL while putting algorithm-specific values in the body would make one feed request harder to construct and understand. Keeping the complete request in one JSON body conforms to the Lexicon specification and gives generated clients one coherent input object. It differs only from the style guide's usual `limit` and `cursor` convention for query endpoints. This transport shape is part of the public contract and should be settled before clients adopt it, because moving fields between the body and URL later would be a breaking change.

The former legacy `org.hypercerts.feed.getFeed` and `org.hypercerts.feed.getFeedSkeleton` procedures and the experimental MaEarth Following feed are removed; clients must use the `org.hypercerts.view.*` procedures above.

## Service authentication (optional)

Each POST procedure accepts an optional AT Protocol service-auth `Authorization: Bearer <service-auth-jwt>` header:

- `aud` must be the bare `SERVICE_DID` configured on the service. Other audiences return `401 AuthenticationRequired` with `Invalid audience`.
- `lxm` must be the exact endpoint NSID, for example `org.hypercerts.view.getAccountStats`.
- The signature and issuer's `#atproto` signing key are verified against the issuer's DID document. DID documents are resolved over bounded HTTPS-only requests with direct public-address pinning; `did:web` redirects and private, loopback, link-local, reserved, and special-use destinations are rejected.
- `jti` must be a signed, non-empty string no larger than 256 UTF-8 bytes, and is checked after signature, audience, expiry, and exact endpoint verification.

A present `Authorization` header is always verified. Malformed, expired, not-yet-valid, wrong-audience, wrong-endpoint, unresolved-issuer, incorrectly signed, or replayed service JWTs return HTTP 401 `AuthenticationRequired`; the request is never retried anonymously.

Each verified issuer-and-`jti` pair is accepted once. A token is consumed before the downstream feed request runs, so retries require a fresh token even when feed generation fails. All accepted audiences share one replay store. Replay state is bounded to 512 live entries per verified issuer and 4,096 live entries total, local to the running process, cleared on restart, and not shared between replicas; a full live issuer quota or global store returns HTTP 503 until entries expire. Anonymous requests remain unaffected because they do not use service-auth replay state.

**Accepted pre-launch risk:** Eight verified issuers can each consume 512 live entries and fill the 4,096-entry process-wide store. While it is full, fresh valid tokens from unrelated issuers receive HTTP 503 until entries expire. The per-issuer cap does not prevent this cross-issuer denial of authenticated requests. Keep one-use tokens and fail-closed behavior for now; revisit capacity and abuse controls before relying on authenticated feed availability.

For feed reads the verified issuer is the viewer. Feed callers may omit `viewerDid`; a supplied `viewerDid` must exactly match the token issuer or the request returns `400 InvalidRequest`.

## Public account, project and funding queries

`describeViews` exposes these method NSIDs separately in `procedures`. Older servers may omit this field. Call each method directly with JSON within the 64 KiB body limit. No `feedId`, viewer or feed-specific `$type` is required. Invalid bearer tokens are still rejected.

The caller supplies the account scope. These procedures query public records only. They neither establish membership nor authorize edits. For funding, supply the platform DIDs your application trusts in `trustedRecorders`. That list is a policy input and does not attest to an issuer's identity.

### `getAccountStats`

Send `{ "actors": ["did:web:example.org"] }` with 1 to 1,001 DIDs. `accounts` returns one row per distinct DID in request order, including zeros. Fields cover authored projects, activities, lists, evaluations, followers, following (accounts and projects), endorsements received, hidden and given, badges accepted, unanswered, rejected and awarded, and definitions issued and created. A named endorsement can also be a badge. Recipient responses apply to the exact award CID. Combine only the figures appropriate to the caller's scope.

### `getPortfolio`

Send `{ "actors": ["did:web:example.org"], "trustedRecorders": [], "limit": 100 }`. The first actor is the primary account, followed by up to 1,000 groups. `projects` contains each created or funded project once. `created` and `funded` each carry `personal` and `group` flags. A receipt can fund a project directly or through an activity it contains. The sender or a trusted platform must have recorded the receipt. The response includes owner, location and activity period data for display. Results sort newest first by creation time, then descending record key and URI. Pass the optional `cursor` back with the same scope and trust policy. The default and maximum page size is 100.

### `getFundingSummary`

Send `{ "filter": { "to": "did:web:example.org" }, "trustedRecorders": [] }`. Use exactly one of `to`, `from`, `by` (recorder DID) or `for` (full record AT-URI). Both funding-aware procedures accept up to 64 recorder DIDs. For `to` and `for`, headline totals include platform receipts and one-to-one matches of recipient and sender receipts. For `from`, only platform receipts enter the headline. `by` counts the recorder's receipts. `recipientOnlyTotals` and `senderRecordedTotals` keep self-reports separate. Each currency entry includes an exact decimal string and a gift count. The response also counts named donors and anonymous gifts and identifies platform recorders and both-sided confirmations. `hasReceipts` includes ledger entries without a displayable amount.

## Registered feeds

The registered feed ids are exact strings:

```text
certified-network
certified-profile
certified-timeline
certified-workspace
following-activity
```

The retired view ids `hypercerts`, `maearth`, `certified.network`, and `maearth.following`, and any unknown id, return `UnsupportedFeed`.

## Request wrapper

Both POST procedures accept the same top-level wrapper:

```json
{
  "feedId": "certified-network",
  "viewerDid": "did:plc:...",
  "params": { "$type": "org.hypercerts.view.certifiedNetwork#networkParams" },
  "limit": 20,
  "cursor": "..."
}
```

- `feedId` selects a registered feed. Unknown and retired ids return `UnsupportedFeed`.
- `viewerDid` is top-level. Anonymous viewer-scoped requests must provide a syntactically valid DID; malformed or missing `viewerDid` values return `400 InvalidRequest`. A valid service-auth bearer token makes the verified issuer the viewer; `viewerDid` may then be omitted, but a supplied value must exactly match the issuer or the request returns `400 InvalidRequest`. `certified-network` and `following-activity` require a viewer.
- Present authorization is always verified. Malformed, expired, not-yet-valid, wrong-audience, wrong-endpoint, unresolved-issuer, incorrectly signed, or replayed tokens return `401 AuthenticationRequired` and never fall back to anonymous access. Replay state is the shared process-local `jti` map described above.
- Each feed requires `params` as a JSON object carrying the selected feed's `$type` and only its accepted fields. Missing or mismatched `$type`, unknown fields, missing required nested fields, non-object `organizationQuality`, and malformed request shapes return `400 InvalidRequest`. When the `params` object omits `$type`, the `400 InvalidRequest` message names the selected `feedId`, its expected `params.$type`, and its accepted params fields. Accepted-field parser failures—including wrong-typed accepted fields (for example `kinds: "cert"`, `trustedEvaluators: "did:..."`, `organizationQuality.allowed: "high-quality"`, or `organizationQuality.includeUnrated: "yes"`), unsupported values, invalid `actorDid`, and exceeded deduped caps—return `422 InvalidRequest`. Feed parameter parsers run before the generated lexicon check, so clients should rely on `InvalidRequest` plus the actionable message rather than the exact 400/422 split.
- `limit` defaults to 25 for `certified-workspace` and 20 otherwise. The generated input schema requires an integer from 1 through 100 (non-integer, below 1, or above 100 returns `400 InvalidRequest`), and the feed limit resolver rejects 51 through 100 with `422 InvalidRequest`. `cursor` is an opaque, feed-scoped string returned by a previous page.
- `org.hypercerts.view.certifiedNetwork#networkParams` accepts:
  - `kinds`: optional array of `cert`, `collection`, `project-with-cert`, `evaluation`, `measurement`, `endorsement`, or `update`. Omitted or empty means all supported kinds. Values are deduplicated before enforcing a maximum of 16 unique kinds (the current feed has seven).
  - `trustedEvaluators`: optional array of evaluator DIDs, deduplicated before enforcing a maximum of 64 unique DIDs.
  - `includeEngagement`: optional boolean, default `false`. Enables counts and viewer reaction URIs in `getFeed` only.
  - `organizationQuality`: optional `{ allowed, includeUnrated }` object; both fields are required. `allowed` is an array of `high-quality`, `standard`, `draft`, and/or `likely-test` (known values only, deduplicated), and `includeUnrated` is a boolean.
- `org.hypercerts.view.followingActivity#followingParams` accepts:
  - `kinds`: optional array of `update`, `repost`, `project-follow`, or `account-follow`. Omitted or empty means all supported kinds. Values are deduplicated before enforcing the 16-kind cap (the current feed has four).
  - `actorDid`: optional syntactically valid DID that narrows activity within the viewer's Following scope; it does not turn the feed into a public profile feed.

`GET /xrpc/org.hypercerts.view.describeViews` returns every registered feed in registration order as `{ views: [...] }`. Each `viewInfo` carries required `id`, `requiresViewer`, `kinds`, `params` (an array of `{ name, description }` entries, with `name` excluding `$type`), and `recordTypes`, optional `description`, and optional `paramsType`, which is the full feed-owned params `$type` string (`org.hypercerts.view.certifiedNetwork#networkParams` for `certified-network` and `org.hypercerts.view.followingActivity#followingParams` for `following-activity`; omitted when a feed accepts no params). `recordTypes` lists the full `$type` strings of the shared and feed-owned custom record views the feed can return in `getFeed` `records[]`, sourced from the feed config's configured record views and including the `org.hypercerts.view.defs#recordViewBasic` fallback: `certified-network` reports `recordViewBasic`, `activityRecordView`, `collectionRecordView`, and `updateRecordView`; `following-activity` reports `recordViewBasic`, `updateRecordView`, and the shared `engagementView`.

## Feed selection

### `certified-network`

- The base scope comes from the viewer's current `app.certified.graph.follow` records. The service ignores malformed follow subjects.
- `trustedEvaluators` adds the subjects of every current, active endorsement award from each evaluator.
- An endorsement definition with no `allowedIssuers` allows any issuer. When it is present, only its listed issuer DIDs qualify. An empty or malformed value allows no issuers.
- Endorsement awards, their definitions, and responses are matched by URI only. Strong references must still carry a URI and a present, non-empty CID string of at most 512 characters; the stored CID is not compared because HappyView stores only the current record at each URI, so an edited definition or award still applies and the current definition and award rows control the result.
- The service removes the viewer. It does not query actor status; only the current follow, award, and feed records present in HappyView affect selection.
- `organizationQuality` sets the quality policy: `{ "allowed": [...], "includeUnrated": true | false }`, both required. `allowed` takes known values `high-quality`, `standard`, `draft`, and `likely-test`. `includeUnrated` decides whether known organizations with no active trusted label qualify. Omit the object to apply no quality filter.
- Only exact `app.certified.actor.organization/self` records count as organizations. Trusted quality labelers come only from service configuration (`TRUSTED_QUALITY_LABELER_DIDS`). Quality labels are current positive `happyview_labels` rows matched to a bare organization DID. `cts` and `exp` are stored as TEXT and must be complete, finite RFC3339 or legacy PostgreSQL timestamp values; `cts` is validated but not used for ordering, and `exp` is validated before casting. Malformed, date-only, nonfinite, or elapsed values are inactive. HappyView removes a matching row when it receives a negation, and the table has no label CID or history. A row proves only that HappyView currently projects that label, not that every label was ingested. Callers cannot choose label sources.
- Leaving out `kinds`, or passing an empty list, includes every supported kind. Unknown kinds are rejected as `InvalidRequest`.

Supported `certified-network` item kinds:

```text
cert
collection
project-with-cert
evaluation
measurement
update
endorsement
```

Project and activity records are combined before kind filtering and pagination. After a collection is returned as `project-with-cert`, its paired activity cannot appear on a later page. A collection's `items[].itemIdentifier` must be a valid strong reference (URI plus a present, non-empty CID string of at most 512 characters), but it matches its activity by URI only: an activity edited after the item was written still pairs. The `project-with-cert` subject ref uses the current activity CID. Attachments appear as `update` only when their JSON `contentType` is `"update"`.

### Public events

```json
{
  "feedId": "certified-profile",
  "params": {
    "$type": "org.hypercerts.view.certifiedProfile#profileParams",
    "actorDid": "did:web:example.org"
  }
}
```

`certified-profile` includes authored projects, activities and updates, awards and endorsements given and received, account follows in both directions, project follows and funding. An authored update can name another account's project. The project owner's profile does not inherit the author's post.

```json
{
  "feedId": "certified-timeline",
  "params": {
    "$type": "org.hypercerts.view.certifiedTimeline#timelineParams",
    "subject": "at://did:web:example.org/org.hypercerts.collection/abc"
  },
  "limit": 10
}
```

Use a project or activity AT-URI. Projects include creation, member activities and events on either. An activity shows events about it. Both include updates, other attachments, evaluations, measurements, eligible awards and trusted receipts. Comments belong to their parent threads. A multi-subject record appears once, preferring a direct match.

Both feeds are public. Use `describeViews` for supported `kinds`; omitting the filter selects all. `params.trustedRecorders` accepts up to 64 distinct platform DIDs. Received gifts require a listed author. Profiles may also show their own recorded or given gifts. The caller supplies its trust policy. With a viewer, `params.includeEngagement: true` requests the same optional `engagement[]` as `certified-network`. Join `records[]` by URI. `org.hypercerts.view.defs#eventRecordView` carries display fields for the record's collection; `recordViewBasic` is the fallback.

Follows, outbound awards and endorsements, and gifts group by kind and UTC day, additionally by badge definition or funded timeline subject where applicable. Groups of two or more occupy one slot at the newest member's position, including when another event intervenes. `groupView.summary.uri` identifies that member, `context` the definition or subject, and `count` on the group covers all members. `summary.donors`, `targetCount` and `totals` (decimal strings per currency) cover the full gift group before display refs are capped. Daily groups omit `anchor`. Continue with the returned cursor and the same scope and filters.

### `certified-workspace`

```json
{
  "feedId": "certified-workspace",
  "params": {
    "$type": "org.hypercerts.view.certifiedWorkspace#workspaceParams",
    "actors": ["did:web:example.org"]
  },
  "limit": 25
}
```

This is a public authorship query. The caller chooses 1 to 1001 distinct `actors` (the account plus up to 1000 group memberships) within the 64 KiB request limit and owns all access checks for its private workspace. This service does not discover memberships. A `viewerDid` is optional and never grants access. Omitted or empty `kinds` selects all supported actions (see `describeViews`). Filtering precedes pagination. Use the same author set and kinds for subsequent pages.

Rows are ungrouped. Activity creation and updates on activities are separate actions. `subject` names the recipient or target, `context` the badge definition or a parent of an attachment. `records` includes `org.hypercerts.view.certifiedWorkspace#actionRecordView` for compact attachment, award, badge definition and measurement details; shared record views cover activities, projects and fallback references. The feed represents current authored actions, including awards issued, not a recipient's acceptance of them.

### `following-activity`

`following-activity` selects current records for the viewer's Following selection. Its records must have `$type` equal to the row's collection; invalid JSON or a mismatched `$type` is absent.

| Kind             | Selection                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update`         | Current `org.hypercerts.context.attachment` with JSON `contentType` `"update"`, authored by the viewer or a followed account, or whose `subjects[].uri` matches a followed project (see below). |
| `project-follow` | Direct `app.certified.graph.entityFollow` targeting a current project collection, either one of the viewer's followed projects or authored by a followed account.                               |
| `account-follow` | Direct `app.certified.graph.follow` authored by a followed account or targeting a followed account. The follow subject must be a valid DID of at most 2048 characters.                          |
| `repost`         | An `app.certified.feed.repost` authored by a followed account that targets a valid attachment AT-URI with a present non-empty CID string. A viewer's own reposts are not implicitly selected.   |

- **Direct follows only.** `via` must be absent or JSON `null` on `app.certified.graph.follow` and `app.certified.graph.entityFollow`, both in the viewer's scope and in every returned follow item. A mediated follow neither widens the viewer's scope nor appears as an item.
- **Projects.** A target counts as a project only when its URI resolves in the same statement to a current `org.hypercerts.collection` row whose guarded-parsed JSON `type` is `'project'`. Missing, unparseable, other-typed (`favorites`, `portfolio`, `program`, absent) and URIs without a collection row are excluded.
- **Posts about projects.** An update is about a followed project when any `subjects[].uri` equals the followed project's collection URI or an `org.hypercerts.claim.activity` URI listed in that collection's current `items[].itemIdentifier.uri`. Matching is by URI, never CID. When a matching followed project exists, the update item's `context` is that project collection's `recordRef`.
- **Repost targets.** A repost's `subject.uri` must be an `org.hypercerts.context.attachment` AT-URI with a record key of 1–512 characters that is neither `.` nor `..`, an authority DID of at most 2048 characters, and a non-empty `subject.cid` string. Other reposts are excluded so a malformed target cannot fail a page. The repost item's `subject` is the target `recordRef` with that CID.
- **Follow targets.** A `project-follow` item's `subject` is a `recordRef` to the followed project collection URI. An `account-follow` item's `subject` is an `accountRef` to the followed account DID. Both come from the records already read to select the item and add no extra query.
- **Viewer and author scope.** The viewer's own updates can appear. The viewer's own graph edges appear when their targets are followed. `actorDid` narrows selected rows to activity authored by that DID within this viewer-scoped selection; it is not an unrestricted public profile feed.
- **Timestamps.** `sortAt` is the validated source `createdAt`, otherwise valid `indexed_at`, and must be at or after `0001-01-01T00:00:00Z`. A `createdAt` that parses as a real future timestamp is not replaced by `indexed_at`: rows whose effective timestamp is later than the database's `statement_timestamp()` plus five minutes are hidden before pagination and never shorten a page or move the cursor. An unparseable `createdAt`, or one before year 1 in UTC, falls back to valid `indexed_at`; if that is also before year 1 or invalid, the row is excluded. The `certified-network` feed applies no future cutoff or year-1 floor.

### Query shape and performance

Each view feed owns one parameterized selection statement in `views/<feed>/query.sql` and one bind order in its `config.ts`. The `kinds` filter is applied in SQL before the page limit.

`following-activity` uses author-driven index probes for the viewer and followed accounts and target-driven scans for rows authored by other accounts (their follows or updates concerning followed accounts/projects). Target-driven scans decode the selected collections and can be expensive; they are skipped when their target set is empty or the requested kinds exclude them. `certified-network` resolves the full viewer/evaluator scope, applies endorsement and quality-label rules, pairs projects, and then paginates. The planner decides the physical plan; HappyView owns indexes and this repository creates none. Measure `EXPLAIN (ANALYZE, BUFFERS)` against production-shaped data before relying on capacity or latency claims. See [database-contract.md](database-contract.md#query-ownership-and-view-feeds).

## Responses

### Skeleton

`getFeedSkeleton` returns ordered rows and an optional cursor:

```json
{
  "feed": [
    {
      "$type": "org.hypercerts.view.defs#itemView",
      "uri": "at://did:plc:.../org.hypercerts.claim.activity/3kpn",
      "cid": "bafyreia3tbsfxe3cc75xrxyyn6qc42oupi73fxiox76prlyi5bpx7hr72u",
      "kind": "cert",
      "actor": { "$type": "org.hypercerts.view.defs#accountRef", "did": "did:plc:..." },
      "sortAt": "2026-07-21T10:00:00.000000Z",
      "createdAt": "2026-07-21T10:00:00.000Z"
    }
  ],
  "cursor": "..."
}
```

### Hydrated (`getFeed`)

`getFeed` returns the same `feed` rows and cursor plus page-level display views for the accounts and records those rows name:

```json
{
  "feed": [],
  "actors": [],
  "records": [],
  "cursor": "..."
}
```

### Rows

- Rows are flat `itemView` or anchored `groupView` values with refs only (`accountRef`/`recordRef`). An `itemView` carries `uri`, `kind`, `actor` (`accountRef`), `sortAt`, and optional `cid`, `subject`, `context`, and `createdAt`. A `groupView` carries `kind`, exact `count`, an `anchor` (`actor` or `subject`), `actors` and optional `subjects` arrays of `{ ref }` members, `from` (oldest member `sortAt`), and `sortAt` (newest member `sortAt`, which is the group's position). The `feed` union is open; clients must tolerate unknown future variants.
- `itemView.sortAt` is the UTC time the feed is ordered by and the value the cursor encodes. `itemView.createdAt` is the record's own `createdAt` returned exactly as written when it is a valid usable datetime; it is not the sort time and has no substitute.
- The [public events](#public-events) feeds form daily groups in SQL. Workspace actions stay separate. The hourly rules below apply to `certified-network` (endorsements by actor) and `following-activity` (project and account follows by subject). Hourly grouping collapses only consecutive runs with the same kind, UTC hour and anchor ref.
- `anchor: "actor"` means `actors` holds exactly the one shared actor ref and `subjects` holds the distinct varying item subject refs (omitted when no items have a subject). `anchor: "subject"` means `subjects` holds exactly the one shared subject ref and `actors` holds the distinct varying actor refs. A subject-anchored item with no usable subject stays an ungrouped `itemView`. When both arrays hold a single ref, `anchor` still names the configured shared anchor. Each array is deduplicated by ref kind plus DID/URI, ordered newest first, and capped at 10 refs by the service; `count` remains the exact number of collapsed items. The group's `from` is emitted even for one-item groups, where it equals `sortAt`.
- A group counts as one row toward `limit`, and the service caps each group at 200 items (default; configurable in feed config). Reaching the cap closes the group immediately, and a later row with the same key starts a new group. Each request reads at most 2000 raw rows (default; configurable). At a page boundary the service keeps scanning until the last returned group is proven complete by a different key, the group-size cap, or end-of-stream. If the scan budget is reached while a trailing group is still open, that incomplete group is dropped and returned on the next page; a page never splits a group.
- Records and actors are keyed by URI and DID and appear once each. Ordering follows the raw stream (`sortAt` descending, then URI descending), with each group positioned at its newest member's `sortAt`. The cursor is unpadded base64url JSON version 1 scoped to the selected `feedId` and sits on the last consumed underlying item of the last emitted row (for a group, its oldest member). Malformed, legacy-format, or other-feed cursors return `InvalidCursor`. No raw source record JSON is returned, and no target-record previews or recursive hydration are performed.
- Both POST procedures validate their request and response against the generated `org.hypercerts.view.*` Lexicons. Output validation failures return `500 InternalError` without exposing internal details.

### Hydration and page work

`getFeedSkeleton` performs one selection query and no actor or record hydration. `getFeed` performs the same selection query plus at most two hydration batches regardless of page size: one actor batch and one record batch. Both feeds use `hydrateRecords` to read records and engagement in one statement. If that feed hydrator rejects, the service falls back to the generic record reader for the page without custom views or engagement. Empty selected pages skip both hydration batches. Hydration resolves only refs actually emitted in the final rows: item refs and URIs, plus the capped `actors` and `subjects` members a `groupView` actually emits; underlying grouped item URIs and refs beyond the cap are never requested. No gap-fill queries are issued. `getFeed` and `getFeedSkeleton` return identical `feed` rows and cursors.

`certified-network` uses the original generic record query unless `params.includeEngagement` is `true`. Opting in returns optional `engagement[]` alongside typed display `records[]`. Join by `uri` and check `viewerDid` against the acting account. Each entry includes `likeCount`, `repostCount` and `replyCount` with the semantics below. `viewerLike` and `viewerRepost` are the resolved viewer's public reaction record URIs, or `null` for no reaction. Omitted entries (including ambiguous duplicate reactions) mean unknown. Fall back to the existing count and actor-reaction readers for those subjects. As with feed selection, anonymous callers may specify a viewer DID; a viewer field grants no authority to write.

`actors` contains one `actorViewBasic` per named account DID, with optional `displayName` from a meaningful valid Certified profile within lexicon limits, optional `avatar` (a valid `org.hypercerts.defs#uri` or `org.hypercerts.defs#smallImage` source ref), optional `avatarUrl` (the ready-to-load display URL), and `isOrganization` from current `app.certified.actor.organization/self` presence. Handles are not exposed because this service has no handle source.

`records` contains one view per named record URI, keyed by URI and appearing once. A feed-owned custom view is built first and validated against its generated Lexicon schema (it must match its configured `$type` and the requested `uri`); if it is missing, throwing, or invalid, the service falls back to the feed's configured shared typed view (`activityRecordView`, `collectionRecordView`, or `updateRecordView`), then to `recordViewBasic` with the requested ref/item CID when valid. `activityRecordView` and `collectionRecordView` require a usable title; `updateRecordView` carries optional title, description, image, and target fields. `recordViewBasic.image` accepts the union of the typed-view image variants: `#uri`, `#smallImage`, `#largeImage`, and `#smallBlob`. Feed-owned custom views are configured per feed with no shared feed-specific branches. Invalid optional fields are omitted rather than failing the page. Shared record views never carry counts.

### Image and avatar URLs

View image fields are split into a source ref and a display URL:

- `actorViewBasic.avatar` and every view's `image` (`recordViewBasic`, `activityRecordView`, `collectionRecordView`, `updateRecordView`) are the source ref, kept as an escape hatch for a client that wants its own host or fallback. The source-ref unions are documented in the shared view Lexicons; only the typed-view image unions (`activityRecordView`, `collectionRecordView`, `updateRecordView`) are unchanged by this contract.
- Optional `avatarUrl` and `imageUrl` are ready-to-load display URLs. They are opaque: clients must not parse, rewrite, or assume their shape.
- A blob source gets a URL only when it already passes the service's image MIME and size checks: `{did}` is the blob owner (the actor DID for avatars, the record's AT-URI authority DID for record images) and `{cid}` is the blob ref CID. External `#uri` sources are kept as the ref; `…Url` is set only for an `https:` URI. `http:`, `data:`, other schemes, missing images, non-image or oversized blobs, and malformed refs produce no URL (invalid refs are omitted too).
- URLs are built from configured templates, not fetched, proxied, or resolved against a PDS. A display URL therefore depends on the configured external image host having the blob; the service never downloads or proxies image files.

`VIEW_IMAGE_URLS` configures both templates as one JSON object:

```json
{
  "avatar": "https://cdn.bsky.app/img/avatar_thumbnail/plain/{did}/{cid}@jpeg",
  "image": "https://cdn.bsky.app/img/feed_thumbnail/plain/{did}/{cid}@jpeg"
}
```

When the variable is unset or empty these defaults apply. When set, it must be valid JSON containing exactly both `avatar` and `image` non-empty URL templates; only `{did}` and `{cid}` placeholders are allowed and both are required. URLs must be `https:`, except `http:` is allowed only for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local development. Invalid values fail startup with an actionable error.

### Engagement view (`following-activity`)

`records[]` for `following-activity` still contains one view per named record URI, keyed by URI and appearing once; a repost item and its subject are separate named URIs, and each gets its own view. When the combined record-and-count batch succeeds, each named URI gets the shared `org.hypercerts.view.defs#engagementView`:

```json
{
  "$type": "org.hypercerts.view.defs#engagementView",
  "uri": "at://did:plc:.../org.hypercerts.context.attachment/3kpn",
  "cid": "bafyreia3tbsfxe3cc75xrxyyn6qc42oupi73fxiox76prlyi5bpx7hr72u",
  "likeCount": 2,
  "repostCount": 1,
  "replyCount": 3
}
```

- `uri` is required; `cid` is an optional CID string (format `cid`) and `likeCount`, `repostCount`, and `replyCount` are optional non-negative integers. A successful count batch returns an explicit count for every requested URI, using `0` only when no current refs match, and omits an individual count only when that count is unavailable (for example an invalid count value). Counts appear only in this shared view when a feed configures it; `itemView`, `recordRef`, and the other shared record views never carry counts, and there is no request flag to toggle counts.
- Counts are current HappyView state at response time, not a snapshot or history. They are only as complete as HappyView's `happyview_record_refs` projection: a source record whose refs were not written is not counted, and the service performs no ingestion or backfill.
- `likeCount` is the number of distinct source accounts with a current `app.certified.feed.like` record whose JSON `subject.uri` equals the target URI. `repostCount` is the number of distinct source accounts with a current `app.certified.feed.repost` record whose JSON `subject.uri` equals the target URI. Unrelated refs such as `via` targets do not count.
- `replyCount` is the number of current direct comment records: `org.hypercerts.context.attachment` records whose JSON `contentType` is `"comment"` and whose `subjects` array contains an object whose `uri` equals the target URI. Every matching comment record counts, not distinct authors, so two comments from the same author count twice; a comment listing the target twice counts once. Replies to replies list the parent comment URI in `subjects`, not the original URI, so they do not inflate the original's count.
- Malformed source JSON is ignored, a missing source row contributes no count, and a requested target record URI with no current `happyview_records` row still gets an `engagementView` whose counts come from current refs (a count is zero only when no matching ref exists); only `cid` falls back to the requested/ref CID.
- If an individual count is unavailable or invalid for a URI, the page never fails: that count is omitted and the URI still gets its `engagementView`, with only `cid` falling back to the requested/ref CID. Only when the combined record/count batch rejects does the service fall back to the generic record reader for the page, skip the custom engagement view, and return configured shared typed views when valid or `recordViewBasic` with any valid requested/ref CID; it issues no extra query to retry or refill.

## Errors

Error names stay stable across the view procedures: `InvalidRequest`, `UnsupportedFeed`, `InvalidCursor`, `AuthenticationRequired`, and `InternalError`. Treat `InvalidRequest` plus its actionable message as the stable contract; the 400/422 split reflects current validation order.

- `400 InvalidRequest`: malformed JSON or request shape, missing/malformed/mismatched `viewerDid`, missing/mismatched `params.$type`, unknown request or params fields, missing required nested fields, non-object `organizationQuality`, or `limit` outside the generated schema bounds (non-integer, below 1, or above 100).
- `422 InvalidRequest`: accepted-field parser failures, including wrong-typed accepted fields (for example `kinds: "cert"`, `trustedEvaluators: "did:..."`, `organizationQuality.allowed: "high-quality"`, or `organizationQuality.includeUnrated: "yes"`), unsupported `kinds` or quality values, invalid `actorDid`, exceeded deduped caps, or `limit` from 51 through 100.
- `400 UnsupportedFeed`: unregistered or retired `feedId`.
- `400 InvalidCursor`: malformed, legacy-format, or other-feed cursor.
- `401 AuthenticationRequired`: present invalid, expired, wrong-audience, wrong-endpoint, unresolved-issuer, or replayed service-auth bearer.
- `503 InternalError`: the shared service-auth replay store is at capacity; retry later with a fresh token.
- `413 InvalidRequest`: request body over 64 KiB. Wrong HTTP methods return `405` with `Allow`. Output validation failures return `500 InternalError` without exposing internal details.

Public errors never show SQL, database credentials, table contents, internal causes, or stack traces.
