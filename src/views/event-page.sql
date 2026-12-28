-- Common tail of the Certified profile and record timeline queries.
-- Validate issuer, recipient response, payment and timestamp before LIMIT.
, eligible AS (
  SELECT e.uri, e.did, e.cid, e.subject,
    CASE WHEN $1 LIKE 'at://%' AND event='gift-received' THEN e.body#>>'{for,uri}' ELSE d.uri END AS context_uri,
    CASE WHEN e.collection = 'org.hypercerts.funding.receipt' THEN payment.amount END AS amount,
    upper(payment.currency) AS currency,
    coalesce(e.body#>>'{from,did}',split_part(e.body#>>'{from,uri}','/',3),e.body#>>'{from,value}') AS donor,
    CASE WHEN event IN ('gift-given','gift-recorded') THEN e.body#>>'{to,value}' END AS wallet,
    e.body->>'createdAt' AS created_at, e.indexed_at,
    CASE e.collection WHEN 'org.hypercerts.context.attachment' THEN e.body->>'capturedAt'
      WHEN 'org.hypercerts.funding.receipt' THEN e.body->>'occurredAt' END AS event_at,
    CASE
      WHEN event = 'issued' AND badge->>'badgeType' = 'endorsement' THEN 'endorsed'
      WHEN event = 'issued' THEN 'awarded'
      WHEN event = 'received' AND badge->>'badgeType' = 'endorsement' THEN 'endorsed-by'
      WHEN event = 'received' AND reply.status = 'accepted' THEN 'badge'
      WHEN event = 'record-badge' AND NOT (badge->>'badgeType' IS NOT DISTINCT FROM 'endorsement' AND trim(badge->>'title') = 'Endorsement')
        THEN CASE WHEN reply.status = 'accepted' THEN 'badge' ELSE 'badge-unanswered' END
      WHEN event NOT IN ('received','record-badge') THEN event
    END AS kind
  FROM scoped e
  -- listBadgeAwards resolves the current definition by URI, including older
  -- awards with a stale or absent definition CID. Responses pin the award version.
  LEFT JOIN happyview_records d ON e.collection = 'app.certified.badge.award'
    AND d.uri = e.body#>>'{badge,uri}' AND d.collection = 'app.certified.badge.definition'
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(d.record,'jsonb') THEN d.record::jsonb END AS badge
  ) definition
  LEFT JOIN LATERAL (
    SELECT b->>'response' AS status
    FROM happyview_records r
    CROSS JOIN LATERAL (SELECT CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS b OFFSET 0) parsed
    WHERE e.collection = 'app.certified.badge.award' AND r.collection = 'app.certified.badge.response'
      AND r.did = CASE WHEN e.subject LIKE 'at://%' THEN split_part(e.subject,'/',3) ELSE e.subject END
      AND b->>'$type' = r.collection AND b#>>'{badgeAward,uri}' = e.uri
      AND jsonb_typeof(b#>'{badgeAward,cid}') = 'string' AND length(e.cid) BETWEEN 1 AND 512
      AND b#>>'{badgeAward,cid}' = e.cid
      AND b->>'response' IN ('accepted','rejected')
    -- Recipient decisions follow indexing order, even when createdAt is backdated.
    ORDER BY CASE WHEN r.indexed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-5][0-9](:[0-5][0-9])?)?)$'
      AND r.indexed_at !~ '-00(:00(:00)?)?$' AND pg_input_is_valid(r.indexed_at,'timestamptz')
      THEN r.indexed_at::timestamptz END DESC NULLS LAST, r.uri DESC LIMIT 1
  ) reply ON true
  CROSS JOIN LATERAL (
    SELECT coalesce(e.body->>'amount',e.body->>'netAmount') AS amount,
      trim(CASE WHEN e.body->>'amount' IS NULL THEN e.body->>'netCurrency' ELSE e.body->>'currency' END) AS currency
  ) payment
  WHERE event IS NOT NULL AND e.body->>'$type' = e.collection
    AND e.uri = 'at://'||e.did||'/'||e.collection||'/'||split_part(e.uri,'/',5)
    AND split_part(e.uri,'/',5) ~ '^[a-zA-Z0-9._~:-]{1,255}$' AND split_part(e.uri,'/',5) NOT IN ('.','..')
    -- Keep the same DID syntax and length as accountRef before grouping and paging.
    AND length(e.did) <= 256 AND e.did COLLATE "C" ~ '^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$'
    AND (event NOT IN ('follower','following') OR (
      length(e.subject) <= 256 AND e.subject COLLATE "C" ~ '^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$'
    ))
    AND (e.collection <> 'app.certified.badge.award' OR (
      badge->>'$type' = d.collection AND jsonb_typeof(badge->'title') = 'string' AND trim(badge->>'title') <> ''
      AND e.subject IS NOT NULL AND reply.status IS DISTINCT FROM 'rejected'
      AND (NOT badge ? 'allowedIssuers' OR badge->'allowedIssuers' @> jsonb_build_array(e.did)
        OR badge->'allowedIssuers' @> jsonb_build_array(jsonb_build_object('did',e.did)))
      AND (badge->>'badgeType' IS DISTINCT FROM 'endorsement' OR e.subject <> e.did)
    ))
    AND (e.collection <> 'org.hypercerts.funding.receipt' OR
      (amount IS NULL AND currency IS NULL) OR (
        jsonb_typeof(coalesce(e.body->'amount',e.body->'netAmount')) = 'string'
        AND currency ~ '^[A-Za-z][A-Za-z0-9.$_-]{1,11}$'
        AND CASE WHEN trim(amount) ~ '^[+]?[0-9]+([.][0-9]+)?([Ee][+-]?[0-9]+)?$'
          AND pg_input_is_valid(amount,'double precision') AND pg_input_is_valid(amount,'numeric')
          THEN amount::double precision > 0 ELSE false END
      ))
  OFFSET 0
), timed AS (
  SELECT e.*, t.effective_at FROM eligible e
  CROSS JOIN LATERAL (
    SELECT ts::timestamptz AS effective_at
    FROM (VALUES (1,event_at),(2,created_at),(3,indexed_at)) AS candidates(priority,ts)
    WHERE (ts ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-5][0-9])$'
      OR (priority = 3 AND ts ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?[+-][0-9]{2}(:[0-5][0-9](:[0-5][0-9])?)?$'))
      AND ts !~ '-00(:00(:00)?)?$' AND pg_input_is_valid(ts,'timestamptz')
    ORDER BY priority LIMIT 1
  ) t
  WHERE e.kind IS NOT NULL AND (cardinality($3::text[]) = 0 OR e.kind = ANY($3))
), keyed AS (
  SELECT *, CASE WHEN kind IN ('follower','following','project-follow','awarded','endorsed',
      'gift-given','gift-received','gift-recorded')
    THEN concat_ws('|',kind,(effective_at AT TIME ZONE 'UTC')::date,context_uri)
    ELSE uri END AS bucket
  FROM timed
  WHERE effective_at BETWEEN timestamptz '0001-01-01 00:00:00+00' AND statement_timestamp() + interval '5 minutes'
), ranked AS (
  SELECT *,row_number() OVER (PARTITION BY bucket ORDER BY effective_at DESC,uri DESC) AS position
  FROM keyed
), page AS (
  SELECT * FROM ranked WHERE position=1
    AND ($4::timestamptz IS NULL OR (effective_at,uri) < ($4::timestamptz,$5::text))
  ORDER BY effective_at DESC,uri DESC LIMIT $6
), members AS (
  SELECT r.* FROM ranked r JOIN page USING(bucket)
), distinct_members AS (
  SELECT *,row_number() OVER (PARTITION BY bucket,did ORDER BY position) AS author_rank,
    row_number() OVER (PARTITION BY bucket,subject ORDER BY position) AS subject_rank
  FROM members
), counts AS (
  SELECT bucket,count(*)::int AS size,min(effective_at) AS oldest,
    count(DISTINCT donor)::int AS donors,count(DISTINCT coalesce(subject,wallet))::int AS targets,
    (array_agg(did ORDER BY position) FILTER (WHERE author_rank=1))[1:10] AS authors,
    (array_agg(subject ORDER BY position) FILTER (WHERE subject IS NOT NULL AND subject_rank=1))[1:10] AS recipients
  FROM distinct_members GROUP BY bucket
), totals AS (
  SELECT bucket,jsonb_agg(jsonb_build_object('currency',currency,'amount',amount::text)
    ORDER BY amount DESC,currency) AS amounts
  FROM (SELECT bucket,currency,sum(amount::numeric) AS amount FROM members
    WHERE amount IS NOT NULL GROUP BY bucket,currency) sums GROUP BY bucket
)
SELECT p.uri,p.did,p.cid,p.kind,p.subject,p.context_uri,p.created_at,
  c.size,c.donors,c.targets,c.authors,c.recipients,t.amounts,
  to_char(c.oldest AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS oldest,
  to_char(p.effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_value
FROM page p JOIN counts c USING(bucket) LEFT JOIN totals t USING(bucket)
ORDER BY p.effective_at DESC,p.uri DESC
