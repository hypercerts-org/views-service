import { Pool } from 'pg'
import { afterAll, expect, it, vi } from 'vitest'
import { getAccountStats } from '../src/queries/account-stats.js'

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString === undefined || connectionString === '')
  throw new Error('TEST_DATABASE_URL must point to a disposable database.')
const pool = new Pool({ connectionString })
afterAll(() => pool.end())

const alice = 'did:web:alice.test'
const bob = 'did:web:bob.test'
const eve = 'did:web:eve.test'
const collection = 'org.hypercerts.collection'
const definition = 'app.certified.badge.definition'
const award = 'app.certified.badge.award'
const response = 'app.certified.badge.response'
const follow = 'app.certified.graph.follow'
const entity = 'app.certified.graph.entityFollow'

// Statement-local records and validator verdicts, including on an empty
// database. Bind fixtures separately from the production query's DID array.
function fixture(indexed = false) {
  const records: object[] = []
  function add(
    did: string,
    collection: string,
    key: string,
    body: Record<string, unknown> | string,
    invalid?: string,
    indexed = '2026-01-01T00:00:00Z',
  ) {
    const uri = `at://${did}/${collection}/${key}`
    records.push({
      did,
      uri,
      collection,
      cid: 'current',
      indexed_at: indexed,
      record:
        typeof body === 'string'
          ? body
          : JSON.stringify({ $type: collection, ...body }),
      invalid,
    })
    return uri
  }
  const read = vi.fn((sql: string, values: readonly unknown[] = []) =>
    pool.query(
      `WITH happyview_records AS (
        SELECT * FROM jsonb_to_recordset($3::jsonb) AS r(
          did text, uri text, collection text, cid text, indexed_at text, record text, invalid text)
      ), invalid_records AS (
        SELECT uri, collection, invalid AS cid FROM happyview_records WHERE invalid IS NOT NULL
      ) SELECT * FROM (${sql.replace('hc_validation.invalid_records', 'invalid_records')}) result`,
      [...values, JSON.stringify(records)],
    ),
  )
  const database = {
    query: (sql: string, values?: readonly unknown[]) =>
      sql.includes('pg_catalog.pg_class')
        ? pool.query('SELECT true AS present, $1::boolean AS indexed', [
            indexed,
          ])
        : read(sql, values),
  }
  return { add, database, read }
}

it.each([false, true])(
  'counts distinct follows and live project targets in one full workspace batch (indexed: %s)',
  async (indexed) => {
    const { add, database, read } = fixture(indexed)
    const project = add(bob, collection, 'p', { type: 'project' }, 'old')
    const hidden = add(
      bob,
      collection,
      'hidden',
      { type: 'project' },
      'current',
    )
    const list = add(bob, collection, 'list', { type: 'list:accounts' })
    add(bob, collection, 'other', { type: 'list:unknown' })
    add(bob, collection, 'malformed', '{')
    add(bob, 'org.hypercerts.context.evaluation', 'evaluation', {})
    add(bob, 'org.hypercerts.claim.activity', 'activity', {})
    add(alice, follow, 'a', { subject: bob })
    add(alice, follow, 'b', { subject: bob })
    add(eve, follow, 'c', { subject: bob }, 'current')
    add(eve, follow, 'd', { subject: alice })
    for (const [i, uri] of [
      project,
      project,
      hidden,
      list,
      `${project}gone`,
    ].entries())
      add(alice, entity, String(i), { subject: { uri } })
    const actors = [
      alice,
      bob,
      ...Array.from(
        { length: 999 },
        (_, i) => `did:web:g${String(i)}.test` as const,
      ),
    ] as const
    const { accounts } = await getAccountStats(database, {
      actors: [...actors],
    })
    expect(read).toHaveBeenCalledTimes(1)
    expect(accounts.map((a) => a.did)).toEqual(actors)
    expect(accounts[0]).toMatchObject({ following: 2, followers: 1 })
    expect(accounts[1]).toMatchObject({
      followers: 1,
      following: 0,
      projects: 1,
      lists: 1,
      evaluations: 1,
      activities: 1,
    })
    expect(accounts.at(-1)).toMatchObject({
      projects: 0,
      followers: 0,
      badgesIssued: 0,
    })
    expect(
      (await getAccountStats(database, { actors: [alice] })).accounts,
    ).toEqual([accounts[0]])
  },
)

it('excludes only legacy project follows, preserving genuine and third-party account follows', async () => {
  const { add, database } = fixture()
  const via = (owner: string) => ({ uri: `at://${owner}/${collection}/list` })
  add(alice, follow, 'legacy', { subject: bob, via: via(bob) })
  add(alice, follow, 'mixed', { subject: eve, via: via(eve) })
  add(alice, follow, 'genuine', { subject: eve })
  add(bob, follow, 'third-party', { subject: alice, via: via(eve) })
  add(eve, follow, 'starter-pack', {
    subject: alice,
    via: { uri: `at://${alice}/app.bsky.graph.starterpack/pack` },
  })
  const { accounts } = await getAccountStats(database, {
    actors: [alice, bob, eve],
  })
  expect(accounts).toMatchObject([
    { did: alice, followers: 2, following: 1 },
    { did: bob, followers: 0, following: 1 },
    { did: eve, followers: 1, following: 1 },
  ])
})

it.each([false, true])(
  'accepts string and typed DID subjects and counts named self-endorsements as badges (indexed: %s)',
  async (indexed) => {
    const { add, database } = fixture(indexed)
    const badge = {
      uri: add(alice, definition, 'named', {
        title: 'Trusted Evaluator',
        badgeType: 'endorsement',
      }),
      cid: 'current',
    }
    add(alice, award, 'self', {
      badge,
      subject: { $type: 'app.certified.defs#did', did: alice },
    })
    add(bob, award, 'legacy', { badge, subject: alice })
    add(bob, award, 'untyped', { badge, subject: { did: alice } })
    add(bob, award, 'wrong-type', {
      badge,
      subject: { $type: 'other.type#did', did: alice },
    })
    const { accounts } = await getAccountStats(database, { actors: [alice] })
    expect(accounts).toMatchObject([
      {
        did: alice,
        endorsementsReceived: 2,
        endorsementsGiven: 1,
        badgesUnanswered: 2,
        badgesAwarded: 1,
      },
    ])
  },
)

it('separates API endorsement totals from permitted badge cards and pins responses to the exact award CID', async () => {
  const { add, database } = fixture()
  const plain = { title: ' Endorsement ', badgeType: 'endorsement' }
  const simple = add(bob, definition, 'plain', plain)
  add(bob, definition, 'legacy', { ...plain, badgeType: 'Endorsement' })
  const named = add(bob, definition, 'named', {
    title: 'Trusted Evaluator',
    badgeType: 'endorsement',
    allowedIssuers: [{ did: bob }],
  })
  const badge = add(bob, definition, 'badge', {
    title: 'Award',
    badgeType: 'recognition',
  })
  const closed = add(bob, definition, 'closed', {
    ...plain,
    allowedIssuers: [],
  })
  const invalid = add(bob, definition, 'invalid', plain, 'current')
  const give = (key: string, uri: string, issuer = bob, verdict?: string) =>
    add(
      issuer,
      award,
      key,
      {
        subject: { $type: 'app.certified.defs#did', did: alice },
        badge: { uri, cid: 'older-definition' },
      },
      verdict,
    )
  give('first', simple)
  give('second', simple)
  give('forbidden', named, eve)
  give('closed', closed)
  give('invalid', invalid)
  give('hidden', badge, bob, 'current')
  const trusted = give('trusted', named)
  const rejected = give('rejected', named)
  const pending = give('pending', badge)
  const reply = (uri: string, status: string, cid = 'current') => ({
    badgeAward: { uri, cid },
    response: status,
  })
  add(alice, response, 'rejected', reply(rejected, 'rejected'))
  add(alice, response, 'old', reply(trusted, 'rejected'))
  add(
    alice,
    response,
    'new',
    reply(trusted, 'accepted'),
    undefined,
    '2026-01-01T01:00:00Z',
  )
  add(alice, response, 'stale', reply(pending, 'accepted', 'previous'))
  add(alice, response, 'ignored', reply(pending, 'rejected'), 'current')
  add(eve, response, 'spoof', reply(pending, 'accepted'))
  const { accounts } = await getAccountStats(database, {
    actors: [alice, bob, alice],
  })
  expect(accounts).toMatchObject([
    {
      did: alice,
      // The API total includes the forbidden and closed awards. The badge
      // cards and endorser faces separately check allowedIssuers.
      endorsementsReceived: 5,
      endorsementsHidden: 1,
      followers: 0,
      badgesAccepted: 1,
      badgesUnanswered: 1,
      badgesRejected: 1,
    },
    {
      did: bob,
      badgesIssued: 5,
      badgesCreated: 2,
      endorsementsGiven: 5,
      badgesAwarded: 3,
    },
  ])
  expect(
    (await getAccountStats(database, { actors: [alice] })).accounts,
  ).toEqual([accounts[0]])
})
