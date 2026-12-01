/**
 * daatan#2347 — the page's wait for the first Oracul estimate tells the draft saved with the
 * forecast (`origin: 'creation'`) from a real estimate by the snapshot's origin, so the
 * server-rendered timeline has to carry it.
 */
import { describe, it, expect, vi } from 'vitest'

const m = vi.hoisted(() => ({ getContextTimeline: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/services/comment', () => ({ listComments: async () => ({ comments: [] }) }))
vi.mock('@/lib/services/context', () => ({
  getContextTimeline: m.getContextTimeline,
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

describe('loadForecastDetailProps — timeline snapshots', () => {
  it('keeps each snapshot origin, which the first-estimate wait reads', async () => {
    m.getContextTimeline.mockResolvedValue({
      id: 'p1',
      detailsText: '',
      contextUpdatedAt: null,
      contextSnapshots: [
        row('oracul', 'backfill', '2026-12-01T15:34:40.414Z'),
        row('draft', 'creation', '2026-12-01T15:34:13.474Z'),
        row('legacy', null, '2026-06-01T00:00:00.000Z'),
      ],
    })
    const props = await loadForecastDetailProps({ id: 'p1', updatedAt: new Date('2026-12-01T15:36:18.684Z') }, null)
    expect(props.initialContextSnapshots.map((s) => [s.id, s.origin])).toEqual([
      ['oracul', 'backfill'],
      ['draft', 'creation'],
      ['legacy', null],
    ])
  })
})
