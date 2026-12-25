import { describe, it, expect } from 'vitest'
import {
  glideBand,
  glideValue,
  PIN_LOW,
  PIN_HIGH,
  DEADLINE_AGREEMENT_TOLERANCE_MS,
} from '@/lib/services/temporal-clock'
import { glideFromEvidenceAge, quotePoolWrite, type GlideDirection } from '@/lib/services/evidence-glide'

const day = (n: number) => n * 86_400_000
const at = (isoBase: Date, offsetMs: number) => new Date(isoBase.getTime() + offsetMs)

/**
 * These cases were written for the anchor-based clock: a number `pLast` published at `tLast`.
 * The same case for the evidence-age glide (daatan#2525) is a pool of `pLast` whose evidence
 * is `now - tLast` old: `c = left / (left + age)` is then `(tEff - now) / (tEff - tLast)`,
 * the old fraction, so every expectation below holds unchanged.
 */
function computeRequote(i: {
  pLast: number
  tLast: Date
  now: Date
  claimDeadline: Date
  resolveByDatetime: Date
  tauLeadDays: number
  direction: GlideDirection
}) {
  return glideFromEvidenceAge({
    pool: i.pLast,
    evidenceAgeDays: (i.now.getTime() - i.tLast.getTime()) / day(1),
    now: i.now,
    claimDeadline: i.claimDeadline,
    claimStart: null,
    resolveByDatetime: i.resolveByDatetime,
    tauLeadDays: i.tauLeadDays,
    direction: i.direction,
  })
}

const T_LAST = new Date('2026-01-01T00:00:00.000Z')
const DEADLINE = new Date('2026-01-31T00:00:00.000Z') // 30 days after t_last

describe('glideFromEvidenceAge — domain guards (Gemini-review finding: unclamped exponent goes negative)', () => {
  it('never goes negative past T_eff: holds the boundary value instead', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(DEADLINE, day(1)), // one day PAST the deadline
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result).not.toBeNull()
    expect(result!.p).toBeGreaterThanOrEqual(0)
    expect(result!.p).toBe(PIN_LOW) // arrival pins low, not -400
  })

  it('returns null (skip) when T_eff <= t_last (tau_lead already consumed the anchor)', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: T_LAST,
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 40, // T_eff = deadline - 40d, before t_last
      direction: 'ARRIVAL',
    })
    expect(result).toBeNull()
  })
})

describe('glideFromEvidenceAge — monotonicity', () => {
  it('arrival glides monotonically DOWN toward the deadline', () => {
    const points = [0.1, 0.3, 0.5, 0.7, 0.9].map((frac) =>
      computeRequote({
        pLast: 65,
        tLast: T_LAST,
        now: at(T_LAST, frac * day(30)),
        claimDeadline: DEADLINE,
        resolveByDatetime: DEADLINE,
        tauLeadDays: 0,
        direction: 'ARRIVAL',
      })!.p,
    )
    for (let i = 1; i < points.length; i++) {
      expect(points[i]).toBeLessThanOrEqual(points[i - 1])
    }
  })

  it('survival glides monotonically UP toward the deadline', () => {
    const points = [0.1, 0.3, 0.5, 0.7, 0.9].map((frac) =>
      computeRequote({
        pLast: 65,
        tLast: T_LAST,
        now: at(T_LAST, frac * day(30)),
        claimDeadline: DEADLINE,
        resolveByDatetime: DEADLINE,
        tauLeadDays: 0,
        direction: 'SURVIVAL',
      })!.p,
    )
    for (let i = 1; i < points.length; i++) {
      expect(points[i]).toBeGreaterThanOrEqual(points[i - 1])
    }
  })

  it('reproduces the pilot reference curve (P_last=0.65 arrival, quartiles ~0.545/0.408/0.231)', () => {
    const quartiles = [0.25, 0.5, 0.75].map((frac) =>
      computeRequote({
        pLast: 65,
        tLast: T_LAST,
        now: at(T_LAST, frac * day(30)),
        claimDeadline: DEADLINE,
        resolveByDatetime: DEADLINE,
        tauLeadDays: 0,
        direction: 'ARRIVAL',
      })!.p,
    )
    // implied lambda from P_last=0.65 over 30 days: fixed-lambda reference ~ 54.5/40.8/23.1
    expect(quartiles[0]).toBeGreaterThanOrEqual(52)
    expect(quartiles[0]).toBeLessThanOrEqual(57)
    expect(quartiles[1]).toBeGreaterThanOrEqual(38)
    expect(quartiles[1]).toBeLessThanOrEqual(43)
    expect(quartiles[2]).toBeGreaterThanOrEqual(21)
    expect(quartiles[2]).toBeLessThanOrEqual(26)
  })
})

describe('glideFromEvidenceAge — pin vs provisional pin', () => {
  it('cause=pin when at/past T_eff and claimDeadline agrees with resolveByDatetime', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: DEADLINE,
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result!.cause).toBe('pin')
    expect(result!.deadlinePassed).toBe(true)
  })

  it('cause=pin-provisional when T_eff (tau_lead-adjusted) passed but the literal deadline has not', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(DEADLINE, -day(5)), // 5 days before the literal deadline
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 10, // T_eff = deadline - 10d, already passed at `now`
      direction: 'ARRIVAL',
    })
    expect(result!.cause).toBe('pin-provisional')
    expect(result!.deadlinePassed).toBe(false)
  })

  it('cause=glide well before T_eff', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(T_LAST, day(1)),
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result!.cause).toBe('glide')
  })
})

describe('glideFromEvidenceAge — deadline divergence', () => {
  const resolveBy = at(DEADLINE, day(10)) // 10 days after claimDeadline — beyond tolerance

  it('is divergent when claimDeadline and resolveByDatetime disagree beyond tolerance', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(T_LAST, day(5)),
      claimDeadline: DEADLINE,
      resolveByDatetime: resolveBy,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result!.divergent).toBe(true)
    expect(result!.horizon.getTime()).toBe(resolveBy.getTime()) // glides toward the LATER date
  })

  it('never hard-pins while divergent AND still-unresolved (only claimDeadline has passed)', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(DEADLINE, day(1)), // past claimDeadline, but resolveBy (10d later) has not passed
      claimDeadline: DEADLINE,
      resolveByDatetime: resolveBy,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result!.divergent).toBe(true)
    expect(result!.cause).toBe('glide') // not 'pin' — the disagreement is still unresolved
  })

  it('converges to a hard pin once BOTH dates have passed, resolving the disagreement by default', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(resolveBy, day(1)), // past both claimDeadline and resolveBy
      claimDeadline: DEADLINE,
      resolveByDatetime: resolveBy,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    // Once both are moot, the divergence flag itself clears (see the test
    // below) — this is the deliberate escape hatch so an unreviewed
    // divergence alert doesn't strand a forecast in 'glide' forever.
    expect(result!.divergent).toBe(false)
    expect(result!.cause).toBe('pin')
  })

  it('is NOT divergent once both dates are in the past, even beyond tolerance', () => {
    const result = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(resolveBy, day(30)), // long past both
      claimDeadline: DEADLINE,
      resolveByDatetime: resolveBy,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(result!.divergent).toBe(false)
  })

  it('tolerance edge: 71 hours apart agrees, 73 hours apart diverges', () => {
    const near = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(T_LAST, day(5)),
      claimDeadline: DEADLINE,
      resolveByDatetime: at(DEADLINE, 71 * 3600_000),
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    const far = computeRequote({
      pLast: 80,
      tLast: T_LAST,
      now: at(T_LAST, day(5)),
      claimDeadline: DEADLINE,
      resolveByDatetime: at(DEADLINE, 73 * 3600_000),
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })
    expect(near!.divergent).toBe(false)
    expect(far!.divergent).toBe(true)
    expect(DEADLINE_AGREEMENT_TOLERANCE_MS).toBe(72 * 3600_000)
  })
})

describe('glideFromEvidenceAge — output bounds and rounding', () => {
  it('clamps output to [PIN_LOW, PIN_HIGH] even mid-glide', () => {
    const result = computeRequote({
      pLast: 99,
      tLast: T_LAST,
      now: at(T_LAST, day(1)),
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'SURVIVAL',
    })
    expect(result!.p).toBeLessThanOrEqual(PIN_HIGH)
    expect(result!.p).toBeGreaterThanOrEqual(PIN_LOW)
  })

  it('handles pLast=0 without a discontinuity approaching the boundary (survival)', () => {
    // c=0.01 (1% of the window left) — without the P_EPSILON guard, 0^c stays
    // exactly 0 for any c>0 and only jumps to 1 at c=0 exactly (0^0=1 in JS).
    // With the epsilon clamp the approach is smooth: already near 97 here,
    // not stuck at the pre-fix bug's 0.
    const nearBoundary = computeRequote({
      pLast: 0,
      tLast: T_LAST,
      now: at(DEADLINE, -0.3 * day(1)),
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'SURVIVAL',
    })!.p
    const atBoundary = computeRequote({
      pLast: 0,
      tLast: T_LAST,
      now: DEADLINE,
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'SURVIVAL',
    })!.p
    expect(atBoundary).toBe(PIN_HIGH)
    expect(nearBoundary).toBeGreaterThan(85)
  })

  it('handles pLast=100 without a discontinuity approaching the boundary (arrival)', () => {
    const nearBoundary = computeRequote({
      pLast: 100,
      tLast: T_LAST,
      now: at(DEADLINE, -0.3 * day(1)),
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })!.p
    const atBoundary = computeRequote({
      pLast: 100,
      tLast: T_LAST,
      now: DEADLINE,
      claimDeadline: DEADLINE,
      resolveByDatetime: DEADLINE,
      tauLeadDays: 0,
      direction: 'ARRIVAL',
    })!.p
    expect(atBoundary).toBe(PIN_LOW)
    expect(nearBoundary).toBeLessThan(15)
  })
})

describe('glideFromEvidenceAge — c = timeLeft / (timeLeft + evidenceAge)', () => {
  const NOW = new Date('2026-01-01T00:00:00.000Z')
  const quote = (pool: number, ageDays: number, leftDays: number, direction: GlideDirection) => {
    const deadline = at(NOW, day(leftDays))
    return glideFromEvidenceAge({
      pool, evidenceAgeDays: ageDays, now: NOW,
      claimDeadline: deadline, claimStart: null, resolveByDatetime: deadline, tauLeadDays: 0, direction,
    })!
  }

  // [pool, evidence age (days), time left (days), direction, c, published]
  it.each([
    [50, 10, 30, 'ARRIVAL', 0.75, 41],
    [50, 10, 30, 'SURVIVAL', 0.75, 59],
    [24, 6.63, 320, 'ARRIVAL', 320 / 326.63, 24],
    [80, 30, 30, 'ARRIVAL', 0.5, 55],
    [20, 40, 10, 'SURVIVAL', 0.2, 72],
    [65, 0, 30, 'ARRIVAL', 1, 65],
  ] as const)('pool %d, age %d d, %d d left, %s', (pool, age, left, direction, c, published) => {
    const r = quote(pool, age, left, direction)
    expect(r.c).toBeCloseTo(c, 10)
    expect(r.p).toBe(published)
    expect(r.cause).toBe('glide')
  })

  it('depends only on pool, age and time left: the same state gives the same number whoever asks', () => {
    expect(quote(50, 10, 30, 'ARRIVAL')).toEqual(quote(50, 10, 30, 'ARRIVAL'))
  })

  it('older evidence publishes further from the pool', () => {
    const ps = [0, 5, 20, 60, 200].map((age) => quote(60, age, 30, 'ARRIVAL').p)
    for (let i = 1; i < ps.length; i++) expect(ps[i]).toBeLessThanOrEqual(ps[i - 1])
    expect(ps[0]).toBe(60)
  })

  it('treats a negative age (a future-dated row) as fresh', () => {
    expect(quote(60, -3, 30, 'ARRIVAL').p).toBe(60)
  })

  it('returns null past the horizon when the evidence is newer than it', () => {
    const deadline = at(NOW, -day(10))
    const input = { pool: 50, now: NOW, claimDeadline: deadline, claimStart: null, resolveByDatetime: deadline, tauLeadDays: 0, direction: 'ARRIVAL' as const }
    expect(glideFromEvidenceAge({ ...input, evidenceAgeDays: 4 })).toBeNull()
    // Evidence older than the horizon: it described a window that has closed, so the pin.
    expect(glideFromEvidenceAge({ ...input, evidenceAgeDays: 25 })).toMatchObject({ p: PIN_LOW, c: 0, cause: 'pin' })
  })
})

describe('glideFromEvidenceAge — a claim about a later period (daatan#2695)', () => {
  // "Anthropic will not release a new AI model in January 2027", pool 61, evidence 8.3 days old.
  const START = new Date('2027-01-01T00:00:00.000Z')
  const deadline = new Date('2027-01-31T23:59:59.999Z')
  const quote = (now: string, claimStart: Date | null, evidenceAgeDays = 8.3) =>
    glideFromEvidenceAge({
      pool: 61, evidenceAgeDays, now: new Date(now),
      claimDeadline: deadline, claimStart, resolveByDatetime: deadline, tauLeadDays: 0, direction: 'SURVIVAL',
    })!

  it('publishes the pool as is until the window opens', () => {
    expect(quote('2026-12-24T14:07:00.000Z', null).p).toBe(67)
    expect(quote('2026-12-24T14:07:00.000Z', START)).toMatchObject({ p: 61, c: 1, claimStart: START })
    expect(quote('2027-01-01T00:00:00.000Z', START).c).toBe(1)
  })

  it('counts only the days inside the window once it is open', () => {
    // Three days in, five of the eight days of evidence age fall before the start.
    const r = quote('2027-01-04T00:00:00.000Z', START)
    expect(r.c).toBeCloseTo(28 / 31, 6)
    expect(r.c).toBeGreaterThan(quote('2027-01-04T00:00:00.000Z', null).c)
  })

  it('is the ordinary correction once the evidence is younger than the window', () => {
    expect(quote('2027-01-20T00:00:00.000Z', START)).toEqual({ ...quote('2027-01-20T00:00:00.000Z', null), claimStart: START })
  })
})

describe('quotePoolWrite — what an evidence write publishes', () => {
  const NOW = new Date('2026-01-01T00:00:00.000Z')
  const target = (leftDays: number, confidence: number | null = 23) => ({
    claimDirection: 'ARRIVAL' as const,
    claimDeadline: at(NOW, day(leftDays)),
    claimStart: null,
    resolveByDatetime: at(NOW, day(leftDays)),
    tauLeadDays: 0,
    confidence,
  })

  it('the glided pool, the same number glideFromEvidenceAge gives the requote', () => {
    expect(quotePoolWrite(target(30), 50, 10, NOW)).toMatchObject({ published: 41, held: false, glide: { c: 0.75 } })
  })

  it('the raw pool while the window the claim is about has not opened', () => {
    expect(quotePoolWrite({ ...target(30), claimStart: at(NOW, day(5)) }, 50, 10, NOW)).toMatchObject({ published: 50, glide: { c: 1 } })
  })

  it('the raw pool once the horizon has passed and the evidence is newer than it', () => {
    expect(quotePoolWrite(target(-10), 50, 4, NOW)).toEqual({ glide: null, held: false, published: 50 })
  })

  it('the pin once the horizon has passed and the evidence is older than it', () => {
    expect(quotePoolWrite(target(-10), 50, 25, NOW)).toMatchObject({ published: PIN_LOW, held: false })
  })

  it('the standing number when the pool has no dated row; the raw pool when nothing stands', () => {
    expect(quotePoolWrite(target(30), 50, null, NOW)).toEqual({ glide: null, held: true, published: 23 })
    expect(quotePoolWrite(target(30, null), 50, null, NOW)).toEqual({ glide: null, held: false, published: 50 })
  })
})

describe('glideValue', () => {
  it('collapses to the boundary at c=0', () => {
    expect(glideValue(70, 0, 'ARRIVAL')).toBe(0)
    expect(glideValue(70, 0, 'SURVIVAL')).toBe(100)
  })

  it('is identity-ish at c=1 (returns close to the input)', () => {
    expect(glideValue(70, 1, 'ARRIVAL')).toBeGreaterThanOrEqual(69)
    expect(glideValue(70, 1, 'ARRIVAL')).toBeLessThanOrEqual(71)
  })

  it('preserves order between a low and high CI bound (never crosses)', () => {
    const low = glideValue(40, 0.5, 'ARRIVAL')
    const high = glideValue(80, 0.5, 'ARRIVAL')
    expect(low).toBeLessThanOrEqual(high)
  })
})

describe('glideBand (daatan#1489)', () => {
  const ARRIVAL = 'ARRIVAL' as const
  const SURVIVAL = 'SURVIVAL' as const

  it('keeps the point inside its own band on the worst prod case', () => {
    // cloud-mythos: anchor p=53 with band [12, 93] was published as 18% against a
    // stored band of [0, 0] — the point sat outside an interval asserting it impossible.
    const c = 0.2626
    const p = glideValue(53, c, ARRIVAL)
    const { aiCiLow, aiCiHigh } = glideBand({ ciLow: 12, ciHigh: 93 }, c, ARRIVAL, p)

    expect(p).toBe(18)
    expect(aiCiLow!).toBeLessThanOrEqual(p)
    expect(aiCiHigh!).toBeGreaterThanOrEqual(p)
    expect(aiCiHigh!).toBeGreaterThan(0) // the [0, 0] collapse must not come back
  })

  it('does not compound — the bug was re-gliding an already-glided band', () => {
    const anchor = { ciLow: 12, ciHigh: 93 }
    // The old path: each tick glided the PREVIOUS tick's band with an absolute `c`.
    let compounded = anchor.ciHigh
    for (const c of [0.8, 0.6, 0.4, 0.26]) compounded = glideValue(compounded, c, ARRIVAL)

    const p = glideValue(53, 0.26, ARRIVAL)
    const anchored = glideBand(anchor, 0.26, ARRIVAL, p)

    expect(compounded).toBeLessThan(p) // the whole band had fallen below the point
    expect(anchored.aiCiHigh!).toBeGreaterThan(compounded)
    expect(anchored.aiCiHigh!).toBeGreaterThanOrEqual(p)
  })

  it('holds low <= p <= high across the entire decay, both directions', () => {
    for (const direction of [ARRIVAL, SURVIVAL]) {
      for (let i = 0; i <= 20; i++) {
        const c = i / 20
        const raw = glideValue(60, c, direction)
        const p = Math.min(Math.max(raw, PIN_LOW), PIN_HIGH)
        const { aiCiLow, aiCiHigh } = glideBand({ ciLow: 45, ciHigh: 82 }, c, direction, p)
        expect(aiCiLow!).toBeLessThanOrEqual(p)
        expect(aiCiHigh!).toBeGreaterThanOrEqual(p)
      }
    }
  })

  it('clamps around the point where [PIN_LOW, PIN_HIGH] and [0, 100] disagree', () => {
    // At full decay an ARRIVAL point floors at PIN_LOW while both bounds reach 0.
    expect(glideBand({ ciLow: 12, ciHigh: 93 }, 0, ARRIVAL, PIN_LOW)).toEqual({
      aiCiLow: 0,
      aiCiHigh: PIN_LOW,
    })
  })

  it('passes nulls through for a legacy anchor with no stored band', () => {
    expect(glideBand({ ciLow: null, ciHigh: null }, 0.5, ARRIVAL, 40)).toEqual({
      aiCiLow: null,
      aiCiHigh: null,
    })
  })
})
