-- $1 filter kind, $2 target, $3 party DID (record owner for 'for'), $4 trusted platforms.
-- The records primary key gives one row per URI. A reference anywhere in
-- the body is only a candidate; always check the actual field as well.
WITH sources AS (
  SELECT r.did, r.record
  FROM happyview_record_refs ref JOIN happyview_records r ON r.uri = ref.source_uri
  WHERE $1 = 'for' AND ref.target_uri = $2 AND ref.collection = 'org.hypercerts.funding.receipt'
    AND r.collection = 'org.hypercerts.funding.receipt'
  UNION ALL
  SELECT r.did, r.record
  FROM happyview_records r
  WHERE $1 <> 'for' AND r.collection = 'org.hypercerts.funding.receipt'
    AND CASE $1
      WHEN 'by' THEN r.did = $3
      -- DIDs are not indexed refs. Retain escaped JSON for the exact check.
      ELSE ($1 = 'to' OR r.did = $3 OR r.did = ANY($4::text[]))
        AND CASE WHEN $5::boolean THEN
          ($1 = 'to' AND r.record::jsonb->'to'->>'$type' = 'app.certified.defs#did'
            AND r.record::jsonb->'to'->>'did' = $2)
          OR ($1 = 'from' AND r.record::jsonb->'from'->>'$type' = 'app.certified.defs#did'
            AND r.record::jsonb->'from'->>'did' = $2)
          ELSE strpos(r.record, $2) > 0 OR strpos(r.record, chr(92)) > 0
        END
    END
), candidates AS (
  SELECT did, CASE WHEN pg_input_is_valid(record, 'jsonb') THEN record::jsonb END AS body
  FROM sources
  OFFSET 0
), scoped AS (
  SELECT did, body->'from' AS donor, body->'to' AS recipient, body#>>'{for,uri}' AS subject,
    CASE WHEN nullif(body->>'amount', '') IS NOT NULL THEN body->'amount' ELSE body->'netAmount' END AS price,
    CASE WHEN nullif(body->>'amount', '') IS NOT NULL THEN body->'currency' ELSE body->'netCurrency' END AS unit
  FROM candidates
  WHERE jsonb_typeof(body) = 'object'
    AND coalesce(body->>'$type', 'org.hypercerts.funding.receipt') = 'org.hypercerts.funding.receipt'
    AND CASE $1
      WHEN 'to' THEN body#>>'{to,did}' = $2 AND body#>>'{to,$type}' = 'app.certified.defs#did'
      WHEN 'from' THEN body#>>'{from,did}' = $2 AND body#>>'{from,$type}' = 'app.certified.defs#did'
      WHEN 'for' THEN body#>>'{for,uri}' = $2
      WHEN 'by' THEN true
    END
  OFFSET 0
), parties AS (
  -- Party strong refs identify accounts for matching and donor counts, but
  -- never match a DID filter. Text senders name donors, not counterparties.
  SELECT did, subject, price, unit,
    CASE
      WHEN coalesce(donor->>'$type','app.certified.defs#did') = 'app.certified.defs#did'
        AND donor ? 'did' THEN donor->>'did'
      WHEN coalesce(donor->>'$type','com.atproto.repo.strongRef') = 'com.atproto.repo.strongRef'
        THEN substring(donor->>'uri' FROM '^at://(did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-])/')
    END AS sender,
    CASE WHEN coalesce(donor->>'$type','org.hypercerts.funding.receipt#text') = 'org.hypercerts.funding.receipt#text'
      THEN nullif(btrim(donor->>'value', E' \t\n\r\f\013'), '') END AS wallet,
    CASE
      WHEN coalesce(recipient->>'$type','app.certified.defs#did') = 'app.certified.defs#did'
        AND recipient ? 'did' THEN recipient->>'did'
      WHEN coalesce(recipient->>'$type','com.atproto.repo.strongRef') = 'com.atproto.repo.strongRef'
        THEN substring(recipient->>'uri' FROM '^at://(did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-])/')
    END AS recipient_did,
    CASE WHEN coalesce(recipient->>'$type','org.hypercerts.funding.receipt#text') = 'org.hypercerts.funding.receipt#text'
      THEN lower(btrim(recipient->>'value', E' \t\n\r\f\013')) END AS recipient_text
  FROM scoped
  OFFSET 0
), receipts AS MATERIALIZED (
  SELECT did, sender, wallet, subject,
    -- NULL means no transfer key on either side. A self-transfer stays
    -- recipient-only even if the other party writes that DID as free text.
    CASE WHEN sender <> $3 AND sender IS DISTINCT FROM recipient_did
      THEN coalesce(recipient_did, recipient_text, '') END AS destination,
    CASE
      WHEN did = ANY($4) THEN 'platform'
      WHEN $1 = 'by' THEN 'recorder'
      WHEN $1 = 'from' THEN 'sender'
      WHEN did = $3 THEN 'recipient'
      WHEN did = sender THEN 'confirmation'
    END AS provenance,
    price IS NULL AND unit IS NULL AS unpriced,
    upper(btrim(unit #>> '{}', E' \t\n\r\f\013') COLLATE "C") AS currency,
    -- Check the same finite range as the ledger. Only numeric participates
    -- in comparisons and sums, including values beyond JS integer precision.
    CASE WHEN jsonb_typeof(price) = 'string' AND jsonb_typeof(unit) = 'string'
      AND btrim(price #>> '{}', E' \t\n\r\f\013') ~ '^[+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([Ee][+-]?[0-9]+)?$'
      AND pg_input_is_valid(price #>> '{}', 'double precision')
      AND pg_input_is_valid(price #>> '{}', 'numeric')
      THEN (price #>> '{}')::numeric END AS amount
  FROM parties
), countable AS MATERIALIZED (
  SELECT * FROM receipts
  WHERE provenance IS NOT NULL AND (unpriced OR (amount > 0 AND currency ~ '^[A-Z][A-Z0-9.$_-]{1,11}$'))
), pairs AS (
  -- Match a multiset, never a Cartesian join. One sender receipt can
  -- promote at most one recipient receipt. Surplus sender claims vanish.
  SELECT sender, wallet, currency, amount,
    count(*) FILTER (WHERE provenance = 'recipient') AS claims,
    count(*) FILTER (WHERE provenance = 'confirmation' AND destination IS NOT NULL) AS confirmations
  FROM countable
  WHERE provenance IN ('recipient', 'confirmation')
  GROUP BY sender, wallet, destination, subject, currency, amount
), gifts AS MATERIALIZED (
  SELECT provenance, CASE WHEN provenance = 'platform' THEN did END AS platform,
    coalesce(sender, wallet) AS donor, currency, amount, 1::bigint AS n
  FROM countable WHERE provenance IN ('platform', 'recorder', 'sender')
  UNION ALL
  SELECT part.provenance, NULL, coalesce(sender, wallet), currency, amount, part.n
  FROM pairs CROSS JOIN LATERAL (VALUES
    ('both', least(claims, confirmations)),
    ('recipient', claims - confirmations)
  ) AS part(provenance, n)
  WHERE part.n > 0
), sums AS (
  SELECT CASE WHEN provenance IN ('sender','recipient') THEN provenance ELSE 'headline' END AS bucket,
    currency, sum(amount * n) AS amount, sum(n) AS n
  FROM gifts WHERE currency IS NOT NULL
  GROUP BY 1, currency
), totals AS (
  SELECT bucket, jsonb_agg(jsonb_build_object(
    'currency', currency, 'amount', trim_scale(amount)::text, 'gifts', n
  ) ORDER BY amount DESC, currency) AS entries
  FROM sums GROUP BY bucket
)
SELECT
  EXISTS (SELECT FROM receipts WHERE provenance IN ('platform','recorder','recipient','sender')) AS "hasReceipts",
  coalesce((SELECT entries FROM totals WHERE bucket = 'headline'), '[]') AS totals,
  coalesce(sum(n) FILTER (WHERE headline), 0)::int AS gifts,
  (count(DISTINCT donor) FILTER (WHERE headline))::int AS "namedDonors",
  coalesce(sum(n) FILTER (WHERE headline AND donor IS NULL), 0)::int AS "anonymousGifts",
  coalesce((SELECT entries FROM totals WHERE bucket = 'recipient'), '[]') AS "recipientOnlyTotals",
  coalesce(sum(n) FILTER (WHERE provenance = 'recipient'), 0)::int AS "recipientOnlyGifts",
  coalesce((SELECT entries FROM totals WHERE bucket = 'sender'), '[]') AS "senderRecordedTotals",
  coalesce(sum(n) FILTER (WHERE provenance = 'sender'), 0)::int AS "senderRecordedGifts",
  coalesce(array_agg(DISTINCT platform ORDER BY platform) FILTER (WHERE platform IS NOT NULL), '{}') AS platforms,
  coalesce(bool_or(provenance = 'both'), false) AS "bothSides"
FROM (SELECT *, provenance IN ('platform','recorder','both') AS headline FROM gifts) classified
