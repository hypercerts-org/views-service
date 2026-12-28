import { readFileSync } from 'node:fs'
import type { QueryResultRow } from 'pg'
import {
  type $InputBody,
  $output,
  type $OutputBody,
} from '../lexicons/org/hypercerts/view/getAccountStats.js'
import { queryProjection } from '../views/record-visibility.js'
import type { ViewSqlQueryExecutor } from '../views/sql-feed.js'

const sql = readFileSync(
  new URL('./account-stats.sql', import.meta.url),
  'utf8',
)

export async function getAccountStats(
  database: ViewSqlQueryExecutor<QueryResultRow>,
  input: $InputBody,
): Promise<$OutputBody> {
  const actors = [...new Set(input.actors)]
  const { rows } = await queryProjection(database, sql, [actors])
  return $output.schema.parse({ accounts: rows })
}
