import type { QueryResultRow } from 'pg'
import type { ViewSqlQueryExecutor } from './sql-feed.js'

export type RecordVisibility = 'exclude-invalid'

// Unlike information_schema, this check also sees tables the role cannot
// read. In that case the filtered SELECT must fail, never retry unfiltered.
// The API's expression indexes parse record::jsonb for every row of the
// corresponding collection. Only use those expressions on installations
// where the indexes are valid. Plain HappyView permits malformed JSON text.
const CAPABILITIES = `
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'hc_validation' AND c.relname = 'invalid_records'
  ) AS present, (
    SELECT count(*) = 5
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = to_regclass('happyview_records') AND i.indisvalid
      AND i.indexprs IS NOT NULL AND i.indpred IS NOT NULL
      AND c.relname IN ('hc_follow_subject', 'hc_award_subject_string',
        'hc_award_subject_did', 'hc_receipt_from_did', 'hc_receipt_to_did')
  ) AS indexed
`

// Cache the schema capability only, once per pool, including concurrent
// first requests. A failed check is retried on the next request.
const capabilities = new WeakMap<
  object,
  Promise<{ present: boolean; indexed: boolean }>
>()

function getCapabilities(database: ViewSqlQueryExecutor<QueryResultRow>) {
  const cached = capabilities.get(database)
  if (cached !== undefined) return cached
  const check = database
    .query(CAPABILITIES)
    .then(({ rows }) => {
      const present: unknown = rows[0]?.present
      if (typeof present !== 'boolean')
        throw new Error('Could not determine record validator availability.')
      return { present, indexed: rows[0]?.indexed === true }
    })
    .catch((error: unknown) => {
      capabilities.delete(database)
      throw error
    })
  capabilities.set(database, check)
  return check
}

// This non-recursive CTE reads the underlying relation, then shadows every
// unqualified happyview_records reference, including subqueries and joins.
// Inlining lets PostgreSQL use each lookup's own URI/author constraints.
const VISIBLE_RECORDS = `WITH happyview_records AS NOT MATERIALIZED (
  SELECT r.* FROM happyview_records AS r
  WHERE NOT EXISTS (
    SELECT 1 FROM hc_validation.invalid_records AS i
    WHERE i.uri = r.uri AND i.cid = r.cid AND i.collection = r.collection
  )
)`

export async function queryRecords<Row extends QueryResultRow>(
  database: ViewSqlQueryExecutor<Row>,
  sql: string,
  values: readonly unknown[],
  visibility?: RecordVisibility,
) {
  if (
    visibility === 'exclude-invalid' &&
    (await getCapabilities(database)).present
  ) {
    const leadingWith = /^(\s*(?:--[^\n]*\n\s*)*)WITH\b/i
    sql = leadingWith.test(sql)
      ? sql.replace(leadingWith, `$1${VISIBLE_RECORDS},`)
      : `${VISIBLE_RECORDS}\n${sql}`
  }
  return database.query(sql, values)
}

/** Public projections reserve their last bind for the API index capability.
 * The planner can fold the Boolean and use the exact indexed predicates. */
export async function queryProjection(
  database: ViewSqlQueryExecutor<QueryResultRow>,
  sql: string,
  values: readonly unknown[],
) {
  const { indexed } = await getCapabilities(database)
  return queryRecords(database, sql, [...values, indexed], 'exclude-invalid')
}
