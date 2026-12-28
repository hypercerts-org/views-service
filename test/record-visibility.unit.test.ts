import { describe, expect, it, vi } from 'vitest'
import { queryRecords } from '../src/views/record-visibility.js'

const sql = 'SELECT uri FROM happyview_records WHERE uri = $1'
const values = ['at://did:web:example.org/org.hypercerts.collection/one']

describe('record validator discovery', () => {
  it('leaves non-participating reads alone and shares one absent-table check per database', async () => {
    const query = vi.fn((text: string, _values?: readonly unknown[]) =>
      Promise.resolve({
        rows: text.includes('pg_catalog') ? [{ present: false }] : [],
      }),
    )
    const db = { query }
    await queryRecords(db, sql, values)
    expect(query.mock.calls).toEqual([[sql, values]])
    await Promise.all([
      queryRecords(db, sql, values, 'exclude-invalid'),
      queryRecords(db, sql, values, 'exclude-invalid'),
    ])
    expect(query).toHaveBeenCalledTimes(4)
    expect(query.mock.calls.slice(2)).toEqual([
      [sql, values],
      [sql, values],
    ])
  })

  it('retries failed discovery but never retries denied reads without filtering', async () => {
    const denied = new Error('permission denied')
    const query = vi
      .fn<(sql: string) => Promise<{ rows: { present: boolean }[] }>>()
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ present: true }] })
      .mockRejectedValue(denied)
    const db = { query }
    const read = () => queryRecords(db, sql, values, 'exclude-invalid')
    await expect(read()).rejects.toBe(denied)
    await expect(read()).rejects.toThrow('validator availability')
    await expect(read()).rejects.toBe(denied)
    await expect(read()).rejects.toBe(denied)
    expect(query).toHaveBeenCalledTimes(5)
    for (const [statement] of query.mock.calls.slice(3)) {
      expect(statement).toContain('hc_validation.invalid_records')
    }
  })
})
