import { readFileSync } from 'node:fs'
import { isDidString } from '@atproto/lex'
import type { QueryResultRow } from 'pg'
import { FeedError, FeedErrorCode } from '../feed/errors.js'
import {
  type $InputBody,
  type $OutputBody,
  $output,
} from '../lexicons/org/hypercerts/view/getFundingSummary.js'
import { queryProjection } from '../views/record-visibility.js'
import type { ViewSqlQueryExecutor } from '../views/sql-feed.js'

const sql = readFileSync(
  new URL('./funding-summary.sql', import.meta.url),
  'utf8',
)

/** One snapshot for the ledger, both counterparties and all currency totals. */
export async function getFundingSummary(
  database: ViewSqlQueryExecutor<QueryResultRow>,
  { filter, trustedRecorders }: $InputBody,
): Promise<$OutputBody> {
  const keys = Object.keys(filter).filter((key) => key !== '$type')
  const [kind] = keys
  if (
    keys.length !== 1 ||
    (kind !== 'by' && kind !== 'to' && kind !== 'from' && kind !== 'for')
  ) {
    throw new FeedError(
      FeedErrorCode.InvalidRequest,
      'Specify exactly one funding filter: by, to, from or for.',
    )
  }
  const target = filter[kind]
  const party = kind === 'for' ? target?.split('/')[2] : target
  if (
    party === undefined ||
    !isDidString(party) ||
    (kind === 'for' && target?.split('/').length !== 5)
  ) {
    throw new FeedError(
      FeedErrorCode.InvalidRequest,
      'Use a DID or, for a funded record, a full record AT-URI with a DID authority.',
    )
  }
  const { rows } = await queryProjection(database, sql, [
    kind,
    target,
    party,
    trustedRecorders,
  ])
  return $output.schema.parse(rows[0])
}
