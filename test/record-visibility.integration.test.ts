import { Pool, type QueryResultRow } from 'pg'
import { afterAll, expect, it } from 'vitest'
import { PostgresViewActorReader } from '../src/views/actor-reader.js'
import { DEFAULT_VIEW_IMAGE_URLS } from '../src/views/image-urls.js'
import { PostgresViewRecordReader } from '../src/views/record-reader.js'
import { createRegisteredViewRegistry } from '../src/views/registered.js'
import { ViewHydratedFeedService } from '../src/views/service.js'

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString === undefined || connectionString === '')
  throw new Error('TEST_DATABASE_URL must point to a disposable database.')
const pool = new Pool({ connectionString })
afterAll(() => pool.end())

const actor = 'did:web:author.test'
const project = `at://${actor}/org.hypercerts.collection/project`
const activity = `at://${actor}/org.hypercerts.claim.activity/work`
const update = `at://${actor}/org.hypercerts.context.attachment/post`

// Supply the three relations as statement-local fixtures. No schema creation,
// migrations or shared state, even in a database without a record validator.
const fixtures = `
  WITH happyview_records AS (
    SELECT 'at://${actor}/' || collection || '/' || key AS uri,
      '${actor}' AS did, collection, 'current' AS cid,
      '2026-01-01T00:00:00Z' AS indexed_at,
      (body::jsonb || jsonb_build_object('$type', collection))::text AS record
    FROM (VALUES
      ('app.certified.actor.profile','self','{"displayName":"Hidden"}'),
      ('app.certified.actor.organization','self','{}'),
      ('org.hypercerts.collection','project','{"type":"project"}'),
      ('app.certified.graph.entityFollow','follow','{"subject":{"uri":"${project}","cid":"current"}}'),
      ('org.hypercerts.claim.activity','work','{"title":"Hidden activity"}'),
      ('org.hypercerts.context.attachment','post','{"contentType":"update","title":"Visible","subjects":[{"uri":"${activity}"}]}'),
      ('app.certified.feed.like','like','{"subject":{"uri":"${update}","cid":"current"}}')
    ) AS records(collection, key, body)
  ), invalid_records AS (
    SELECT uri, CASE WHEN uri = '${update}' THEN 'old' ELSE cid END AS cid,
      CASE WHEN collection = 'app.certified.graph.entityFollow' THEN 'other' ELSE collection END AS collection
    FROM happyview_records
  ), happyview_record_refs AS (
    SELECT uri AS source_uri, '${update}' AS target_uri, collection
    FROM happyview_records WHERE collection = 'app.certified.feed.like'
  )
`

function fixture(failEngagement = false) {
  const database = {
    query<T extends QueryResultRow>(
      sql: string,
      values: readonly unknown[] = [],
    ) {
      if (sql.includes('pg_catalog.pg_class'))
        return pool.query<T>('SELECT true AS present')
      if (failEngagement && sql.includes('ref_counts'))
        throw new Error('engagement unavailable')
      const statement = sql.replace(
        'hc_validation.invalid_records',
        'invalid_records',
      )
      return pool.query<T>(
        `${fixtures} SELECT * FROM (${statement}) AS result`,
        [...values],
      )
    },
  }
  const registry = createRegisteredViewRegistry(database, {
    trustedQualityLabelerDids: [],
  })
  const service = new ViewHydratedFeedService(
    new PostgresViewActorReader(database),
    new PostgresViewRecordReader(database),
    DEFAULT_VIEW_IMAGE_URLS,
  )
  return (id: string, fields: Record<string, unknown>) => {
    const feed = registry.get(id)
    const params = feed.parseParams({ $type: feed.paramsType, ...fields })
    return service.getFeed({
      feed,
      request: { viewerDid: actor, params, limit: 1 },
    })
  }
}

it('filters roots, project-follow lookups and primary records before paging, with generic hydration', async () => {
  const read = fixture()
  const timeline = await read('certified-timeline', { subject: project })
  expect(timeline.feed).toEqual([])
  const page = await read('certified-workspace', { actors: [actor] })
  expect(page.feed).toMatchObject([{ uri: update }])
  expect(page.cursor).toBeUndefined()
  expect(page.actors).toEqual([{ did: actor, isOrganization: false }])
  expect(page.records.find((row) => row.uri === activity)).toEqual({
    $type: 'org.hypercerts.view.defs#recordViewBasic',
    uri: activity,
  })
})

it.each([false, true])(
  'filters engagement sources, display records and fallback reads (engagement failure: %s)',
  async (failEngagement) => {
    const page = await fixture(failEngagement)('certified-profile', {
      actorDid: actor,
      includeEngagement: true,
    })
    expect(page.feed).toMatchObject([{ uri: update }])
    expect(page.cursor).toBeUndefined()
    expect(page.records.find((row) => row.uri === update)).toMatchObject({
      title: 'Visible',
    })
    expect(page.records.find((row) => row.uri === activity)).toEqual({
      $type: 'org.hypercerts.view.defs#recordViewBasic',
      uri: activity,
    })
    if (failEngagement) expect(page.engagement).toBeUndefined()
    else
      expect(page.engagement?.find((row) => row.uri === update)).toMatchObject({
        likeCount: 0,
        viewerLike: null,
      })
  },
)
