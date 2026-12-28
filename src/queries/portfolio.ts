import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDidString, isPlainObject, utf8Len } from '@atproto/lex'
import type { QueryResultRow } from 'pg'
import {
  decodeCursor,
  encodeCursor,
  timestampUriCursor,
} from '../feed/cursor.js'
import {
  type $InputBody,
  $output,
  type $OutputBody,
} from '../lexicons/org/hypercerts/view/getPortfolio.js'
import { actorImage, collectionImage } from '../views/image-sources.js'
import { queryProjection } from '../views/record-visibility.js'
import { validCid } from '../views/refs.js'
import type { ViewSqlQueryExecutor } from '../views/sql-feed.js'

const sql = readFileSync(new URL('./portfolio.sql', import.meta.url), 'utf8')

function object(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function text(value: unknown, bytes: number) {
  return typeof value === 'string' && value !== '' && utf8Len(value) <= bytes
    ? value
    : undefined
}

function locationOf(did: unknown, raw: unknown) {
  const record = object(raw)
  const name = text(record.name, 1000)
  if (
    name === undefined ||
    typeof did !== 'string' ||
    !isDidString(did) ||
    record.$type !== 'app.certified.location'
  )
    return
  const location = object(record.location)
  const ref = object(location.blob).ref
  return {
    did,
    name,
    locationType: text(record.locationType, 20),
    value:
      location.$type === 'app.certified.location#string'
        ? text(location.string, 10000)
        : undefined,
    blobCid:
      location.$type === 'org.hypercerts.defs#smallBlob'
        ? validCid(object(ref).$link ?? object(ref)['/'] ?? ref)
        : undefined,
  }
}

export async function getPortfolio(
  database: ViewSqlQueryExecutor<QueryResultRow>,
  { actors, trustedRecorders, limit = 100, cursor }: $InputBody,
): Promise<$OutputBody> {
  const scope = [...new Set(actors)]
  const platforms = [...new Set(trustedRecorders)].sort()
  const key = createHash('sha256')
    .update(JSON.stringify([scope[0], scope.slice(1).sort(), platforms]))
    .digest('base64url')
  const id = `portfolio:${key}`
  const after = decodeCursor(id, cursor, timestampUriCursor)
  const { rows } = await queryProjection(database, sql, [
    scope,
    platforms,
    after?.value ?? null,
    after?.uri ?? null,
    limit + 1,
  ])

  const groups = new Set<string>(scope.slice(1))
  const projects = rows.slice(0, limit).map((row: Record<string, unknown>) => {
    const profile = object(row.profile)
    const org = object(row.organization)
    const known = profile.$type === 'app.certified.actor.profile'
    const organization = org.$type === 'app.certified.actor.organization'
    const banner = collectionImage(row.banner)
    return {
      uri: row.uri,
      did: row.did,
      displayName:
        (known ? text(profile.displayName, 640) : undefined) ??
        (organization ? text(org.legalName, 1000)?.trim() : undefined),
      isOrganization: known || organization ? organization : undefined,
      created: {
        personal: row.did === scope[0],
        group: typeof row.did === 'string' && groups.has(row.did),
      },
      funded: { personal: row.funded_personal, group: row.funded_group },
      createdAt: row.created_at ?? undefined,
      startDate: row.start_date ?? undefined,
      endDate: row.end_date ?? undefined,
      title: text(row.title, 800),
      shortDescription: text(row.summary, 3000),
      avatar: actorImage(row.avatar),
      banner:
        banner?.$type === 'org.hypercerts.defs#smallImage' ? undefined : banner,
      location: locationOf(row.location_did, row.location),
    }
  })
  const last = rows[limit - 1]
  return $output.schema.parse({
    projects,
    ...(rows.length > limit && last
      ? {
          cursor: encodeCursor(
            id,
            { uri: String(last.uri), sortValue: String(last.sort_value) },
            timestampUriCursor,
          ),
        }
      : {}),
  })
}
