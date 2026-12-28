import { expect, it, vi } from 'vitest'
import {
  $input,
  $output,
} from '../src/lexicons/org/hypercerts/view/getFundingSummary.js'
import { getFundingSummary } from '../src/queries/funding-summary.js'

const actor = 'did:web:actor.test'
const platform = 'did:web:recorder.test'
const input = { filter: { to: actor }, trustedRecorders: [platform] }

it('requires a typed funding filter and a bounded explicit trust policy', () => {
  expect($input.schema.parse(input)).toEqual(input)
  for (const invalid of [
    { filter: input.filter },
    { ...input, filter: { to: 'not a DID' } },
    { ...input, filter: { for: 'not a URI' } },
    { ...input, trustedRecorders: ['not a DID'] },
    { ...input, trustedRecorders: Array.from({ length: 65 }, () => platform) },
  ]) {
    expect(() => $input.schema.parse(invalid)).toThrow()
  }
})

it('rejects ambiguous filters and non-record targets before querying', async () => {
  const database = { query: vi.fn() }
  for (const filter of [
    {},
    { from: actor, to: actor },
    { for: `at://${actor}/org.hypercerts.collection` },
    { for: 'at://name.test/org.hypercerts.collection/key' },
  ]) {
    await expect(
      getFundingSummary(database, $input.schema.parse({ ...input, filter })),
    ).rejects.toMatchObject({ code: 'InvalidRequest' })
  }
  expect(database.query).not.toHaveBeenCalled()
})

it('requires exact amount strings and complete nonnegative gift counts', () => {
  const total = { currency: 'USD', amount: '9007199254740993.01', gifts: 1 }
  const output = {
    hasReceipts: true,
    totals: [total],
    gifts: 1,
    anonymousGifts: 1,
    namedDonors: 0,
    recipientOnlyTotals: [],
    recipientOnlyGifts: 0,
    senderRecordedTotals: [],
    senderRecordedGifts: 0,
    platforms: [platform],
    bothSides: false,
  }
  expect($output.schema.parse(output)).toEqual(output)
  for (const invalid of [
    { totals: [{ ...total, amount: 1 }] },
    { totals: [{ ...total, gifts: 0 }] },
    { namedDonors: -1 },
    { bothSides: undefined },
  ]) {
    expect(() => $output.schema.parse({ ...output, ...invalid })).toThrow()
  }
})
