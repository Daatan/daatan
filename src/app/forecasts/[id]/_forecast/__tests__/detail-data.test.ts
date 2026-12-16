/**
 * daatan#2347 — the page's wait for the first Oracul estimate tells the draft saved with the
 * forecast (`origin: 'creation'`) from a real estimate by the snapshot's origin, so the
 * server-rendered timeline has to carry it.
 */
import { describe, it, expect, vi } from 'vitest'

const m = vi.hoisted(() => ({ getPageUpdates: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/services/comment', () => ({ listComments: async () => ({ comments: [] }) }))
vi.mock('@/lib/services/context', () => ({
  getPageUpdates: m.getPageUpdates,
  getProbabilityHistory: async () => [],
}))
vi.mock('@/lib/services/ai-panel-read', () => ({ getPanelSeries: async () => [] }))
vi.mock('@/lib/services/forecast-sources', () => ({ getForecastVoters: async () => [] }))
vi.mock('@/lib/services/evidence-pool', () => ({ countUsableEvidence: async () => 0 }))
vi.mock('@/lib/services/daatan-author', () => ({ getRealCreator: async () => null }))
vi.mock('@/lib/services/forecast-view', () => ({ loadForecastView: vi.fn() }))

import { loadForecastDetailProps } from '../detail-data'

const row = (id: string, origin: string | null, createdAt: string) => ({
  id,
  predictionId: 'p1',
  summary: '',
  sources: [],
  createdAt: new Date(createdAt),
  externalProbability: 75,
  externalReasoning: null,
  oracleSnapshot: null,
  insufficientData: false,
  kind: 'evidence',
  origin,
})

const load = (detailsText: string | null = 'Current text') =>
  loadForecastDetailProps({ id: 'p1', updatedAt: new Date('2026-12-01T15:36:18.684Z'), detailsText }, null)

describe('loadForecastDetailProps — timeline snapshots', () => {
  it.each(['creation', 'backfill', null])('keeps the newest snapshot origin (%s), which the first-estimate wait reads', async (origin) => {
    m.getPageUpdates.mockResolvedValue({ latest: row('newest', origin, '2026-12-01T15:34:40.414Z'), earlier: [] })
    expect((await load()).initialContextSnapshots.map((s) => [s.id, s.origin])).toEqual([['newest', origin]])
  })

  it('adds the earlier texts as lines, without the one shown as the current context (daatan#2453)', async () => {
    const line = (id: string, summary: string) => ({ id, summary, sources: [{ url: 'https://ex.com' }], createdAt: new Date('2026-11-01T00:00:00Z'), origin: 'analyze' })
    m.getPageUpdates.mockResolvedValue({
      latest: row('newest', 'news-indexer', '2026-12-01T15:34:40.414Z'),
      earlier: [line('s3', 'Current text'), line('s2', 'Earlier text'), line('s1', 'Earliest text')],
    })
    const [newest, ...lines] = (await load()).initialContextSnapshots
    expect(newest.id).toBe('newest')
    expect(lines).toEqual([
      { id: 's2', summary: 'Earlier text', sources: [{ url: 'https://ex.com' }], createdAt: '2026-11-01T00:00:00.000Z', origin: 'analyze' },
      { id: 's1', summary: 'Earliest text', sources: [{ url: 'https://ex.com' }], createdAt: '2026-11-01T00:00:00.000Z', origin: 'analyze' },
    ])
    expect((await load(null)).initialContextSnapshots.map((s) => s.id)).toEqual(['newest', 's3', 's2', 's1'])
  })

  it('is empty for a forecast without snapshots', async () => {
    m.getPageUpdates.mockResolvedValue({ latest: null, earlier: [] })
    expect((await load()).initialContextSnapshots).toEqual([])
  })
})
