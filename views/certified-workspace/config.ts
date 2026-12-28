import { readFileSync } from 'node:fs'
import { getBlobCidString, isPlainObject } from '@atproto/lex'
import { toProtocolBlobRef } from '../../src/hydration/validation.js'
import {
  actionRecordView,
  workspaceParams,
} from '../../src/lexicons/org/hypercerts/view/certifiedWorkspace.defs.js'
import {
  assertViewParamsMatchLexicon,
  invalidViewParamValue,
  isValidViewDid,
  parseViewKinds,
} from '../../src/views/params.js'
import {
  accountRef,
  recordRef,
  validCid,
  validDatetime,
  validDid,
} from '../../src/views/refs.js'
import {
  defineSqlViewFeed,
  type ViewFeedFactoryOptions,
  type ViewSqlRuntime,
} from '../../src/views/sql-feed.js'
import type {
  ViewCustomRecordViewDefinition,
  ViewFeedRow,
} from '../../src/views/types.js'

const metadata = {
  id: 'certified-workspace',
  paramsType: workspaceParams.$type,
  acceptedParams: [
    { name: 'actors', description: 'One to 1001 distinct public author DIDs.' },
    {
      name: 'kinds',
      description: 'Actions to include before pagination. Empty selects all.',
    },
  ],
  supportedKinds: [
    'activity',
    'project',
    'list',
    'update',
    'comment',
    'attachment',
    'like',
    'repost',
    'endorsement',
    'badge',
    'evaluation',
    'measurement',
    'account-follow',
    'project-follow',
  ],
}

const sql = readFileSync(new URL('./query.sql', import.meta.url), 'utf8')

const parseParams = (raw: Readonly<Record<string, unknown>>) => {
  const kinds = parseViewKinds(metadata, raw.kinds)
  assertViewParamsMatchLexicon(metadata, workspaceParams, raw)
  if (!Array.isArray(raw.actors) || !raw.actors.every(isValidViewDid)) {
    throw invalidViewParamValue('params.actors must contain valid author DIDs.')
  }
  const actors = [...new Set(raw.actors)]
  // Certified reads up to ten pages of 100 memberships, plus the person.
  if (actors.length === 0 || actors.length > 1001) {
    throw invalidViewParamValue(
      'params.actors must contain 1 to 1001 distinct author DIDs.',
    )
  }
  return { actors, kinds }
}

interface Row {
  uri: string
  did: string
  cid: string
  kind: string
  created_at: string | null
  sort_value: string
  subject: string | null
  context_uri: string | null
}

const mapRow = (row: Row): ViewFeedRow => {
  const actorDid = validDid(row.did)
  if (actorDid === undefined || !metadata.supportedKinds.includes(row.kind))
    throw new Error('Unexpected workspace action')
  const subject = accountRef(row.subject) ?? recordRef(row.subject)
  const context = recordRef(row.context_uri)
  const createdAt = validDatetime(row.created_at)
  const cid = validCid(row.cid)
  return {
    uri: row.uri,
    actorDid,
    kind: row.kind,
    sortAt: row.sort_value,
    ...(cid === undefined ? {} : { cid }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(subject && { subject }),
    ...(context && { context }),
  }
}

const text = (value: unknown, length = 400) =>
  typeof value === 'string' ? value.slice(0, length).toWellFormed() : undefined

const actionView: ViewCustomRecordViewDefinition = {
  $type: actionRecordView.$type,
  validate: actionRecordView,
  build({ uri, context }) {
    if (!context || !isPlainObject(context.record)) return undefined
    const record = context.record
    const base = {
      $type: actionRecordView.$type,
      uri,
      cid: validCid(context.cid),
    }
    switch (context.collection) {
      case 'app.certified.badge.definition': {
        const icon = toProtocolBlobRef(record.icon)
        return {
          ...base,
          title: text(record.title, 160),
          iconCid: icon && validCid(getBlobCidString(icon)),
        }
      }
      case 'app.certified.badge.award':
        return { ...base, shortDescription: text(record.note) }
      case 'org.hypercerts.context.measurement':
        return {
          ...base,
          title: text(record.metric, 160),
          value: text(record.value, 64),
          unit: text(record.unit, 64),
        }
      case 'org.hypercerts.context.attachment': {
        const description = record.description
        const preview = isPlainObject(description)
          ? (description.value ??
            (Array.isArray(description.blocks)
              ? description.blocks
                  .slice(0, 5)
                  .flatMap((entry: unknown) =>
                    isPlainObject(entry) &&
                    isPlainObject(entry.block) &&
                    typeof entry.block.plaintext === 'string'
                      ? [entry.block.plaintext]
                      : [],
                  )
                  .join(' ')
              : undefined))
          : description
        return {
          ...base,
          title: text(record.title, 160),
          contentType: text(record.contentType, 64),
          shortDescription: text(preview) ?? text(record.shortDescription),
        }
      }
      default:
        return undefined
    }
  },
}

export const createViewFeed = (
  runtime: ViewSqlRuntime<Row>,
  _options: ViewFeedFactoryOptions,
) =>
  defineSqlViewFeed<Row, ReturnType<typeof parseParams>>(runtime, {
    ...metadata,
    description:
      'Public actions authored by one or more accounts, newest first.',
    requiresViewer: false,
    recordVisibility: 'exclude-invalid',
    defaultLimit: 25,
    maxLimit: 50,
    recordViews: {
      shared: ['recordViewBasic', 'activityRecordView', 'collectionRecordView'],
      custom: [actionView.$type],
    },
    customRecordViews: [actionView],
    parseParams,
    sql,
    mapRow,
    bind: ({ request, cursor, fetchLimit }) => [
      request.params.actors,
      request.params.kinds,
      cursor?.value ?? null,
      cursor?.uri ?? null,
      fetchLimit,
    ],
  })
