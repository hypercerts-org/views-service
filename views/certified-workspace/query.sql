-- Authored public records only. Membership and workspace visibility stay in Certified.
WITH decoded AS (
  SELECT r.uri, r.did, r.cid, r.collection, r.indexed_at,
    CASE WHEN pg_input_is_valid(r.record, 'jsonb') THEN r.record::jsonb END AS body
  FROM happyview_records r
  WHERE r.did = ANY($1::text[])
    AND r.collection IN (
      'org.hypercerts.claim.activity', 'org.hypercerts.collection',
      'org.hypercerts.context.attachment', 'org.hypercerts.context.evaluation',
      'org.hypercerts.context.measurement', 'app.certified.feed.like',
      'app.certified.feed.repost', 'app.certified.badge.award',
      'app.certified.graph.follow', 'app.certified.graph.entityFollow'
    )
    AND r.uri LIKE 'at://%' AND split_part(r.uri, '/', 3) = r.did
    AND split_part(r.uri, '/', 4) = r.collection
    AND r.uri ~ '/[a-zA-Z0-9._~:-]{1,255}$' AND split_part(r.uri, '/', 5) NOT IN ('.','..')
    AND split_part(r.uri, '/', 6) = ''
  OFFSET 0
), classified AS (
  SELECT e.uri, e.did, e.cid, e.indexed_at, e.body->>'createdAt' AS created_at,
    CASE e.collection
      WHEN 'org.hypercerts.claim.activity' THEN 'activity'
      WHEN 'org.hypercerts.collection' THEN CASE
        WHEN e.body->>'type' = 'project' THEN 'project'
        WHEN e.body->>'type' IN ('list:projects','list:certs','list:accounts','list:endorsements','list:badges') THEN 'list'
      END
      WHEN 'org.hypercerts.context.attachment' THEN CASE lower(trim(e.body->>'contentType'))
        WHEN 'update' THEN 'update' WHEN 'comment' THEN 'comment' ELSE 'attachment' END
      WHEN 'org.hypercerts.context.evaluation' THEN 'evaluation'
      WHEN 'org.hypercerts.context.measurement' THEN 'measurement'
      WHEN 'app.certified.feed.like' THEN 'like'
      WHEN 'app.certified.feed.repost' THEN 'repost'
      WHEN 'app.certified.graph.follow' THEN 'account-follow'
      WHEN 'app.certified.graph.entityFollow' THEN 'project-follow'
      WHEN 'app.certified.badge.award' THEN CASE
        WHEN badge.value->>'badgeType' = 'endorsement' THEN 'endorsement' ELSE 'badge' END
    END AS kind,
    coalesce(target.ref->>'uri', target.ref->>'did',
      CASE WHEN jsonb_typeof(target.ref) = 'string' THEN target.ref #>> '{}' END) AS subject,
    def.uri AS badge_uri
  FROM decoded e
  CROSS JOIN LATERAL (
    SELECT CASE WHEN e.collection IN ('app.certified.graph.follow','app.certified.graph.entityFollow')
      THEN e.body->'subject'
      ELSE coalesce(e.body#>'{subjects,0}', e.body#>'{subject,0}', e.body->'subject') END AS ref
  ) target
  LEFT JOIN happyview_records def ON e.collection = 'app.certified.badge.award'
    AND def.uri = e.body#>>'{badge,uri}' AND def.collection = 'app.certified.badge.definition'
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(def.record, 'jsonb') THEN def.record::jsonb END AS value
    OFFSET 0
  ) badge
  WHERE e.body->>'$type' = e.collection
    AND (e.collection <> 'app.certified.badge.award' OR (
      badge.value->>'$type' = def.collection
      AND (NOT badge.value ? 'allowedIssuers' OR badge.value->'allowedIssuers' @> jsonb_build_array(e.did)
        OR badge.value->'allowedIssuers' @> jsonb_build_array(jsonb_build_object('did',e.did)))
      AND (badge.value->>'badgeType' IS DISTINCT FROM 'endorsement' OR target.ref->>'did' IS DISTINCT FROM e.did)
    ))
    AND (e.collection <> 'app.certified.graph.follow' OR (
      length(e.body->>'subject') <= 256
      AND (e.body->>'subject') COLLATE "C" ~ '^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$'
    ))
    AND (e.collection <> 'app.certified.graph.entityFollow' OR (
      coalesce(e.body->'via', 'null') = 'null'::jsonb
      AND EXISTS (
        SELECT FROM happyview_records p
        WHERE p.uri = target.ref->>'uri' AND p.collection = 'org.hypercerts.collection'
          AND p.uri COLLATE "C" ~ '^at://did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]/org[.]hypercerts[.]collection/[A-Za-z0-9_~.:-]+$'
          AND length(split_part(p.uri,'/',3)) <= 2048 AND length(split_part(p.uri,'/',5)) <= 512
          AND split_part(p.uri,'/',5) NOT IN ('.','..')
          AND CASE WHEN pg_input_is_valid(p.record,'jsonb') THEN p.record::jsonb->>'type' END = 'project'
      )
    ))
    AND (e.collection NOT IN ('app.certified.feed.like','app.certified.feed.repost') OR (
      target.ref->>'uri' LIKE 'at://%' AND jsonb_typeof(target.ref->'cid') = 'string'
      AND length(target.ref->>'cid') BETWEEN 1 AND 512
    ))
), timed AS (
  SELECT c.*, coalesce(
    CASE WHEN created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-5][0-9])$'
      AND created_at !~ '-00:00$' AND pg_input_is_valid(created_at,'timestamptz')
      THEN created_at::timestamptz END,
    CASE WHEN indexed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T| )([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-5][0-9](:[0-5][0-9])?)?)$'
      AND indexed_at !~ '-00(:00(:00)?)?$' AND pg_input_is_valid(indexed_at,'timestamptz')
      THEN indexed_at::timestamptz END
  ) AS effective_at
  FROM classified c
  WHERE kind IS NOT NULL AND (cardinality($2::text[]) = 0 OR kind = ANY($2::text[]))
  OFFSET 0
), page AS (
  SELECT * FROM timed
  WHERE effective_at BETWEEN timestamptz '0001-01-01 00:00:00+00' AND statement_timestamp() + interval '5 minutes'
    AND ($3::timestamptz IS NULL OR (effective_at, uri) < ($3::timestamptz, $4::text))
  ORDER BY effective_at DESC, uri DESC LIMIT $5::integer
)
-- Look up a comment/like's immediate parent only for the selected page.
SELECT p.uri, p.did, p.cid, p.kind, p.created_at, p.subject,
  coalesce(p.badge_uri, CASE WHEN pg_input_is_valid(a.record, 'jsonb')
    THEN a.record::jsonb#>>'{subjects,0,uri}' END) AS context_uri,
  to_char(p.effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_value
FROM page p LEFT JOIN happyview_records a
  ON a.uri = p.subject AND a.collection = 'org.hypercerts.context.attachment'
ORDER BY p.effective_at DESC, p.uri DESC
