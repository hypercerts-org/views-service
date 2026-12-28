-- Expand a current project once. Index lookups find candidates only: check
-- the actual subject fields below so unrelated links never widen scope.
WITH root AS MATERIALIZED (
  SELECT r.uri, r.collection,
    CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body
  FROM happyview_records r WHERE r.uri = $1
), subjects AS MATERIALIZED (
  SELECT uri FROM root WHERE body->>'$type' = collection AND (
    collection = 'org.hypercerts.claim.activity' OR
    (collection = 'org.hypercerts.collection' AND body->>'type' = 'project'))
  UNION
  SELECT item#>>'{itemIdentifier,uri}' FROM root
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(body->'items') = 'array'
    THEN body->'items' ELSE '[]' END) item
  WHERE collection = 'org.hypercerts.collection' AND body->>'$type' = collection
    AND body->>'type' = 'project'
    AND item#>>'{itemIdentifier,uri}' ~ '^at://did:[^/]+/org[.]hypercerts[.]claim[.]activity/[^/]+$'
    AND jsonb_typeof(item#>'{itemIdentifier,cid}') = 'string'
    AND length(item#>>'{itemIdentifier,cid}') BETWEEN 1 AND 512
), matches AS (
  SELECT uri, uri AS target FROM subjects WHERE uri <> $1 OR uri LIKE '%/org.hypercerts.collection/%'
  UNION ALL
  SELECT ref.source_uri, s.uri FROM subjects s JOIN happyview_record_refs ref ON ref.target_uri = s.uri
  WHERE ref.collection IN ('org.hypercerts.context.attachment','org.hypercerts.context.evaluation',
    'org.hypercerts.context.measurement','app.certified.badge.award','org.hypercerts.funding.receipt')
), candidates AS (
  SELECT r.uri, r.did, r.collection, r.cid, r.indexed_at, m.target,
    CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body
  FROM matches m JOIN happyview_records r USING (uri)
  OFFSET 0
), scoped AS (
  SELECT DISTINCT ON (uri) uri, did, collection, cid, indexed_at, body,
    CASE collection
      WHEN 'org.hypercerts.collection' THEN 'project'
      WHEN 'org.hypercerts.claim.activity' THEN 'activity'
      WHEN 'org.hypercerts.context.attachment' THEN CASE lower(trim(body->>'contentType'))
        WHEN 'update' THEN 'update' WHEN 'comment' THEN NULL ELSE 'attachment' END
      WHEN 'org.hypercerts.context.evaluation' THEN 'evaluation'
      WHEN 'org.hypercerts.context.measurement' THEN CASE
        WHEN jsonb_typeof(body->'metric') = 'string' AND trim(body->>'metric') <> ''
         AND jsonb_typeof(body->'value') = 'string' AND trim(body->>'value') <> '' THEN 'measurement' END
      WHEN 'app.certified.badge.award' THEN 'record-badge'
      WHEN 'org.hypercerts.funding.receipt' THEN 'gift-received'
    END AS event,
    CASE WHEN collection = 'org.hypercerts.funding.receipt'
      THEN coalesce(body#>>'{from,did}',split_part(body#>>'{from,uri}','/',3))
      WHEN uri <> target THEN target END AS subject
  FROM candidates
  WHERE CASE collection
    WHEN 'org.hypercerts.funding.receipt' THEN did = ANY($2::text[]) AND body#>>'{for,uri}' = target
    WHEN 'app.certified.badge.award' THEN body#>>'{subject,uri}' = target
    WHEN 'org.hypercerts.collection' THEN uri = target
    WHEN 'org.hypercerts.claim.activity' THEN uri = target
    ELSE EXISTS (
      SELECT FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(body->'subjects') = 'array' THEN body->'subjects'
        WHEN jsonb_typeof(body->'subject') = 'array' THEN body->'subject'
        ELSE jsonb_build_array(body->'subject') END) ref
      WHERE ref->>'uri' = target OR ref = to_jsonb(target)
    ) END
  ORDER BY uri, (target = $1) DESC, target
)
