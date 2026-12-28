import type { $Typed, AtUriString, CidString, DidString } from '@atproto/lex'
import type { Logger } from 'pino'

import {
  accountRef as accountRefSchema,
  groupView,
  itemView,
  recordRef as recordRefSchema,
  type GroupMember,
  type GroupView,
  type ItemView,
} from '../lexicons/org/hypercerts/view/defs.js'
import { buildActorViewBasic } from './actor-views.js'
import type { ViewActorContext, ViewActorReader } from './actor-reader.js'
import type { ViewImageUrlTemplates } from './image-urls.js'
import { buildItemView } from './item-view.js'
import type { ViewRecordContext, ViewRecordReader } from './record-reader.js'
import { buildRecordView } from './record-views.js'
import { validDatetime } from './refs.js'
import type {
  ResolvedViewFeedRequest,
  ViewCustomRecordViewDefinition,
  ViewFeedEntry,
  ViewFeedGroupEntry,
  ViewPartyRef,
  ViewRecordHydration,
} from './types.js'
import type {
  ViewFeedOutputRow,
  ViewGetFeedOutput,
  ViewSkeletonOutput,
} from './view-types.js'

export interface ViewFeedSkeletonReader {
  getFeedSkeleton(input: ResolvedViewFeedRequest): Promise<ViewSkeletonOutput>
}

export interface ViewFeedReader {
  getFeed(input: ResolvedViewFeedRequest): Promise<ViewGetFeedOutput>
}

type ViewRefLike = NonNullable<ItemView['actor']>

const groupMembers = (refs: readonly ViewPartyRef[]): GroupMember[] =>
  refs.map((ref) => ({ ref }))

const invalidGroupRow = (): Error =>
  new Error(
    'View feed group row has an invalid sort timestamp; verify the feed SQL row mapping before serving grouped view pages.',
  )

const buildGroupView = (entry: ViewFeedGroupEntry): $Typed<GroupView> => {
  const from = validDatetime(entry.from)
  const sortAt = validDatetime(entry.sortAt)
  if (from === undefined || sortAt === undefined) throw invalidGroupRow()
  return {
    $type: groupView.$type,
    kind: entry.kind,
    count: entry.count,
    ...(entry.anchor === undefined ? {} : { anchor: entry.anchor }),
    ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    actors: groupMembers(entry.actors),
    ...(entry.subjects === undefined || entry.subjects.length === 0
      ? {}
      : { subjects: groupMembers(entry.subjects) }),
    from,
    sortAt,
  }
}

const buildFeedEntry = (entry: ViewFeedEntry): ViewFeedOutputRow =>
  entry.type === 'item' ? buildItemView(entry.row) : buildGroupView(entry)

const addPartyRef = (
  ref: ViewRefLike | undefined,
  actorDids: Set<DidString>,
): void => {
  if (ref?.$type === accountRefSchema.$type && 'did' in ref) {
    actorDids.add(ref.did)
  }
}

const collectActorDids = (feed: readonly ViewFeedOutputRow[]): DidString[] => {
  const dids = new Set<DidString>()
  for (const row of feed) {
    if (row.$type === itemView.$type) {
      addPartyRef(row.actor, dids)
      addPartyRef(row.subject, dids)
      addPartyRef(row.context, dids)
    } else {
      for (const member of row.actors) addPartyRef(member.ref, dids)
      for (const member of row.subjects ?? []) addPartyRef(member.ref, dids)
    }
  }
  return [...dids]
}

const collectRecordUris = (
  feed: readonly ViewFeedOutputRow[],
): {
  readonly uris: readonly AtUriString[]
  readonly fallbacks: ReadonlyMap<AtUriString, CidString | undefined>
} => {
  const fallbacks = new Map<AtUriString, CidString | undefined>()
  const add = (uri: AtUriString, cid: CidString | undefined): void => {
    const existing = fallbacks.get(uri)
    if (!fallbacks.has(uri) || (existing === undefined && cid !== undefined)) {
      fallbacks.set(uri, cid)
    }
  }
  const addRef = (ref: ViewRefLike | undefined): void => {
    if (ref?.$type === recordRefSchema.$type && 'uri' in ref) {
      add(ref.uri, ref.cid)
    }
  }
  for (const row of feed) {
    if (row.$type === itemView.$type) {
      add(row.uri, row.cid)
      addRef(row.subject)
      addRef(row.context)
    } else {
      if (row.summary?.context !== undefined)
        add(row.summary.context.uri, row.summary.context.cid)
      for (const member of row.actors) addRef(member.ref)
      for (const member of row.subjects ?? []) addRef(member.ref)
    }
  }
  return { uris: [...fallbacks.keys()], fallbacks }
}

/** Projects a selected page into ordered item and group rows without hydration queries. */
export class ViewFeedSkeletonService implements ViewFeedSkeletonReader {
  async getFeedSkeleton(
    resolved: ResolvedViewFeedRequest,
  ): Promise<ViewSkeletonOutput> {
    const page = await resolved.feed.loadPage(resolved.request)
    return {
      feed: page.rows.map(buildFeedEntry),
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    }
  }
}

/**
 * Coordinates one selection page and at most two bounded hydration batches.
 * Empty pages skip both readers; requested identities are deduplicated before querying.
 * Group rows contribute only refs present in their emitted capped arrays.
 */
export class ViewHydratedFeedService implements ViewFeedReader {
  constructor(
    private readonly actors: ViewActorReader,
    private readonly records: ViewRecordReader,
    private readonly imageUrls: ViewImageUrlTemplates,
    private readonly logger?: Pick<Logger, 'warn'>,
  ) {}

  async getFeed(resolved: ResolvedViewFeedRequest): Promise<ViewGetFeedOutput> {
    const page = await resolved.feed.loadPage(resolved.request)
    const feed = page.rows.map(buildFeedEntry)
    const cursor = page.cursor === undefined ? {} : { cursor: page.cursor }
    if (feed.length === 0) {
      return { feed, actors: [], records: [], ...cursor }
    }

    const actorDids = collectActorDids(feed)
    const recordRequests = collectRecordUris(feed)
    const actorContexts =
      actorDids.length === 0
        ? new Map<string, ViewActorContext>()
        : await this.actors.getByDids(actorDids, resolved.feed.recordVisibility)
    const recordBatch =
      recordRequests.uris.length === 0
        ? { records: new Map<string, ViewRecordContext>() }
        : await this.readRecords(resolved, recordRequests.uris)

    const actors = actorDids.map((did) =>
      buildActorViewBasic(did, actorContexts.get(did), this.imageUrls),
    )
    const records = recordRequests.uris.map((uri) =>
      buildRecordView(
        uri,
        recordBatch.records.get(uri),
        recordRequests.fallbacks.get(uri),
        resolved.feed.recordViews,
        this.imageUrls,
        recordBatch.customRecordViews,
        recordBatch.custom?.get(uri),
      ),
    )

    const { engagement } = recordBatch
    return {
      feed,
      actors,
      records,
      ...cursor,
      ...(engagement !== undefined && engagement.length > 0
        ? { engagement }
        : {}),
    }
  }

  // A feed-owned hydrator replaces the generic record batch, not adds to it.
  // On failure keep only projections that can use ordinary records alone.
  private async readRecords(
    resolved: ResolvedViewFeedRequest,
    uris: readonly string[],
  ): Promise<
    ViewRecordHydration & {
      readonly customRecordViews?:
        readonly ViewCustomRecordViewDefinition[] | undefined
    }
  > {
    const readGeneric = () =>
      this.records.getByUris(uris, resolved.feed.recordVisibility)
    if (resolved.feed.hydrateRecords !== undefined) {
      try {
        const hydration = await resolved.feed.hydrateRecords(
          uris,
          resolved.request,
        )
        if (hydration !== undefined) {
          return {
            ...hydration,
            ...(resolved.feed.customRecordViews === undefined
              ? {}
              : { customRecordViews: resolved.feed.customRecordViews }),
          }
        }
      } catch (error) {
        this.logger?.warn(
          { err: error, feedId: resolved.feed.id },
          'view feed custom record hydration failed; falling back to generic record read',
        )
        return {
          records: await readGeneric(),
          customRecordViews: resolved.feed.customRecordViews?.filter(
            (view) => view.independentOfHydration === true,
          ),
        }
      }
    }
    return {
      records: await readGeneric(),
      ...(resolved.feed.customRecordViews === undefined
        ? {}
        : { customRecordViews: resolved.feed.customRecordViews }),
    }
  }
}
