import { Pool } from 'pg'
import { afterAll, expect, it } from 'vitest'
import { getFundingSummary } from '../src/queries/funding-summary.js'
import type { ReceiptFilter } from '../src/lexicons/org/hypercerts/view/getFundingSummary.js'

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString === undefined || connectionString === '')
  throw new Error('TEST_DATABASE_URL must point to a disposable database.')
const pool = new Pool({ connectionString })
afterAll(() => pool.end())

const owner = 'did:web:recipient.test'
const donor = 'did:web:sender.test'
const partner = 'did:web:platform.test'
const outsider = 'did:web:other.test'
const project = `at://${owner}/org.hypercerts.collection/project` as const
const activity = `at://${owner}/org.hypercerts.claim.activity/work` as const
const account = (did: string) => ({ $type: 'app.certified.defs#did', did })
const text = (value: string) => ({
  $type: 'org.hypercerts.funding.receipt#text',
  value,
})
const ref = (uri: string, cid = 'current') => ({
  $type: 'com.atproto.repo.strongRef',
  uri,
  cid,
})
const payment = {
  from: account(donor),
  to: account(owner),
  amount: '10',
  currency: 'USD',
}
const usd = (amount: string, gifts = 1) => ({ amount, currency: 'USD', gifts })

// Statement-local fixtures also exercise the invalid_records anti-join. A
// source URI occurs once even if two fields mention the same target.
function fixture(entries: [string, unknown, string?][], indexed = false) {
  const rows = entries.map(([did, body, invalid], i) => ({
    did,
    uri: `at://${did}/org.hypercerts.funding.receipt/${String(i)}`,
    record: typeof body === 'string' ? body : JSON.stringify(body),
    invalid,
  }))
  const database = {
    query(sql: string, values: readonly unknown[] = []) {
      if (sql.includes('pg_catalog.pg_class'))
        return pool.query('SELECT true AS present, $1::boolean AS indexed', [
          indexed,
        ])
      return pool.query(
        `WITH happyview_records AS (
           SELECT *, 'org.hypercerts.funding.receipt' AS collection, 'current' AS cid
           FROM jsonb_to_recordset($6::jsonb) AS f(uri text, did text, record text, invalid text)
         ), invalid_records AS MATERIALIZED (
           SELECT uri, collection, invalid AS cid FROM happyview_records WHERE invalid IS NOT NULL
         ), happyview_record_refs AS (
           SELECT uri AS source_uri, collection, $2::text AS target_uri FROM happyview_records
           WHERE strpos(record, $2) > 0
         ) SELECT * FROM (${sql.replace('hc_validation.invalid_records', 'invalid_records')}) AS result`,
        [...values, JSON.stringify(rows)],
      )
    },
  }
  return (filter: ReceiptFilter) =>
    getFundingSummary(database, {
      filter,
      trustedRecorders: [partner, partner],
    })
}

it.each([false, true])(
  'pairs each confirmation only once (indexed: %s)',
  async (indexed) => {
    const read = fixture(
      [
        [partner, payment],
        [partner, payment],
        [owner, { ...payment, currency: ' usd ', amount: '10.00' }],
        [owner, payment],
        [donor, payment],
        [owner, { ...payment, amount: '2' }],
        [donor, { ...payment, amount: '2' }],
        [donor, { ...payment, amount: '2' }],
        [donor, { ...payment, amount: '3' }],
        [outsider, { ...payment, via: account(partner) }],
        [owner, { ...payment, from: account(partner) }],
        [partner, { ...payment, from: account(partner) }],
        [owner, { ...payment, from: account(owner) }],
      ],
      indexed,
    )
    expect(await read({ to: owner })).toEqual({
      hasReceipts: true,
      gifts: 5,
      totals: [usd('42', 5)],
      anonymousGifts: 0,
      namedDonors: 2,
      platforms: [partner],
      bothSides: true,
      recipientOnlyGifts: 3,
      recipientOnlyTotals: [usd('30', 3)],
      senderRecordedGifts: 0,
      senderRecordedTotals: [],
    })
    expect(await read({ from: donor })).toMatchObject({
      gifts: 2,
      totals: [usd('20', 2)],
      bothSides: false,
      senderRecordedGifts: 4,
      senderRecordedTotals: [usd('17', 4)],
      recipientOnlyGifts: 0,
    })
    expect(await read({ by: outsider })).toMatchObject({
      gifts: 1,
      totals: [usd('10')],
      platforms: [],
      bothSides: false,
    })
  },
)

it('matches only explicitly typed DID parties for to and from, including confirmations', async () => {
  const missing = { from: { did: donor }, to: { did: owner } }
  const wrong = {
    from: { ...text(donor), did: donor },
    to: { ...text(owner), did: owner },
  }
  const read = fixture([
    [partner, { ...payment, ...missing }],
    [partner, { ...payment, ...wrong }],
    [owner, payment],
    [donor, { ...payment, to: missing.to }],
  ])
  expect(await read({ to: owner })).toMatchObject({
    gifts: 0,
    recipientOnlyGifts: 1,
    bothSides: false,
  })
  expect(await read({ from: donor })).toMatchObject({
    gifts: 0,
    senderRecordedGifts: 1,
  })
  expect(await read({ by: partner })).toMatchObject({ gifts: 2 })
})

it('never pairs a project self-transfer with a text destination on either side', async () => {
  const self = { ...payment, for: ref(project), to: account(donor) }
  const alias = { ...self, to: text(donor) }
  for (const [claim, confirmation] of [
    [self, alias],
    [alias, self],
    [self, self],
  ]) {
    const read = fixture([
      [owner, claim],
      [donor, confirmation],
    ])
    expect(await read({ for: project })).toMatchObject({
      gifts: 0,
      bothSides: false,
      recipientOnlyTotals: [usd('10')],
    })
  }
})

it('matches equivalent decimal spellings without losing a single wei', async () => {
  const gift = { ...payment, amount: '1.000000000000000001', currency: 'ETH' }
  const read = fixture([
    [owner, gift],
    [donor, { ...gift, amount: '1' }],
    [owner, { ...gift, amount: '2' }],
    [donor, { ...gift, amount: '+00200.00e-2' }],
  ])
  expect(await read({ to: owner })).toMatchObject({
    totals: [{ currency: 'ETH', amount: '2', gifts: 1 }],
    recipientOnlyTotals: [{ currency: 'ETH', amount: gift.amount, gifts: 1 }],
  })
})

it('uses exact decimals, gross before net, and counts unpriced, anonymous, wallet and unlisted gifts', async () => {
  const to = account(owner)
  const wallet = text(' 0x123 ')
  const read = fixture([
    [
      partner,
      {
        ...payment,
        amount: '9007199254740993.01',
        netAmount: '1',
        netCurrency: 'EUR',
      },
    ],
    [
      partner,
      {
        to,
        amount: '0.09',
        currency: 'usd',
        from: ref(`at://${donor}/app.certified.actor.profile/self`),
      },
    ],
    [partner, { to, netAmount: '0.1', netCurrency: 'usdc', from: wallet }],
    [
      partner,
      {
        to,
        amount: '.2',
        currency: 'USDC',
        from: { ...wallet, value: '0x123' },
      },
    ],
    [partner, { to, amount: '1', currency: 'NewToken' }],
    [partner, { to }],
    [owner, { ...payment, amount: '9007199254740993.02' }],
    [donor, { ...payment, amount: '9007199254740993.03' }],
  ])
  expect(await read({ to: owner })).toMatchObject({
    gifts: 6,
    totals: [
      usd('9007199254740993.1', 2),
      { currency: 'NEWTOKEN', amount: '1', gifts: 1 },
      { currency: 'USDC', amount: '0.3', gifts: 2 },
    ],
    namedDonors: 2,
    anonymousGifts: 2,
    recipientOnlyTotals: [usd('9007199254740993.02')],
    bothSides: false,
  })
})

it('matches only the exact funded record, sender, destination and currency, independent of CID', async () => {
  const gift = {
    from: account(donor),
    for: ref(project, 'old'),
    amount: '1',
    currency: 'USD',
  }
  const self = { ...gift, to: account(donor) }
  const read = fixture([
    [owner, gift],
    [donor, { ...gift, for: ref(project) }],
    [owner, { ...gift, to: text('Wallet') }],
    [donor, { ...gift, to: text('  wallet ') }],
    [owner, self],
    [donor, self],
    [owner, { ...gift, currency: 'USDC' }],
    [donor, { ...gift, currency: 'USDC', to: account(owner) }],
    [owner, { ...payment, for: ref(activity) }],
    [donor, { ...payment, for: ref(project) }],
    [partner, { ...payment, to: ref(project), for: ref(activity) }],
    [
      partner,
      {
        ...payment,
        from: ref(`at://${donor}/app.certified.actor.profile/self`),
        to: ref(project),
      },
    ],
  ])
  expect(await read({ for: project })).toMatchObject({
    totals: [usd('2', 2)],
    recipientOnlyGifts: 2,
    bothSides: true,
    platforms: [],
  })
  expect(await read({ for: activity })).toMatchObject({
    totals: [usd('10')],
    recipientOnlyTotals: [usd('10')],
    bothSides: false,
  })
  expect(await read({ to: owner })).toMatchObject({
    gifts: 0,
    recipientOnlyGifts: 1,
  })
  expect(await read({ from: donor })).toMatchObject({ gifts: 1 })
})

it('filters malformed and currently invalid receipts on both sides, preserving ledger availability', async () => {
  const read = fixture([
    [partner, 'not JSON'],
    [partner, payment, 'current'],
    [owner, payment, 'old'],
    [donor, payment, 'current'],
    [partner, { ...payment, currency: 'BOGUS CODE' }],
    [partner, { ...payment, amount: 10 }],
    [partner, { ...payment, amount: 'NaN' }],
    [partner, { ...payment, amount: 'Infinity' }],
    [partner, { ...payment, amount: '1e100000' }],
    [partner, { ...payment, amount: '-1' }],
    [partner, { ...payment, amount: '0' }],
    [partner, { ...payment, amount: '100', currency: undefined }],
  ])
  expect(await read({ to: owner })).toMatchObject({
    hasReceipts: true,
    gifts: 0,
    recipientOnlyTotals: [usd('10')],
    bothSides: false,
  })
  expect(await read({ by: partner })).toMatchObject({
    hasReceipts: true,
    gifts: 0,
  })
  const senderOnly = fixture([[donor, payment]])
  expect(await senderOnly({ to: owner })).toMatchObject({
    hasReceipts: false,
    gifts: 0,
    totals: [],
    platforms: [],
    recipientOnlyGifts: 0,
  })
  expect(await senderOnly({ from: donor })).toMatchObject({
    hasReceipts: true,
    gifts: 0,
    senderRecordedGifts: 1,
  })
})

it('does not cap the number of matching counterparties', async () => {
  const entries: [string, unknown][] = []
  for (let i = 0; i < 51; i++) {
    const did = `did:web:sender${String(i)}.test`
    const gift = { ...payment, from: account(did) }
    entries.push([owner, gift], [did, gift])
  }
  expect(await fixture(entries)({ to: owner })).toMatchObject({
    gifts: 51,
    namedDonors: 51,
    totals: [usd('510', 51)],
    recipientOnlyGifts: 0,
  })
})

it('counts every URI past the former 20,000-receipt ceiling', async () => {
  const read = fixture(Array.from({ length: 20_001 }, () => [partner, payment]))
  expect(await read({ by: partner })).toMatchObject({
    gifts: 20_001,
    totals: [usd('200010', 20_001)],
    namedDonors: 1,
  })
})
