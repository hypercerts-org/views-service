-- $1: unique DIDs in request order. Aggregate each relationship separately
-- so neither the number of actors nor other counts multiply its rows.
WITH actors AS (
  SELECT * FROM unnest($1::text[]) WITH ORDINALITY AS a(did, position)
), published AS (
  SELECT did,
    count(*) FILTER (WHERE collection = 'org.hypercerts.collection' AND body->>'type' = 'project') AS projects,
    count(*) FILTER (WHERE collection = 'org.hypercerts.collection' AND body->>'type' IN (
      'list:endorsements','list:badges','list:certs','list:projects','list:accounts'
    )) AS lists,
    count(*) FILTER (WHERE collection = 'org.hypercerts.claim.activity') AS activities,
    count(*) FILTER (WHERE collection = 'org.hypercerts.context.evaluation') AS evaluations,
    count(*) FILTER (WHERE collection = 'app.certified.badge.definition') AS issued,
    count(*) FILTER (WHERE collection = 'app.certified.badge.definition'
      AND (body->>'badgeType' IN ('endorsement','Endorsement')
           AND btrim(body->>'title', E' \t\n\r') = 'Endorsement') IS NOT TRUE) AS created
  FROM happyview_records r
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body OFFSET 0
  ) parsed
  WHERE r.did = ANY($1) AND r.collection IN (
    'org.hypercerts.collection','org.hypercerts.claim.activity',
    'org.hypercerts.context.evaluation','app.certified.badge.definition'
  ) AND body->>'$type' = r.collection
  GROUP BY did
), project_follows AS (
  SELECT f.did, count(DISTINCT p.uri) AS projects
  FROM happyview_records f
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(f.record,'jsonb') THEN f.record::jsonb END AS body OFFSET 0
  ) parsed
  JOIN happyview_records p ON p.uri = body#>>'{subject,uri}'
    AND p.collection = 'org.hypercerts.collection'
  WHERE f.did = ANY($1) AND f.collection = 'app.certified.graph.entityFollow'
    AND body->>'$type' = f.collection
    AND CASE WHEN pg_input_is_valid(p.record,'jsonb') THEN p.record::jsonb->>'type' END = 'project'
  GROUP BY f.did
), inbound AS (
  -- Bare DIDs are not in happyview_record_refs. Prefer the API reverse
  -- indexes ($2). Otherwise skip unrelated unescaped records for one DID.
  SELECT r.did, r.uri, r.cid, r.collection, body
  FROM happyview_records r
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body OFFSET 0
  ) parsed
  WHERE r.collection IN ('app.certified.graph.follow','app.certified.badge.award')
    AND CASE WHEN $2::boolean THEN
      r.did = ANY($1)
      OR (r.collection = 'app.certified.graph.follow' AND r.record::jsonb->>'subject' = ANY($1))
      OR (r.collection = 'app.certified.badge.award' AND jsonb_typeof(r.record::jsonb->'subject') = 'string'
        AND r.record::jsonb->>'subject' = ANY($1))
      OR (r.collection = 'app.certified.badge.award' AND r.record::jsonb->'subject'->>'$type' = 'app.certified.defs#did'
        AND r.record::jsonb->'subject'->>'did' = ANY($1))
      ELSE cardinality($1) > 1 OR r.did = $1[1] OR strpos(r.record,$1[1]) > 0 OR strpos(r.record,chr(92)) > 0
    END
    AND body->>'$type' = r.collection
    AND (r.did = ANY($1) OR body->>'subject' = ANY($1) OR body#>>'{subject,did}' = ANY($1))
), follows AS (
  SELECT DISTINCT did, body->>'subject' AS subject
  FROM inbound
  WHERE collection = 'app.certified.graph.follow'
    AND body->>'subject' COLLATE "C" ~ '^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$'
    -- Older clients used account follows for the subject's own projects.
    -- Filter before DISTINCT so a separate genuine follow still counts.
    AND NOT coalesce(starts_with(body#>>'{via,uri}',
      'at://' || (body->>'subject') || '/org.hypercerts.collection/'), false)
), awards AS (
  -- listBadgeAwards totals count endorsement records, including self-awards.
  -- Badge cards additionally require a permitted issuer and a nonblank title.
  -- Named endorsements can qualify for both; plain Endorsement is never a badge.
  SELECT a.did, a.uri, a.cid, subject,
    badge->>'badgeType' = 'endorsement' AS endorsement,
    jsonb_typeof(badge->'title') = 'string' AND btrim(badge->>'title', E' \t\n\r') <> ''
      AND (badge->>'badgeType' IS DISTINCT FROM 'endorsement'
        OR btrim(badge->>'title', E' \t\n\r') <> 'Endorsement')
      AND (NOT badge ? 'allowedIssuers'
        OR badge->'allowedIssuers' @> jsonb_build_array(jsonb_build_object('did',a.did))) AS is_badge
  FROM inbound a
  JOIN happyview_records d ON d.uri = a.body#>>'{badge,uri}' AND d.collection = 'app.certified.badge.definition'
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(d.record,'jsonb') THEN d.record::jsonb END AS badge,
      CASE WHEN jsonb_typeof(a.body->'subject') = 'string' THEN a.body->>'subject'
        WHEN jsonb_typeof(a.body->'subject') = 'object'
          AND a.body#>>'{subject,$type}' = 'app.certified.defs#did'
          AND jsonb_typeof(a.body#>'{subject,did}') = 'string'
          THEN a.body#>>'{subject,did}' END AS subject
    OFFSET 0
  ) parsed
  WHERE a.collection = 'app.certified.badge.award'
    AND (subject IS NOT NULL OR a.body#>>'{subject,uri}' LIKE 'at://%')
    AND badge->>'$type' = d.collection
), replies AS (
  -- Resolve all recipients together. Only the current award CID can be
  -- answered, and indexing order wins even when createdAt is backdated.
  SELECT DISTINCT ON (a.uri) a.uri, body->>'response' AS status
  FROM happyview_records r
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body OFFSET 0
  ) parsed
  JOIN awards a ON a.uri = body#>>'{badgeAward,uri}' AND a.subject = r.did
    AND a.cid = body#>>'{badgeAward,cid}'
  WHERE r.collection = 'app.certified.badge.response' AND r.did = ANY($1)
    AND body->>'$type' = r.collection AND body->>'response' IN ('accepted','rejected')
    AND jsonb_typeof(body#>'{badgeAward,cid}') = 'string' AND length(a.cid) BETWEEN 1 AND 512
  ORDER BY a.uri, CASE WHEN r.indexed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-5][0-9](:[0-5][0-9])?)?)$'
    AND r.indexed_at !~ '-00(:00(:00)?)?$' AND pg_input_is_valid(r.indexed_at,'timestamptz')
    THEN r.indexed_at::timestamptz END DESC NULLS LAST, r.uri DESC
), received AS (
  SELECT subject AS did,
    count(*) FILTER (WHERE endorsement AND status IS DISTINCT FROM 'rejected') AS endorsements,
    count(*) FILTER (WHERE endorsement AND status = 'rejected') AS hidden,
    count(*) FILTER (WHERE is_badge AND status = 'accepted') AS accepted,
    count(*) FILTER (WHERE is_badge AND status IS NULL) AS unanswered,
    count(*) FILTER (WHERE is_badge AND status = 'rejected') AS rejected
  FROM awards LEFT JOIN replies USING (uri)
  WHERE subject = ANY($1)
  GROUP BY subject
), given AS (
  SELECT did, count(*) FILTER (WHERE endorsement) AS endorsements,
    count(*) FILTER (WHERE is_badge) AS awarded
  FROM awards WHERE did = ANY($1) GROUP BY did
)
SELECT a.did,
  coalesce(p.projects,0)::int AS projects,
  coalesce(p.activities,0)::int AS activities,
  coalesce(p.lists,0)::int AS lists,
  coalesce(p.evaluations,0)::int AS evaluations,
  coalesce(f.followers,0)::int AS followers,
  (coalesce(o.accounts,0) + coalesce(pf.projects,0))::int AS following,
  coalesce(r.endorsements,0)::int AS "endorsementsReceived",
  coalesce(r.hidden,0)::int AS "endorsementsHidden",
  coalesce(g.endorsements,0)::int AS "endorsementsGiven",
  coalesce(r.accepted,0)::int AS "badgesAccepted",
  coalesce(r.unanswered,0)::int AS "badgesUnanswered",
  coalesce(r.rejected,0)::int AS "badgesRejected",
  coalesce(g.awarded,0)::int AS "badgesAwarded",
  coalesce(p.issued,0)::int AS "badgesIssued",
  coalesce(p.created,0)::int AS "badgesCreated"
FROM actors a
LEFT JOIN published p USING (did)
LEFT JOIN project_follows pf USING (did)
LEFT JOIN (SELECT subject AS did, count(*) AS followers FROM follows WHERE subject = ANY($1) GROUP BY subject) f USING (did)
LEFT JOIN (SELECT did, count(*) AS accounts FROM follows WHERE did = ANY($1) GROUP BY did) o USING (did)
LEFT JOIN received r USING (did)
LEFT JOIN given g USING (did)
ORDER BY a.position
