-- $1 primary account followed by groups, $2 trusted platforms, $3/$4 last
-- creation timestamp and URI, $5 page size plus one. Only the page needs
-- activity dates, profiles and locations.
WITH receipts AS (
  SELECT did, CASE WHEN pg_input_is_valid(record, 'jsonb') THEN record::jsonb END AS body
  FROM happyview_records
  WHERE collection = 'org.hypercerts.funding.receipt'
    AND (did = ANY($1::text[]) OR did = ANY($2::text[]))
    AND CASE WHEN $6::boolean THEN
      record::jsonb->'from'->>'$type' = 'app.certified.defs#did'
      AND record::jsonb->'from'->>'did' = ANY($1)
      ELSE cardinality($1) > 1 OR strpos(record, $1[1]) > 0 OR strpos(record, chr(92)) > 0
    END
  OFFSET 0
), targets AS MATERIALIZED (
  SELECT body#>>'{for,uri}' AS target,
    bool_or(sender = $1[1]) AS personal, bool_or(sender <> $1[1]) AS grouped
  FROM receipts
  -- Match the funding ledger's from-DID filter, not wallets or record refs.
  CROSS JOIN LATERAL (SELECT body#>>'{from,did}' AS sender) party
  WHERE coalesce(body->>'$type', 'org.hypercerts.funding.receipt') = 'org.hypercerts.funding.receipt'
    AND body#>>'{from,$type}' = 'app.certified.defs#did'
    AND sender = ANY($1) AND (sender = did OR did = ANY($2))
    AND jsonb_typeof(body#>'{for,cid}') = 'string'
    AND length(body#>>'{for,cid}') BETWEEN 1 AND 512
    AND body#>>'{for,uri}' ~ '^at://did:[^/]+/org[.]hypercerts[.](claim[.]activity|collection)/[^/]+$'
  GROUP BY target
), candidates AS (
  SELECT uri FROM happyview_records
  WHERE collection = 'org.hypercerts.collection' AND did = ANY($1)
  UNION
  SELECT target FROM targets WHERE split_part(target, '/', 4) = 'org.hypercerts.collection'
  UNION
  SELECT ref.source_uri FROM targets t JOIN happyview_record_refs ref ON ref.target_uri = t.target
  WHERE ref.collection = 'org.hypercerts.collection'
    AND split_part(t.target, '/', 4) = 'org.hypercerts.claim.activity'
), projects AS (
  SELECT r.uri, r.did, split_part(r.uri, '/', 5) AS key,
    CASE WHEN pg_input_is_valid(r.record, 'jsonb') THEN r.record::jsonb END AS body
  FROM candidates JOIN happyview_records r USING (uri)
  WHERE r.collection = 'org.hypercerts.collection'
    AND r.uri COLLATE "C" ~ '^at://did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]/org[.]hypercerts[.]collection/[A-Za-z0-9_~.:-]+$'
    AND split_part(r.uri, '/', 3) = r.did AND length(r.did) <= 2048
    AND length(split_part(r.uri, '/', 5)) <= 512
    AND split_part(r.uri, '/', 5) NOT IN ('.', '..')
  OFFSET 0
), via AS (
  -- A refs hit anywhere in the record is only a candidate. Match all
  -- funded activities to actual project items before grouping by project.
  SELECT p.uri, bool_or(t.personal) AS personal, bool_or(t.grouped) AS grouped
  FROM projects p
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(body->'items') = 'array'
    THEN body->'items' ELSE '[]' END) item
  JOIN targets t ON t.target = item#>>'{itemIdentifier,uri}'
  WHERE split_part(t.target, '/', 4) = 'org.hypercerts.claim.activity'
    AND jsonb_typeof(item#>'{itemIdentifier,cid}') = 'string'
    AND length(item#>>'{itemIdentifier,cid}') BETWEEN 1 AND 512
  GROUP BY p.uri
), scoped AS (
  SELECT p.*,
    coalesce(d.personal, false) OR coalesce(via.personal, false) AS funded_personal,
    coalesce(d.grouped, false) OR coalesce(via.grouped, false) AS funded_group,
    CASE WHEN body->>'createdAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      AND pg_input_is_valid(body->>'createdAt', 'timestamptz')
      THEN (body->>'createdAt')::timestamptz END AS created
  FROM projects p
  LEFT JOIN targets d ON d.target = p.uri
  LEFT JOIN via ON via.uri = p.uri
  WHERE body->>'$type' = 'org.hypercerts.collection' AND body->>'type' = 'project'
    AND (p.did = ANY($1) OR d.target IS NOT NULL OR via.uri IS NOT NULL)
  OFFSET 0
), ordered AS (
  SELECT *, CASE WHEN created >= timestamptz '0001-01-01 00:00:00+00'
    AND created < timestamptz '10000-01-01 00:00:00+00' THEN created END AS created_at
  FROM scoped
), page AS MATERIALIZED (
  SELECT *, coalesce(created_at, timestamptz 'epoch') AS sort_at FROM ordered
  WHERE $3::timestamptz IS NULL OR (coalesce(created_at, timestamptz 'epoch'), key, uri)
    < ($3::timestamptz, split_part($4::text, '/', 5), $4::text)
  ORDER BY sort_at DESC, key DESC, uri DESC LIMIT $5::integer
), activity_records AS (
  SELECT p.uri, a.uri AS activity,
    CASE WHEN pg_input_is_valid(a.record, 'jsonb') THEN a.record::jsonb END AS body
  FROM page p
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.body->'items') = 'array'
    THEN p.body->'items' ELSE '[]' END) item
  JOIN happyview_records a ON a.uri = item#>>'{itemIdentifier,uri}'
    AND a.collection = 'org.hypercerts.claim.activity'
  WHERE jsonb_typeof(item#>'{itemIdentifier,cid}') = 'string'
    AND length(item#>>'{itemIdentifier,cid}') BETWEEN 1 AND 512
  OFFSET 0
), dates AS (
  SELECT uri, activity, field,
    CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2}))?$'
      AND pg_input_is_valid(value, 'timestamptz')
      THEN CASE WHEN length(value) = 10 THEN value::date::timestamp AT TIME ZONE 'UTC'
        ELSE value::timestamptz END END AS instant
  FROM activity_records
  CROSS JOIN LATERAL (VALUES ('start', body->>'startDate'), ('end', body->>'endDate'),
    ('created', body->>'createdAt')) AS fields(field, value)
  WHERE body->>'$type' = 'org.hypercerts.claim.activity'
  OFFSET 0
), periods AS (
  -- Each activity falls back independently, only if both endpoints are absent.
  SELECT uri, activity,
    coalesce(min(instant) FILTER (WHERE field <> 'created'), min(instant)) AS first_at,
    coalesce(max(instant) FILTER (WHERE field <> 'created'), max(instant)) AS last_at
  FROM dates WHERE instant >= timestamptz '0001-01-01 00:00:00+00'
    AND instant < timestamptz '10000-01-01 00:00:00+00'
  GROUP BY uri, activity
), bounds AS (
  SELECT uri, min(first_at) AS first_at, max(last_at) AS last_at FROM periods GROUP BY uri
)
SELECT p.uri, p.did, p.funded_personal, p.funded_group,
  to_char(p.sort_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_value,
  to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  to_char(b.first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_date,
  to_char(b.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS end_date,
  p.body->'title' AS title, p.body->'shortDescription' AS summary,
  p.body->'avatar' AS avatar, p.body->'banner' AS banner,
  CASE WHEN pg_input_is_valid(profile.record, 'jsonb') THEN profile.record::jsonb END AS profile,
  CASE WHEN pg_input_is_valid(org.record, 'jsonb') THEN org.record::jsonb END AS organization,
  loc.did AS location_did,
  CASE WHEN pg_input_is_valid(loc.record, 'jsonb') THEN loc.record::jsonb END AS location
FROM page p LEFT JOIN bounds b USING (uri)
LEFT JOIN happyview_records profile ON profile.uri = 'at://' || p.did || '/app.certified.actor.profile/self'
  AND profile.collection = 'app.certified.actor.profile'
LEFT JOIN happyview_records org ON org.uri = 'at://' || p.did || '/app.certified.actor.organization/self'
  AND org.collection = 'app.certified.actor.organization'
-- Match the API collection projection: resolve the current location by URI.
LEFT JOIN happyview_records loc ON loc.uri = p.body#>>'{location,uri}'
  AND loc.collection = 'app.certified.location'
  AND jsonb_typeof(p.body#>'{location,cid}') = 'string'
  AND length(p.body#>>'{location,cid}') BETWEEN 1 AND 512
ORDER BY p.sort_at DESC, p.key DESC, p.uri DESC
