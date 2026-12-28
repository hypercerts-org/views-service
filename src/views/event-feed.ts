import { readFileSync } from 'node:fs'
import { isPlainObject, type Schema } from '@atproto/lex'
import { eventRecordView } from '../lexicons/org/hypercerts/view/defs.js'
import { PostgresViewEngagementReader } from './engagement-reader.js'
import {
  assertViewParamsMatchLexicon,
  invalidViewParamValue,
  isValidViewDid,
  parseViewKinds,
} from './params.js'
import {
  accountRef,
  recordRef,
  validAtUri,
  validCid,
  validDatetime,
  validDid,
} from './refs.js'
import { defineSqlViewFeed, type ViewSqlRuntime } from './sql-feed.js'
import type { ViewCustomRecordViewDefinition } from './types.js'

export interface EventRow extends Record<string, unknown> {
  size: number
  oldest: string
  authors: string[]
  recipients: string[] | null
  donors: number
  targets: number
  amounts: { currency: string; amount: string }[] | null
  uri: string
  did: string
  cid: string
  kind: string
  subject: string | null
  context_uri: string | null
  created_at: string | null
  sort_value: string
}

const refs = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).flatMap(
    (item: unknown) => validAtUri(isPlainObject(item) ? item.uri : item) ?? [],
  )

// Project explicitly. Never forward a source record or unrelated top-level fields.
const eventView: ViewCustomRecordViewDefinition = {
  independentOfHydration: true,
  $type: eventRecordView.$type,
  validate: eventRecordView,
  build({ uri, context }) {
    if (context === undefined || !isPlainObject(context.record))
      return undefined
    const r = context.record
    const base = {
      uri,
      $type: eventRecordView.$type,
      cid: validCid(context.cid),
      createdAt: validDatetime(r.createdAt),
    }
    const text = (key: string) =>
      typeof r[key] === 'string' ? r[key] : undefined
    const title = text('title')
    const shortDescription = text('shortDescription')
    const subjects = refs(r.subjects ?? r.subject)
    const content = Array.isArray(r.content) ? r.content : undefined
    const startDate = text('startDate')
    const endDate = text('endDate')
    switch (context.collection) {
      case 'org.hypercerts.collection':
        return {
          ...base,
          title,
          shortDescription,
          avatar: r.avatar,
          banner: r.banner,
          activityUris: refs(
            Array.isArray(r.items)
              ? r.items.map((item: unknown) =>
                  isPlainObject(item) ? item.itemIdentifier : undefined,
                )
              : [],
          ).filter(
            (ref) => ref.split('/')[3] === 'org.hypercerts.claim.activity',
          ),
        }
      case 'org.hypercerts.claim.activity':
        return {
          ...base,
          title,
          shortDescription,
          description: r.description,
          image: r.image,
          workScope: r.workScope,
          startDate,
          endDate,
        }
      case 'org.hypercerts.context.attachment':
        return {
          ...base,
          title,
          shortDescription,
          subjects,
          content,
          description: r.description,
          contentType: text('contentType'),
          capturedAt: validDatetime(r.capturedAt),
        }
      case 'org.hypercerts.context.evaluation':
        return {
          ...base,
          subjects,
          content,
          summary: text('summary'),
          score: r.score,
        }
      case 'org.hypercerts.context.measurement':
        return {
          ...base,
          subjects,
          startDate,
          endDate,
          metric: text('metric'),
          value: text('value'),
          unit: text('unit'),
          methodType: text('methodType'),
          comment: text('comment'),
          sourceUrl: text('sourceUrl'),
          methodURI: text('methodURI'),
          evidenceURI: Array.isArray(r.evidenceURI)
            ? r.evidenceURI.filter((v: unknown) => typeof v === 'string')
            : undefined,
        }
      case 'app.certified.badge.definition':
        return {
          ...base,
          title,
          badgeType: text('badgeType'),
          description: text('description'),
          icon: r.icon,
        }
      case 'app.certified.badge.award':
        return {
          ...base,
          note: text('note'),
          validUntil: text('validUntil'),
          url: text('url'),
        }
      case 'org.hypercerts.funding.receipt':
        return {
          ...base,
          amount: text('amount') ?? text('netAmount'),
          currency:
            text('amount') === undefined
              ? text('netCurrency')
              : text('currency'),
          from: r.from,
          to: r.to,
          paymentNetwork: text('paymentNetwork'),
        }
      default:
        return undefined
    }
  },
}

const tail = readFileSync(new URL('./event-page.sql', import.meta.url), 'utf8')
interface EventConfig {
  id: string
  description: string
  paramsType: string
  schema: Schema
  query: URL
  supportedKinds: string[]
  scope: {
    name: string
    description: string
    valid: (value: string) => boolean
  }
}

export const eventFeed = (
  runtime: ViewSqlRuntime<EventRow>,
  config: EventConfig,
) => {
  const { scope, schema, query, ...metadata } = config
  const info = {
    ...metadata,
    recordVisibility: 'exclude-invalid' as const,
    acceptedParams: [
      { name: scope.name, description: scope.description },
      {
        name: 'trustedRecorders',
        description: 'Up to 64 platform DIDs for funding attribution.',
      },
      {
        name: 'kinds',
        description: 'Event kinds to select before pagination.',
      },
      {
        name: 'includeEngagement',
        description: 'Include engagement when a viewer is supplied.',
      },
    ],
  }
  const parseParams = (raw: Readonly<Record<string, unknown>>) => {
    const kinds = parseViewKinds(info, raw.kinds)
    assertViewParamsMatchLexicon(info, schema, raw)
    const target = raw[scope.name]
    if (typeof target !== 'string' || !scope.valid(target))
      throw invalidViewParamValue(`Invalid params.${scope.name}.`)
    const list = raw.trustedRecorders ?? []
    if (!Array.isArray(list) || !list.every(isValidViewDid))
      throw invalidViewParamValue('Invalid trustedRecorders.')
    const recorders = [...new Set(list)]
    if (recorders.length > 64)
      throw invalidViewParamValue('At most 64 distinct trustedRecorders.')
    return {
      target,
      recorders,
      kinds,
      includeEngagement: raw.includeEngagement === true,
    }
  }
  return defineSqlViewFeed<EventRow, ReturnType<typeof parseParams>>(runtime, {
    ...info,
    requiresViewer: false,
    defaultLimit: 20,
    maxLimit: 50,
    recordViews: { shared: ['recordViewBasic'], custom: [eventView.$type] },
    customRecordViews: [eventView],
    parseParams,
    sql: readFileSync(query, 'utf8') + tail,
    bind: ({ request: { params }, cursor, fetchLimit }) => [
      params.target,
      params.recorders,
      params.kinds,
      cursor?.value ?? null,
      cursor?.uri ?? null,
      fetchLimit,
    ],
    hydrateRecords: (uris, { params, viewerDid }) =>
      viewerDid !== undefined &&
      'includeEngagement' in params &&
      params.includeEngagement === true
        ? new PostgresViewEngagementReader(runtime.database).getByUris(
            uris,
            viewerDid,
            info.recordVisibility,
          )
        : undefined,
    mapRow(row) {
      const actorDid = validDid(row.did)
      if (actorDid === undefined || !info.supportedKinds.includes(row.kind))
        throw new Error('Invalid event')
      const cid = validCid(row.cid)
      const createdAt = validDatetime(row.created_at)
      const subject = accountRef(row.subject) ?? recordRef(row.subject)
      const context = recordRef(row.context_uri)
      const uri = validAtUri(row.uri)
      if (uri === undefined) throw new Error('Invalid event URI')
      const group =
        row.size > 1
          ? {
              type: 'group' as const,
              kind: row.kind,
              count: row.size,
              from: row.oldest,
              sortAt: row.sort_value,
              actors: row.authors.flatMap((did) => accountRef(did) ?? []),
              subjects: (row.recipients ?? []).flatMap((value) => {
                const ref = accountRef(value) ?? recordRef(value)
                return ref === undefined ? [] : [ref]
              }),
              summary: {
                uri,
                ...(context && { context }),
                ...(row.kind.startsWith('gift-')
                  ? {
                      donors: row.donors,
                      targetCount: row.targets,
                      totals: row.amounts ?? [],
                    }
                  : {}),
              },
            }
          : undefined
      return {
        ...(group === undefined ? {} : { group }),
        actorDid,
        uri: row.uri,
        kind: row.kind,
        sortAt: row.sort_value,
        ...(cid === undefined ? {} : { cid }),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(subject && { subject }),
        ...(context && { context }),
      }
    },
  })
}
