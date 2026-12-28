import type { LexRouter } from '@atproto/lex-server'
import type { Logger } from 'pino'
import type { OptionalServiceAuth } from '../auth/service-auth.js'
import * as stats from '../lexicons/org/hypercerts/view/getAccountStats.js'
import * as funding from '../lexicons/org/hypercerts/view/getFundingSummary.js'
import * as portfolio from '../lexicons/org/hypercerts/view/getPortfolio.js'
import { executeView, rejectUnverifiedAuthorization } from './view-procedure.js'

// These public reads have independent Lexicons. They do not consume a feed
// cursor, a viewer's follows or an authenticated account's memberships.
export interface ViewQueries {
  getAccountStats(input: stats.$InputBody): Promise<unknown>
  getFundingSummary(input: funding.$InputBody): Promise<unknown>
  getPortfolio(input: portfolio.$InputBody): Promise<unknown>
}

export const queryRoutes = [
  { nsid: stats.$nsid, label: 'view_account_stats' },
  { nsid: funding.$nsid, label: 'view_funding_summary' },
  { nsid: portfolio.$nsid, label: 'view_portfolio' },
].map(({ nsid, label }) => ({
  nsid,
  label,
  path: `/xrpc/${nsid}`,
  method: 'POST' as const,
}))

export function registerViewQueries(
  router: LexRouter,
  queries: ViewQueries,
  logger: Logger,
  auth: OptionalServiceAuth = rejectUnverifiedAuthorization,
) {
  router.add(stats.default, {
    auth,
    handler: ({ input }) =>
      executeView(logger, 'account stats failed', async () =>
        stats.$output.schema.parse(await queries.getAccountStats(input.body)),
      ),
  })
  router.add(funding.default, {
    auth,
    handler: ({ input }) =>
      executeView(logger, 'funding summary failed', async () =>
        funding.$output.schema.parse(
          await queries.getFundingSummary(input.body),
        ),
      ),
  })
  router.add(portfolio.default, {
    auth,
    handler: ({ input }) =>
      executeView(logger, 'portfolio failed', async () =>
        portfolio.$output.schema.parse(await queries.getPortfolio(input.body)),
      ),
  })
}
