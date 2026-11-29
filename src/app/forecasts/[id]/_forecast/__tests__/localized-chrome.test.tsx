import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { ForecastInfoPanel } from '../ForecastInfoPanel'
import { ResolutionInfo } from '../ResolutionInfo'
import ContextTimeline from '@/components/forecasts/ContextTimeline'
import { formatDisplayDate } from '@/lib/utils/date'
import type { Prediction } from '../types'
import enMessages from '../../../../../../messages/en.json'
import heMessages from '../../../../../../messages/he.json'
import ruMessages from '../../../../../../messages/ru.json'

// daatan#2371: a /he or /ru forecast page rendered its labels, status, dates and the
// estimate's provenance line in English even with the page's messages loaded.

const prediction = {
  id: 'pred-1',
  isPublic: true,
  claimText: 'Test claim',
  outcomeType: 'BINARY',
  status: 'RESOLVED_WRONG',
  createdAt: '2026-10-11T13:42:00.000Z',
  resolveByDatetime: '2026-10-25T23:59:59.000Z',
  resolvedAt: '2026-10-28T09:00:00.000Z',
  resolutionOutcome: 'wrong',
  tags: [],
  author: { id: 'u1', name: 'User', username: 'user', image: null, rs: 100, role: 'USER' },
} as unknown as Prediction

const inLocale = (locale: string, messages: Record<string, unknown>, ui: React.ReactElement) =>
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      {ui}
    </NextIntlClientProvider>,
  )

describe('forecast page chrome follows the page locale', () => {
  it('info panel: tags heading, empty-tags text and dates in Hebrew', () => {
    inLocale('he', heMessages, <ForecastInfoPanel prediction={prediction} />)
    expect(screen.getByText(heMessages.forecast.tagsLabel)).toBeInTheDocument()
    expect(screen.getByText(heMessages.forecast.tagsNone)).toBeInTheDocument()
    expect(screen.queryByText('Tags')).toBeNull()
    expect(screen.queryByText(/Oct 11, 2026/)).toBeNull()
    expect(screen.getByText(/11 באוק/)).toBeInTheDocument()
  })

  it('info panel: English keeps the month-first en-US dates', () => {
    inLocale('en', enMessages, <ForecastInfoPanel prediction={prediction} />)
    expect(screen.getByText('Tags')).toBeInTheDocument()
    expect(screen.getByText(/Oct 11, 2026/)).toBeInTheDocument()
  })

  it('resolution box: outcome word and date in Hebrew', () => {
    inLocale(
      'he',
      heMessages,
      <ResolutionInfo prediction={prediction} formatDate={(d) => formatDisplayDate(d, 'he')} />,
    )
    expect(screen.getByText(heMessages.forecast.wrong)).toBeInTheDocument()
    const line = screen.getByText(heMessages.forecast.wrong).parentElement!
    expect(line.textContent).not.toMatch(/\bwrong\b|\bon\b|Oct/)
    expect(line.textContent).toContain('ב-28 באוק')
  })

  it('resolution box: an unknown stored outcome renders as stored', () => {
    inLocale(
      'en',
      enMessages,
      <ResolutionInfo
        prediction={{ ...prediction, resolutionOutcome: 'something-new' } as Prediction}
        formatDate={(d) => formatDisplayDate(d)}
      />,
    )
    expect(screen.getByText('something-new')).toBeInTheDocument()
  })
})

describe('ContextTimeline estimate block follows the page locale', () => {
  const mockFetch = vi.fn()
  beforeEach(() => {
    vi.resetAllMocks()
    global.fetch = mockFetch
  })

  const snapshotResponse = (externalReasoning: string) => ({
    ok: true,
    json: () =>
      Promise.resolve({
        currentContext: 'Context',
        contextUpdatedAt: '2026-10-20T10:00:00Z',
        snapshots: [
          {
            id: 's1',
            summary: 'Context',
            sources: [],
            createdAt: '2026-10-20T10:00:00Z',
            externalProbability: 30,
            externalReasoning,
            oracleSnapshot: { mean: 0.3, std: 0.1, ciLow: 25, ciHigh: 34, articlesUsed: 71, sources: [] },
          },
        ],
      }),
  })

  it('translates the labels, the stored provenance marker and the article count (ru)', async () => {
    mockFetch.mockResolvedValue(snapshotResponse('TruthMachine Oracle (news-indexer match)'))
    inLocale('ru', ruMessages, <ContextTimeline predictionId="p1" canAnalyze={false} commitmentsOpen={false} />)
    await waitFor(() => expect(screen.getByText(ruMessages.context.evidenceEstimate)).toBeInTheDocument())
    expect(screen.queryByText('Evidence estimate')).toBeNull()
    expect(screen.getByText(ruMessages.context.oracleBadge)).toBeInTheDocument()
    expect(screen.queryByText(/TruthMachine/)).toBeNull()
    expect(
      screen.getByText(`${ruMessages.context.reasoning.newsIndexerMatch} · 71 статья`),
    ).toBeInTheDocument()
  })

  it('leaves free-text reasoning as stored', async () => {
    mockFetch.mockResolvedValue(snapshotResponse('Polls moved after the debate'))
    inLocale('he', heMessages, <ContextTimeline predictionId="p1" canAnalyze={false} commitmentsOpen={false} />)
    await waitFor(() => expect(screen.getByText(/Polls moved after the debate/)).toBeInTheDocument())
    expect(screen.getByText(/71 כתבות/)).toBeInTheDocument()
  })
})
