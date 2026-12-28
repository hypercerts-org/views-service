import { expect, it } from 'vitest'
import {
  $input,
  $output,
} from '../src/lexicons/org/hypercerts/view/getAccountStats.js'

it('bounds public stats requests and responses at one person plus 1000 organizations', () => {
  const did = 'did:web:actor.test'
  for (const actors of [
    [],
    ['not-a-did'],
    [did.repeat(20)],
    Array.from({ length: 1002 }, () => did),
  ]) {
    expect($input.schema.safeParse({ actors }).success).toBe(false)
  }
  expect($input.schema.safeParse({ actors: [did] }).success).toBe(true)
  expect($output.schema.safeParse({ accounts: [] }).success).toBe(false)
  expect(
    $output.schema.safeParse({ accounts: [{ did, projects: 0 }] }).success,
  ).toBe(false)
})
