/**
 * daatan#2347 — the page's wait for the first Oracul estimate tells the draft saved with the
 * forecast (`origin: 'creation'`) from a real estimate by the snapshot's origin, so the
 * server-rendered timeline has to carry it.
 */
import { describe, it, expect, vi } from 'vitest'

const m = vi.hoisted(() => ({ getLatestUpdate: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/services/comment', () => ({ listComments: async () => ({ comments: [] }) }))
vi.mock('@/lib/services/context', () => ({
  getLatestUpdate: m.getLatestUpdate,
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

const load = () => loadForecastDetailProps({ id: 'p1', updatedAt: new Date('2026-12-01T15:36:18.684Z') }, null)

describe('loadForecastDetailProps — timeline snapshots', () => {
  it.each(['creation', 'backfill', null])('keeps the newest snapshot origin (%s), which the first-estimate wait reads', async (origin) => {
    m.getLatestUpdate.mockResolvedValue({ latest: row('newest', origin, '2026-12-01T15:34:40.414Z'), previousCount: 0 })
    expect((await load()).initialContextSnapshots.map((s) => [s.id, s.origin])).toEqual([['newest', origin]])
  })

  it('passes the newest snapshot and only the number of the older ones (daatan#2453)', async () => {
    m.getLatestUpdate.mockResolvedValue({ latest: row('newest', 'news-indexer', '2026-12-01T15:34:40.414Z'), previousCount: 2642 })
    const props = await load()
    expect(props.initialContextSnapshots).toHaveLength(1)
    expect(props.previousUpdatesCount).toBe(2642)
  })

  it('is empty for a forecast without snapshots', async () => {
    m.getLatestUpdate.mockResolvedValue({ latest: null, previousCount: 0 })
    expect(await load()).toMatchObject({ initialContextSnapshots: [], previousUpdatesCount: 0 })
  })
})
