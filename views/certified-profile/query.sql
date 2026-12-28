-- Authored records plus inbound follows, awards and funding. DIDs are not
-- AT-URI references, so inbound records cannot use happyview_record_refs.
WITH candidates AS (
  SELECT r.uri, r.did, r.collection, r.cid, r.indexed_at,
    CASE WHEN pg_input_is_valid(r.record,'jsonb') THEN r.record::jsonb END AS body
  FROM happyview_records r
  WHERE ((r.did = $1 AND r.collection IN (
    'org.hypercerts.claim.activity','org.hypercerts.collection',
    'org.hypercerts.context.attachment','app.certified.graph.entityFollow'
  )) OR r.collection IN ('app.certified.graph.follow','app.certified.badge.award')
    OR (r.collection = 'org.hypercerts.funding.receipt' AND (r.did = $1 OR r.did = ANY($2::text[]))))
    -- Skip decoding unrelated inbound records. Escaped JSON can encode a
    -- matching DID without containing the literal text; always check those.
    AND (r.did = $1 OR strpos(r.record,$1) > 0 OR strpos(r.record,chr(92)) > 0)
  OFFSET 0
), scoped AS (
  SELECT c.*,
    CASE collection
      WHEN 'org.hypercerts.claim.activity' THEN 'activity'
      WHEN 'org.hypercerts.collection' THEN CASE WHEN body->>'type' = 'project' THEN 'project' END
      WHEN 'org.hypercerts.context.attachment' THEN CASE
        WHEN lower(trim(body->>'contentType')) = 'update' THEN 'update' END
      WHEN 'app.certified.graph.follow' THEN CASE
        WHEN did = $1 THEN 'following' WHEN body->>'subject' = $1 THEN 'follower' END
      WHEN 'app.certified.graph.entityFollow' THEN CASE
        WHEN coalesce(body->'via','null') = 'null'::jsonb AND EXISTS (
          SELECT FROM happyview_records p
          WHERE p.uri = body#>>'{subject,uri}' AND p.collection = 'org.hypercerts.collection'
            AND p.uri COLLATE "C" ~ '^at://did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]/org[.]hypercerts[.]collection/[A-Za-z0-9_~.:-]+$'
            AND length(split_part(p.uri,'/',3)) <= 2048 AND length(split_part(p.uri,'/',5)) <= 512
            AND split_part(p.uri,'/',5) NOT IN ('.','..')
            AND CASE WHEN pg_input_is_valid(p.record,'jsonb') THEN p.record::jsonb->>'type' END = 'project'
        ) THEN 'project-follow' END
      WHEN 'app.certified.badge.award' THEN CASE
        WHEN did = $1 THEN 'issued' WHEN account_subject = $1 THEN 'received' END
      WHEN 'org.hypercerts.funding.receipt' THEN CASE
        WHEN recipient = $1 AND did = ANY($2) THEN 'gift-received'
        WHEN donor = $1 THEN 'gift-given'
        WHEN did = $1 THEN 'gift-recorded' END
    END AS event,
    CASE collection
      WHEN 'app.certified.graph.follow' THEN body->>'subject'
      WHEN 'app.certified.graph.entityFollow' THEN body#>>'{subject,uri}'
      WHEN 'app.certified.badge.award' THEN coalesce(account_subject,body#>>'{subject,uri}')
      WHEN 'org.hypercerts.context.attachment' THEN coalesce(body#>>'{subjects,0,uri}',body#>>'{subject,uri}')
      WHEN 'org.hypercerts.funding.receipt' THEN CASE WHEN recipient = $1 AND did = ANY($2)
        THEN donor ELSE coalesce(body#>>'{for,uri}',recipient) END
    END AS subject
  FROM candidates c
  CROSS JOIN LATERAL (
    SELECT coalesce(body#>>'{from,did}',split_part(body#>>'{from,uri}','/',3)) AS donor,
           coalesce(body#>>'{to,did}',split_part(body#>>'{to,uri}','/',3)) AS recipient,
           CASE WHEN jsonb_typeof(body->'subject') = 'string' THEN body->>'subject'
             WHEN body#>>'{subject,$type}' = 'app.certified.defs#did' OR body#>'{subject,$type}' IS NULL
             THEN body#>>'{subject,did}' END AS account_subject
  ) parties
  -- Evaluate classification once before the joins and eligibility tests.
  OFFSET 0
)
