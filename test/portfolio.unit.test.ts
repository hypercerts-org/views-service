import { expect, it } from 'vitest'
import {
  $input,
  $output,
} from '../src/lexicons/org/hypercerts/view/getPortfolio.js'

it('allows a full workspace and an explicit empty recorder policy, but bounds actors, platforms and pages', () => {
  const input = {
    actors: Array.from(
      { length: 1001 },
      (_, i) => `did:web:account${String(i)}.test`,
    ),
    trustedRecorders: [],
    limit: 100,
  }
  expect($input.schema.parse(input)).toEqual(input)
  for (const change of [
    { actors: [] },
    { actors: ['example.com'] },
    { actors: [...input.actors, 'did:web:extra.test'] },
    { trustedRecorders: undefined },
    { trustedRecorders: ['not-a-did'] },
    { trustedRecorders: input.actors.slice(0, 65) },
    { limit: 0 },
    { limit: 101 },
    { cursor: '' },
  ])
    expect($input.schema.safeParse({ ...input, ...change }).success).toBe(false)
  expect(
    $output.schema.safeParse({
      projects: [{ uri: 'at://did:web:me.test/org.hypercerts.collection/key' }],
    }).success,
  ).toBe(false)
})
