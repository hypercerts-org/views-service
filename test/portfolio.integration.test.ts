import { Client } from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { $input } from '../src/lexicons/org/hypercerts/view/getPortfolio.js'
import { getPortfolio } from '../src/queries/portfolio.js'

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString === undefined || connectionString === '')
  throw new Error('TEST_DATABASE_URL must point to a disposable database.')
const client = new Client({ connectionString })
const me = 'did:web:me.test'
const group = 'did:web:group.test'
const other = 'did:web:other.test'
const partner = 'did:web:partner.test'
const project = 'org.hypercerts.collection'
const activity = 'org.hypercerts.claim.activity'
const receipt = 'org.hypercerts.funding.receipt'
const cid = 'bafkreie4co62vc6zxwzeiwrlzpupc6f3iaprdvz3q3zcszb6rugrpvgxzu'
const ref = (uri: string) => ({ uri, cid: 'stale' })
const item = (uri: string) => ({ itemIdentifier: ref(uri) })
const input = { actors: [me, group], trustedRecorders: [partner] }
const own = `at://${me}/${project}/z`
const theirs = `at://${other}/${project}/a`

// Keep all fixtures connection-local, including the optional validator.
const db = {
  query(sql: string, values: readonly unknown[] = []) {
    if (sql.includes('pg_catalog.pg_class'))
      return client.query('SELECT true AS present')
    return client.query(
      sql.replace('hc_validation.invalid_records', 'invalid_records'),
      [...values],
    )
  },
}
async function add(
  did: string,
  collection: string,
  key: string,
  fields: Record<string, unknown>,
  invalid = false,
) {
  const uri = `at://${did}/${collection}/${key}`
  const body = JSON.stringify({ $type: collection, ...fields })
  await client.query('INSERT INTO happyview_records VALUES ($1,$2,$3,$4,$5)', [
    uri,
    did,
    collection,
    cid,
    body,
  ])
  if (invalid)
    await client.query('INSERT INTO invalid_records VALUES ($1,$2,$3)', [
      uri,
      cid,
      collection,
    ])
  if (collection === project) {
    await client.query(
      `INSERT INTO happyview_record_refs
      SELECT $1, unnest($2::text[]), $3`,
      [uri, [...new Set(body.match(/at:\/\/[^"]+/g))], collection],
    )
  }
  return uri
}

beforeAll(async () => {
  await client.connect()
  await client.query(`
    CREATE TEMP TABLE happyview_records (uri text PRIMARY KEY, did text, collection text, cid text, record text);
    CREATE TEMP TABLE happyview_record_refs (source_uri text, target_uri text, collection text, PRIMARY KEY (source_uri, target_uri));
    CREATE TEMP TABLE invalid_records (uri text, cid text, collection text);
  `)
  const start = await add(group, activity, 'start', {
    startDate: '2000-01-01T04:00:00+05:00',
    createdAt: '1997-01-01T00:00:00Z',
  })
  const end = await add(other, activity, 'end', {
    endDate: '2005-01-01T00:00:00Z',
    createdAt: '2037-01-01T00:00:00Z',
  })
  const undated = await add(me, activity, 'fallback', {
    startDate: 'invalid',
    createdAt: '2010-03-01T00:00:00Z',
  })
  const hidden = await add(
    other,
    activity,
    'hidden',
    { startDate: '1910-01-01T00:00:00Z' },
    true,
  )
  const local = await add(other, 'app.certified.location', 'local', {
    name: 'Nairobi, Kenya',
    locationType: 'coordinate-decimal',
    location: { $type: 'app.certified.location#string', string: '-1,36' },
  })
  const remote = await add(group, 'app.certified.location', 'remote', {
    name: 'Somewhere',
    locationType: 'geojson-point',
    location: {
      $type: 'org.hypercerts.defs#smallBlob',
      blob: { ref: { $link: cid } },
    },
  })
  await add(other, 'app.certified.actor.profile', 'self', {
    displayName: 'Owner',
  })
  await add(group, 'app.certified.actor.organization', 'self', {
    legalName: 'Group',
  })
  const base = { type: 'project', createdAt: '2021-01-01T00:00:00Z' }
  await add(me, project, 'z', {
    ...base,
    title: 'Own',
    location: { uri: local, cid },
    items: [item(start), item(end), item(undated), item(hidden)],
  })
  await add(group, project, 'a', {
    ...base,
    createdAt: '2020-12-31T23:00:00-01:00',
    location: ref(local),
    items: [item(end)],
  })
  await add(other, project, 'a', {
    ...base,
    title: 'Theirs',
    location: { uri: remote, cid },
    items: [item(end)],
  })
  await add(me, project, 'hidden', { ...base }, true)
  await add(group, project, 'list', {
    ...base,
    type: 'list:certs',
    items: [item(end)],
  })
  await add(other, project, 'unrelated', { ...base, extra: ref(end) })
  await add(me, project, 'bad-time', {
    ...base,
    createdAt: 'infinity',
    items: 42,
  })
  await client.query(`INSERT INTO invalid_records VALUES ($1,'older',$2)`, [
    own,
    project,
  ])
  await client.query(`INSERT INTO happyview_records VALUES ($1,$2,$3,$4,'{')`, [
    `at://${me}/${project}/broken`,
    me,
    project,
    cid,
  ])
  const gift = (did: string, uri: string) => ({
    from: { $type: 'app.certified.defs#did', did },
    for: ref(uri),
  })
  await add(me, receipt, 'mine', gift(me, own))
  await add(me, receipt, 'also', gift(me, theirs))
  await add(partner, receipt, 'platform', gift(group, end))
  await add(group, receipt, 'again', gift(group, theirs))
  for (const [key, recorder, from] of [
    ['spoof', other, me],
    ['cross', me, group],
    ['different', partner, other],
    ['invalid', partner, me],
  ] as const) {
    const target = await add(other, project, key, base)
    await add(
      recorder,
      receipt,
      key,
      { ...gift(from, target), via: { did: partner } },
      key === 'invalid',
    )
  }
})
afterAll(() => client.end())

it('returns the same portfolio with the API sender index and a plain HappyView database', async () => {
  const indexed = {
    query: (sql: string, values?: readonly unknown[]) =>
      sql.includes('pg_catalog.pg_class')
        ? client.query('SELECT true AS present, true AS indexed')
        : db.query(sql, values),
  }
  const params = $input.schema.parse(input)
  expect(await getPortfolio(indexed, params)).toEqual(
    await getPortfolio(db, params),
  )
})

it('combines created, sender-recorded and platform-funded roles once per project, with page-local places and activity bounds', async () => {
  const { projects, cursor } = await getPortfolio(
    db,
    $input.schema.parse(input),
  )
  expect(cursor).toBeUndefined()
  expect(projects.map((p) => p.uri)).toEqual([
    own,
    theirs,
    `at://${group}/${project}/a`,
    `at://${me}/${project}/bad-time`,
  ])
  expect(projects[0]).toMatchObject({
    created: { personal: true, group: false },
    funded: { personal: true, group: true },
    startDate: '1999-12-31T23:00:00.000000Z',
    endDate: '2010-03-01T00:00:00.000000Z',
    location: { did: other, name: 'Nairobi, Kenya', value: '-1,36' },
  })
  expect(projects[1]).toMatchObject({
    displayName: 'Owner',
    isOrganization: false,
    created: { personal: false, group: false },
    funded: { personal: true, group: true },
    location: { did: group, blobCid: cid },
    startDate: '2005-01-01T00:00:00.000000Z',
    endDate: '2005-01-01T00:00:00.000000Z',
  })
  expect(projects[2]).toMatchObject({
    displayName: 'Group',
    isOrganization: true,
    created: { personal: false, group: true },
    funded: { personal: false, group: true },
  })
  // The same URI as the first project, but pinned to a different CID.
  // The API resolves the latest location even if the collection pinned an older CID.
  expect(projects[2]?.location).toMatchObject({ did: other, value: '-1,36' })
  expect(projects[3]?.createdAt).toBeUndefined()
  expect(projects[3]?.startDate).toBeUndefined()
  expect(projects[0]).not.toHaveProperty('items')
  expect(projects[0]).not.toHaveProperty('activityUris')
})

it('pages after grouping, breaking equal creation instants by record key then URI, and binds cursors to scope and policy', async () => {
  const first = await getPortfolio(
    db,
    $input.schema.parse({ ...input, limit: 2 }),
  )
  expect(first.projects.map((p) => p.uri)).toEqual([own, theirs])
  expect(first.cursor).toBeTruthy()
  const next = {
    ...input,
    actors: [me, me, group],
    cursor: first.cursor,
    limit: 2,
  }
  const second = await getPortfolio(db, $input.schema.parse(next))
  expect(second.projects.map((p) => p.uri)).toEqual([
    `at://${group}/${project}/a`,
    `at://${me}/${project}/bad-time`,
  ])
  expect(second.cursor).toBeUndefined()
  for (const changed of [{ actors: [group, me] }, { trustedRecorders: [] }]) {
    await expect(
      getPortfolio(db, $input.schema.parse({ ...next, ...changed })),
    ).rejects.toMatchObject({ code: 'InvalidCursor' })
  }
  const personal = await getPortfolio(
    db,
    $input.schema.parse({ ...input, actors: [me] }),
  )
  expect(personal.projects.map((p) => p.uri)).toEqual([
    own,
    theirs,
    `at://${me}/${project}/bad-time`,
  ])
  expect(personal.projects[0]?.funded).toEqual({ personal: true, group: false })
})

it('ignores a trusted receipt whose sender DID lacks the explicit party type', async () => {
  const sender = 'did:web:untyped.test'
  await add(partner, receipt, 'untyped', {
    from: { did: sender },
    for: ref(own),
  })
  const request = { actors: [sender], trustedRecorders: [partner] }
  const result = await getPortfolio(db, $input.schema.parse(request))
  expect(result.projects).toEqual([])
})

it('finds every project for one funded activity and dates beyond the old 500-item lookup cap', async () => {
  const sender = 'did:web:sender.test'
  const target = await add(other, activity, 'shared', {
    startDate: '2001-01-01T00:00:00Z',
  })
  await add(partner, receipt, 'shared', {
    from: { $type: 'app.certified.defs#did', did: sender },
    for: ref(target),
  })
  const last = await add(other, activity, 'last', {
    createdAt: '2025-01-01T00:00:00Z',
  })
  for (let i = 0; i <= 100; i++) {
    const items = [item(target)]
    if (i === 0) {
      for (let n = 1; n < 500; n++)
        items.push(item(`at://${group}/${activity}/missing${String(n)}`))
      items.push(item(last))
    }
    await add(other, project, `shared${String(i)}`, { type: 'project', items })
  }
  const request = { actors: [sender], trustedRecorders: [partner] }
  const first = await getPortfolio(db, $input.schema.parse(request))
  expect(first.projects).toHaveLength(100)
  expect(first.cursor).toBeTruthy()
  const second = await getPortfolio(
    db,
    $input.schema.parse({ ...request, cursor: first.cursor }),
  )
  expect(second.cursor).toBeUndefined()
  expect(second.projects).toHaveLength(1)
  expect(second.projects[0]).toMatchObject({
    uri: `at://${other}/${project}/shared0`,
    created: { personal: false, group: false },
    funded: { personal: true, group: false },
    startDate: '2001-01-01T00:00:00.000000Z',
    endDate: '2025-01-01T00:00:00.000000Z',
  })
})
