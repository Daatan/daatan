import { describe, it, expect } from 'vitest'
import { resolvePredictionSchema } from '../prediction'

describe('resolvePredictionSchema resolutionNote', () => {
  const ok = (length: number) =>
    resolvePredictionSchema.safeParse({ outcome: 'wrong', resolutionNote: 'x'.repeat(length) }).success

  it('accepts a long AI Assist note and still has a cap (daatan#2780)', () => {
    expect(ok(10_000)).toBe(true)
    expect(ok(10_001)).toBe(false)
  })
})
