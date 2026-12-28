import type { QueryResultRow } from 'pg'
import type { ViewSqlQueryExecutor } from './sql-feed.js'

export type RecordVisibility = 'exclude-invalid'

// Unlike information_schema, this check also sees tables the role cannot
// read. In that case the filtered SELECT must fail, never retry unfiltered.
const VALIDATOR_QUERY = `
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'hc_validation' AND c.relname = 'invalid_records'
  ) AS present
`

// Cache the schema capability only, once per pool, including concurrent
// first requests. A failed check is retried on the next request.
const validators = new WeakMap<object, Promise<boolean>>()

function hasValidator(database: ViewSqlQueryExecutor<QueryResultRow>) {
  const cached = validators.get(database)
  if (cached !== undefined) return cached
  const check = database
    .query(VALIDATOR_QUERY)
    .then(({ rows }) => {
      const present: unknown = rows[0]?.present
      if (typeof present !== 'boolean')
        throw new Error('Could not determine record validator availability.')
      return present
    })
    .catch((error: unknown) => {
      validators.delete(database)
      throw error
    })
  validators.set(database, check)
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
  if (visibility === 'exclude-invalid' && (await hasValidator(database))) {
    const leadingWith = /^(\s*(?:--[^\n]*\n\s*)*)WITH\b/i
    sql = leadingWith.test(sql)
      ? sql.replace(leadingWith, `$1${VISIBLE_RECORDS},`)
      : `${VISIBLE_RECORDS}\n${sql}`
  }
  return database.query(sql, values)
}
