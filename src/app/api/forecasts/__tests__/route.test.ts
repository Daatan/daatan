import { vi } from 'vitest'

const { mockAuth, mockCheckContent, mockTranslate, mockNormalize } = vi.hoisted(() => ({
    mockAuth: vi.fn(),
    mockCheckContent: vi.fn().mockResolvedValue({ isOffensive: false, reason: '' }),
    mockTranslate: vi.fn().mockResolvedValue(undefined),
    // Mirror the real fast-path: pure-English input is returned unchanged.
    mockNormalize: vi.fn(async (f: { claimText: string; detailsText?: string | null; resolutionRules?: string | null }) => ({
        language: 'en',
        isEnglish: true,
        english: { claimText: f.claimText, detailsText: f.detailsText ?? null, resolutionRules: f.resolutionRules ?? null },
        original: { claimText: f.claimText, detailsText: f.detailsText ?? null, resolutionRules: f.resolutionRules ?? null },
    })),
}))

vi.mock('@/auth', () => ({
    auth: mockAuth,
}))

const { mockLogInfo } = vi.hoisted(() => ({ mockLogInfo: vi.fn() }))
vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ info: mockLogInfo, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

vi.mock('@/lib/services/moderation', () => ({
    checkContent: mockCheckContent,
}))

vi.mock('@/lib/services/translation', () => ({
    translatePredictionToAllLocales: mockTranslate,
    normalizeForecastToEnglish: mockNormalize,
    reportTranslationVerification: vi.fn(),
    sourceHash: (s: string) => `hash-${s.length}`,
    TRANSLATABLE_FIELDS: ['claimText', 'detailsText', 'resolutionRules'],
}))

const { mockGetOrCreateDaatanUser } = vi.hoisted(() => ({
    mockGetOrCreateDaatanUser: vi.fn().mockResolvedValue({ id: 'daatan-user' }),
}))
vi.mock('@/lib/services/daatan-author', () => ({
    getOrCreateDaatanUser: mockGetOrCreateDaatanUser,
}))

vi.mock('@/lib/services/fuzzy-search', () => ({
    findFuzzyMatches: vi.fn().mockResolvedValue({ predictionIds: [], tagNames: [] }),
}))

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { GET, POST } from '../route'
import { resetRateLimitStore } from '@/lib/rate-limit'

vi.mock('@/lib/prisma', () => ({
    prisma: {
        prediction: {
            findMany: vi.fn(),
            create: vi.fn(),
            count: vi.fn(),
            findUnique: vi.fn(),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        commitment: {
            groupBy: vi.fn().mockResolvedValue([]),
            findMany: vi.fn().mockResolvedValue([]),
        },
        user: {
            findUnique: vi.fn(),
        },
        newsAnchor: {
            upsert: vi.fn(),
        },
        tag: {
            findMany: vi.fn(async () => []),
        },
    },
}))

describe('/api/forecasts', () => {
    beforeEach(() => {
        // The POST fixtures resolve on fixed dates (2026-12-31 and later), and the route
        // refuses a date in the past, so the clock is pinned rather than real.
        vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: new Date('2026-11-29T12:00:00Z') })
        vi.clearAllMocks()
        resetRateLimitStore()
        mockAuth.mockResolvedValue(null)
        // Ensure mockCheckContent always returns pass by default
        mockCheckContent.mockResolvedValue({ isOffensive: false, reason: '' })
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    describe('GET', () => {
        it('returns a list of forecasts', async () => {
            const { prisma } = await import('@/lib/prisma')

            const mockForecasts = [
                {
                    id: '1',
                    claimText: 'Forecast 1',
                    status: 'ACTIVE',
                    author: { id: 'u1', username: 'user1' },
                    _count: { commitments: 0 },
                    commitments: []
                },
                {
                    id: '2',
                    claimText: 'Forecast 2',
                    status: 'PENDING',
                    author: { id: 'u2', username: 'user2' },
                    _count: { commitments: 5 },
                    commitments: []
                },
            ]

            vi.mocked(prisma.prediction.findMany).mockResolvedValue(mockForecasts as any)
            vi.mocked(prisma.prediction.count).mockResolvedValue(2)

            const request = new NextRequest('http://localhost/api/forecasts')
            const response = await GET(request)
            const data = await response.json()

            expect(response.status).toBe(200)
            expect(data.predictions).toHaveLength(2)
            expect(data.predictions[0].claimText).toBe('Forecast 1')
        })

        it("hides someone else's drafts from an author listing, not your own (#2301)", async () => {
            const { prisma } = await import('@/lib/prisma')
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            mockAuth.mockResolvedValue(null)
            await GET(new NextRequest('http://localhost/api/forecasts?authorId=clxauthor0000000000000000'))
            expect(vi.mocked(prisma.prediction.findMany).mock.calls[0][0]!.where).toMatchObject({
                authorId: 'clxauthor0000000000000000',
                isPublic: true,
                status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] },
            })

            vi.mocked(prisma.prediction.findMany).mockClear()
            mockAuth.mockResolvedValue({ user: { id: 'clxauthor0000000000000000', role: 'USER' } } as any)
            await GET(new NextRequest('http://localhost/api/forecasts?authorId=clxauthor0000000000000000'))
            expect(vi.mocked(prisma.prediction.findMany).mock.calls[0][0]!.where).not.toHaveProperty('status')
        })

        describe('visibility rule on every listing', () => {
            const AUTHOR = 'clxauthor0000000000000000'
            const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
            const viewers = {
                anonymous: { session: null, clause: published },
                'another user': {
                    session: { user: { id: 'clxother00000000000000000', role: 'USER' } },
                    clause: { OR: [{ authorId: 'clxother00000000000000000' }, published] },
                },
                owner: {
                    session: { user: { id: AUTHOR, role: 'USER' } },
                    clause: { OR: [{ authorId: AUTHOR }, published] },
                },
                admin: { session: { user: { id: 'clxadmin00000000000000000', role: 'ADMIN' } }, clause: undefined },
                approver: { session: { user: { id: 'clxapprov00000000000000000', role: 'APPROVER' } }, clause: undefined },
            }
            const queries = [
                '',
                `?authorId=${AUTHOR}`,
                `?authorId=${AUTHOR}&status=DRAFT`,
                `?authorId=${AUTHOR}&status=PENDING_APPROVAL`,
                `?authorId=${AUTHOR}&status=ACTIVE`,
                `?authorId=${AUTHOR}&resolvedOnly=true`,
                '?status=PENDING_APPROVAL',
                '?status=PENDING&q=turkey',
            ]

            it.each(Object.entries(viewers).flatMap(([who, v]) => queries.map((q) => [who, q, v] as const)))(
                '%s, GET /api/forecasts%s',
                async (_who, q, { session, clause }) => {
                    const { prisma } = await import('@/lib/prisma')
                    vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
                    vi.mocked(prisma.prediction.count).mockResolvedValue(0)
                    mockAuth.mockResolvedValue(session as any)

                    await GET(new NextRequest(`http://localhost/api/forecasts${q}`))

                    const where = vi.mocked(prisma.prediction.findMany).mock.calls[0][0]!.where as Record<string, unknown>
                    const and = (where.AND ?? []) as unknown[]
                    if (clause) expect(and).toContainEqual(clause)
                    else expect(and).not.toContainEqual(expect.objectContaining({ isPublic: true }))
                },
            )

            it('still lets the owner list their own drafts', async () => {
                const { prisma } = await import('@/lib/prisma')
                vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
                vi.mocked(prisma.prediction.count).mockResolvedValue(0)
                mockAuth.mockResolvedValue({ user: { id: AUTHOR, role: 'USER' } } as any)

                await GET(new NextRequest(`http://localhost/api/forecasts?authorId=${AUTHOR}`))

                const where = vi.mocked(prisma.prediction.findMany).mock.calls[0][0]!.where as Record<string, unknown>
                expect(where).not.toHaveProperty('status')
                expect(where).not.toHaveProperty('isPublic')
                expect(where.authorId).toBe(AUTHOR)
            })

            it('leaves the review queue unchanged for privileged users', async () => {
                const { prisma } = await import('@/lib/prisma')
                vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
                vi.mocked(prisma.prediction.count).mockResolvedValue(0)
                mockAuth.mockResolvedValue({ user: { id: 'clxapprov00000000000000000', role: 'APPROVER' } } as any)

                await GET(new NextRequest('http://localhost/api/forecasts?status=PENDING_APPROVAL'))

                const where = vi.mocked(prisma.prediction.findMany).mock.calls[0][0]!.where as Record<string, unknown>
                expect(where).toEqual({ status: 'PENDING_APPROVAL', isPublic: true })
            })
        })

        it('passes tag filter to prisma where clause', async () => {
            const { prisma } = await import('@/lib/prisma')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            const request = new NextRequest(
                'http://localhost/api/forecasts?tags=AI,Crypto'
            )
            const response = await GET(request)
            const data = await response.json()

            expect(response.status).toBe(200)
            expect(data.predictions).toHaveLength(0)

            // Verify Prisma was called with tags filter
            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.tags).toEqual({
                some: {
                    slug: { in: ['ai', 'crypto'] },
                },
            })
        })

        it('matches a topic by slug, so "Politics" also finds a tag stored as "politics" (daatan#2330)', async () => {
            const { prisma } = await import('@/lib/prisma')
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            await GET(new NextRequest('http://localhost/api/forecasts?tags=Politics,US%20Politics'))

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as { where: { tags: unknown } }
            expect(findManyCall.where.tags).toEqual({ some: { slug: { in: ['politics', 'us-politics'] } } })
        })

        it('returns forecasts without tag filter when no tags param', async () => {
            const { prisma } = await import('@/lib/prisma')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            const request = new NextRequest('http://localhost/api/forecasts?status=ACTIVE')
            await GET(request)

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.tags).toBeUndefined()
        })

        it('status=PENDING matches deadline-passed OR AI-flagged-ACTIVE forecasts', async () => {
            const { prisma } = await import('@/lib/prisma')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            const request = new NextRequest('http://localhost/api/forecasts?status=PENDING')
            await GET(request)

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.status).toBeUndefined()
            expect(findManyCall.where.AND).toEqual([
                {
                    OR: [
                        { status: 'PENDING' },
                        { status: 'ACTIVE', awaitingAiResolution: true },
                    ],
                },
                { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } },
            ])
        })

        it('combines the PENDING OR-clause with a search query without clobbering either', async () => {
            const { prisma } = await import('@/lib/prisma')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            const request = new NextRequest('http://localhost/api/forecasts?status=PENDING&q=turkey')
            await GET(request)

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.AND).toEqual([
                {
                    OR: [
                        { status: 'PENDING' },
                        { status: 'ACTIVE', awaitingAiResolution: true },
                    ],
                },
                {
                    OR: [
                        { claimText: { contains: 'turkey', mode: 'insensitive' } },
                        { tags: { some: { name: { contains: 'turkey', mode: 'insensitive' } } } },
                        { translations: { some: { fieldName: 'claimText', translatedText: { contains: 'turkey', mode: 'insensitive' } } } },
                    ],
                },
                { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } },
            ])
        })

        it('matches a non-English query against translated claims (#1804)', async () => {
            const { prisma } = await import('@/lib/prisma')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            const request = new NextRequest('http://localhost/api/forecasts?q=' + encodeURIComponent('ממשלה'))
            await GET(request)

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.AND[0].OR).toContainEqual({
                translations: { some: { fieldName: 'claimText', translatedText: { contains: 'ממשלה', mode: 'insensitive' } } },
            })
        })

        it('logs the search query once as event=forecast_search, capped at 100 chars (daatan#1878)', async () => {
            const { prisma } = await import('@/lib/prisma')
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)
            mockLogInfo.mockClear()

            await GET(new NextRequest('http://localhost/api/forecasts?q=' + encodeURIComponent('ממשלה')))
            await GET(new NextRequest('http://localhost/api/forecasts?q=' + 'x'.repeat(150)))
            await GET(new NextRequest('http://localhost/api/forecasts'))

            const searches = mockLogInfo.mock.calls.filter(([o]) => o?.event === 'forecast_search')
            expect(searches).toHaveLength(2)
            expect(searches[0][0]).toMatchObject({ q: 'ממשלה', qLen: 5 })
            expect(searches[1][0].q).toHaveLength(100)
            expect(searches[1][0].qLen).toBe(150)
        })

        it('orders a search with no explicit sort by relevance and drops short-query substring hits (daatan#1878)', async () => {
            const { prisma } = await import('@/lib/prisma')
            const row = (id: string, claimText: string, day: number) => ({
                id, claimText, createdAt: new Date(Date.UTC(2026, 9, day)), tags: [], translations: [],
                status: 'ACTIVE', author: { id: 'u', username: 'u' }, _count: { commitments: 0 }, options: [],
            })
            const candidates = [
                row('noise', 'Eisenkot will try again', 9),
                row('old', 'An AI model will pass the bar exam', 1),
                row('new', 'AI chips will face new export limits', 5),
            ]
            vi.mocked(prisma.prediction.findMany)
                .mockResolvedValueOnce(candidates as any)
                .mockResolvedValueOnce([candidates[1], candidates[2]] as any)
            vi.mocked(prisma.prediction.count).mockResolvedValue(2)

            const res = await GET(new NextRequest('http://localhost/api/forecasts?q=AI&limit=50'))
            const data = await res.json()

            expect(data.predictions.map((p: { id: string }) => p.id)).toEqual(['new', 'old'])
            expect(data.pagination.total).toBe(2)
            const pageCall = vi.mocked(prisma.prediction.findMany).mock.calls[1][0] as any
            expect(pageCall.where).toEqual({ id: { in: ['new', 'old'] } })
        })

        it('keeps the requested sort when sortBy is explicit, even with a search', async () => {
            const { prisma } = await import('@/lib/prisma')
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)

            await GET(new NextRequest('http://localhost/api/forecasts?q=AI&sortBy=deadline&sortOrder=asc'))

            expect(vi.mocked(prisma.prediction.findMany)).toHaveBeenCalledTimes(1)
            const call = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(call.orderBy).toEqual([{ resolveByDatetime: 'asc' }, { id: 'desc' }])
        })

        it('adds trigram-matched predictions and tags to the search OR-clause', async () => {
            const { prisma } = await import('@/lib/prisma')
            const { findFuzzyMatches } = await import('@/lib/services/fuzzy-search')

            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            vi.mocked(prisma.prediction.count).mockResolvedValue(0)
            vi.mocked(findFuzzyMatches).mockResolvedValueOnce({
                predictionIds: ['p1', 'p2'],
                tagNames: ['Politics'],
            })

            const request = new NextRequest('http://localhost/api/forecasts?q=netanyau')
            await GET(request)

            expect(findFuzzyMatches).toHaveBeenCalledWith('netanyau')

            const findManyCall = vi.mocked(prisma.prediction.findMany).mock.calls[0][0] as any
            expect(findManyCall.where.AND).toEqual([
                {
                    OR: [
                        { claimText: { contains: 'netanyau', mode: 'insensitive' } },
                        { tags: { some: { name: { contains: 'netanyau', mode: 'insensitive' } } } },
                        { translations: { some: { fieldName: 'claimText', translatedText: { contains: 'netanyau', mode: 'insensitive' } } } },
                        { id: { in: ['p1', 'p2'] } },
                        { tags: { some: { name: { in: ['Politics'] } } } },
                    ],
                },
                { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } },
            ])
        })

        it('includes tags in response payload', async () => {
            const { prisma } = await import('@/lib/prisma')

            const mockForecasts = [
                {
                    id: '1',
                    claimText: 'AI will surpass humans',
                    status: 'ACTIVE',
                    author: { id: 'u1', username: 'user1' },
                    tags: [{ name: 'AI' }, { name: 'Technology' }],
                    _count: { commitments: 0 },
                    commitments: [],
                },
            ]

            vi.mocked(prisma.prediction.findMany).mockResolvedValue(mockForecasts as any)
            vi.mocked(prisma.prediction.count).mockResolvedValue(1)

            const request = new NextRequest('http://localhost/api/forecasts')
            const response = await GET(request)
            const data = await response.json()

            expect(response.status).toBe(200)
            expect(data.predictions[0].tags).toEqual([
                { name: 'AI' },
                { name: 'Technology' },
            ])
        })
    })

    describe('POST', () => {
        it('creates a new forecast when authenticated', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com' },
            } as any)

            vi.mocked(prisma.user.findUnique).mockResolvedValue({
                id: 'user1',
                rs: 100,
            } as any)

            const newForecast = {
                id: 'new-1',
                claimText: 'New Forecast',
                status: 'DRAFT',
            }

            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const body = {
                claimText: 'New Forecast',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            const data = await response.json()

            expect(response.status).toBe(201)
            expect(data.id).toBe('new-1')
            expect(prisma.prediction.create).toHaveBeenCalled()
        })

        describe('asDaatan (#2301)', () => {
            const body = {
                claimText: 'Daatan Forecast',
                resolveByDatetime: '2099-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
                asDaatan: true,
            }
            const post = () => POST(new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            }), { params: {} } as any)

            it('refuses a non-admin', async () => {
                const { prisma } = await import('@/lib/prisma')
                mockAuth.mockResolvedValue({ user: { id: 'user1', email: 'u@example.com', role: 'USER' } } as any)

                const response = await post()

                expect(response.status).toBe(403)
                expect(prisma.prediction.create).not.toHaveBeenCalled()
                expect(mockGetOrCreateDaatanUser).not.toHaveBeenCalled()
            })

            it('authors an admin forecast as Daatan and records the admin as real creator', async () => {
                const { prisma } = await import('@/lib/prisma')
                mockAuth.mockResolvedValue({ user: { id: 'admin1', email: 'a@example.com', role: 'ADMIN' } } as any)
                vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'admin1', rs: 100 } as any)
                vi.mocked(prisma.prediction.create).mockResolvedValue({ id: 'new-d', status: 'DRAFT' } as any)
                vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ id: 'new-d', status: 'DRAFT' } as any)
                vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

                const response = await post()

                expect(response.status).toBe(201)
                const data = vi.mocked(prisma.prediction.create).mock.calls[0][0].data as Record<string, unknown>
                expect(data.authorId).toBe('daatan-user')
                expect(data.realCreator).toEqual({ create: { userId: 'admin1' } })
            })

            it('leaves an ordinary admin forecast authored by the admin', async () => {
                const { prisma } = await import('@/lib/prisma')
                mockAuth.mockResolvedValue({ user: { id: 'admin1', email: 'a@example.com', role: 'ADMIN' } } as any)
                vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'admin1', rs: 100 } as any)
                vi.mocked(prisma.prediction.create).mockResolvedValue({ id: 'new-a', status: 'DRAFT' } as any)
                vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ id: 'new-a', status: 'DRAFT' } as any)
                vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

                const response = await POST(new NextRequest('http://localhost/api/forecasts', {
                    method: 'POST',
                    body: JSON.stringify({ ...body, asDaatan: false }),
                }), { params: {} } as any)

                expect(response.status).toBe(201)
                const data = vi.mocked(prisma.prediction.create).mock.calls[0][0].data as Record<string, unknown>
                expect(data.authorId).toBe('admin1')
                expect(data.realCreator).toBeUndefined()
                expect(mockGetOrCreateDaatanUser).not.toHaveBeenCalled()
            })
        })

        it('runs moderation and English normalization in parallel, normalizing once (#2195)', async () => {
            const { prisma } = await import('@/lib/prisma')
            mockAuth.mockResolvedValue({ user: { id: 'user1', email: 'user@example.com' } } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)
            vi.mocked(prisma.prediction.create).mockResolvedValue({ id: 'new-2', status: 'DRAFT' } as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ id: 'new-2', status: 'DRAFT' } as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])
            mockNormalize.mockClear()

            let releaseModeration!: () => void
            mockCheckContent.mockImplementationOnce(
                () => new Promise(res => { releaseModeration = () => res({ isOffensive: false, reason: '' }) }),
            )

            const pending = POST(new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify({
                    claimText: 'Parallel Forecast',
                    resolveByDatetime: '2027-12-31T23:59:59Z',
                    outcomeType: 'BINARY',
                    resolutionRules: 'Resolves YES if the event occurs as described.',
                }),
            }), { params: {} } as any)

            // Normalization starts while moderation is still pending.
            await vi.waitFor(() => expect(mockNormalize).toHaveBeenCalledTimes(1))
            releaseModeration()
            const response = await pending
            expect(response.status).toBe(201)
            // createForecast reuses the route's result instead of normalizing again.
            expect(mockNormalize).toHaveBeenCalledTimes(1)
            // daatan#2473: and reports that result's meaning check once the forecast exists.
            const { reportTranslationVerification } = await import('@/lib/services/translation')
            expect(reportTranslationVerification).toHaveBeenCalledWith(
                expect.objectContaining({ claimText: 'Parallel Forecast' }),
                await mockNormalize.mock.results[0].value,
            )
        })

        it('returns 401 when not authenticated', async () => {
            mockAuth.mockResolvedValue(null)

            const body = {
                claimText: 'New Forecast',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            expect(response.status).toBe(401)
        })

        it('creates forecast with tags using connectOrCreate', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)

            vi.mocked(prisma.user.findUnique).mockResolvedValue({
                id: 'user1',
                rs: 100,
            } as any)

            const newForecast = {
                id: 'new-1',
                claimText: 'AI Prediction',
                status: 'DRAFT',
                tags: [{ id: 't1', name: 'AI', slug: 'ai' }],
            }

            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const body = {
                claimText: 'AI Prediction',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
                tags: ['AI', 'Technology'],
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            await POST(request, { params: {} } as any)

            // Verify tags were passed to create with connectOrCreate
            const createCall = vi.mocked(prisma.prediction.create).mock.calls[0][0] as any
            expect(createCall.data.tags).toBeDefined()
            expect(createCall.data.tags.connectOrCreate).toBeDefined()
            expect(Array.isArray(createCall.data.tags.connectOrCreate)).toBe(true)
        })

        it('caps an over-long tag list at 5 instead of rejecting the forecast (#1787)', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)
            const newForecast = { id: 'new-7', claimText: 'Middle East event', status: 'DRAFT', tags: [] }
            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify({
                    claimText: 'A major event starting in the Middle East will reshape the economy',
                    resolveByDatetime: '2027-12-31T23:59:59Z',
                    outcomeType: 'BINARY',
                    resolutionRules: 'Resolves YES if the event occurs as described.',
                    tags: ['Middle East', 'Economy', 'Geopolitics', 'Climate', 'Science', 'Conflict', 'Energy'],
                }),
            })

            const response = await POST(request, { params: {} } as any)
            expect(response.status).toBe(201)

            const createCall = vi.mocked(prisma.prediction.create).mock.calls[0][0] as any
            expect(createCall.data.tags.connectOrCreate.map((c: any) => c.create.name)).toEqual(
                ['Middle East', 'Economy', 'Geopolitics', 'Climate', 'Science'],
            )
        })

        it('creates forecast without tags when tags not provided', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)

            vi.mocked(prisma.user.findUnique).mockResolvedValue({
                id: 'user1',
                rs: 100,
            } as any)

            const newForecast = {
                id: 'new-1',
                claimText: 'Simple Prediction',
                status: 'DRAFT',
            }

            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const body = {
                claimText: 'Simple Prediction',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            await POST(request, { params: {} } as any)

            // Verify tags were not passed to create
            const createCall = vi.mocked(prisma.prediction.create).mock.calls[0][0] as any
            expect(createCall.data.tags).toBeUndefined()
        })

        it('includes tags in forecast response', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)

            vi.mocked(prisma.user.findUnique).mockResolvedValue({
                id: 'user1',
                rs: 100,
            } as any)

            const newForecast = {
                id: 'new-1',
                claimText: 'AI Prediction',
                status: 'DRAFT',
                tags: [
                    { id: 't1', name: 'AI', slug: 'ai' },
                    { id: 't2', name: 'Technology', slug: 'technology' },
                ],
            }

            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const body = {
                claimText: 'AI Prediction',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
                tags: ['AI', 'Technology'],
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            const data = await response.json()

            expect(data.tags).toHaveLength(2)
            expect(data.tags[0].name).toBe('AI')
            expect(data.tags[1].name).toBe('Technology')
        })

        // daatan#1404: claim text vs resolveByDatetime cross-check
        it('rejects creation when the claim text date disagrees with resolveByDatetime (Somaliland-pair shape)', async () => {
            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)

            const body = {
                claimText: 'The US will officially recognise Somaliland by the end of 2027.',
                resolveByDatetime: '2028-01-01T22:59:59.999Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            const data = await response.json()

            expect(response.status).toBe(400)
            expect(data.error).toMatch(/2027/)
            expect(data.error).toMatch(/2028/)
        })

        it('rejects creation when the claim text date disagrees with resolveByDatetime (#1363 shape)', async () => {
            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)

            const body = {
                claimText: 'Rockets or drones are launched directly from Israel to Iran, or from Iran to Israel, by 31 August 2026.',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            expect(response.status).toBe(400)
        })

        it.each([
            ['English rules', 'Resolves YES if it happens by December 31, 2098.', undefined],
            ['rules checked in their English version', 'ייקבע ככן אם יקרה עד 31 בדצמבר 2098.', 'Resolves YES if it happens by December 31, 2098.'],
        ])('daatan#2734: rejects rules that name another deadline (%s)', async (_name, resolutionRules, english) => {
            const { prisma } = await import('@/lib/prisma')
            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)
            vi.mocked(prisma.prediction.create).mockClear()
            const claimText = 'The thing will happen by December 31, 2099.'
            if (english) {
                mockNormalize.mockResolvedValueOnce({
                    language: 'he', isEnglish: false,
                    english: { claimText, detailsText: null, resolutionRules: english },
                    original: { claimText, detailsText: null, resolutionRules },
                })
            }

            const response = await POST(new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify({ claimText, resolveByDatetime: '2099-12-31T23:59:59Z', outcomeType: 'BINARY', resolutionRules }),
            }), { params: {} } as any)

            expect(response.status).toBe(400)
            expect((await response.json()).error).toMatch(/resolution rules say.*2098/)
            expect(prisma.prediction.create).not.toHaveBeenCalled()
        })

        it('allows creation when the claim text date agrees with resolveByDatetime', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)

            const newForecast = { id: 'fc-agree', claimText: 'Agreeing dates', status: 'DRAFT' }
            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            // A fixed calendar date decays into the past and starts tripping the
            // route's own `resolveByDatetime <= now` rejection (daatan#1705) —
            // derive one a year out so this test stays evergreen.
            const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
            const monthNames = [
                'January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December',
            ]
            const day = future.getUTCDate()
            const month = monthNames[future.getUTCMonth()]
            const year = future.getUTCFullYear()
            const resolveByDatetime = new Date(Date.UTC(year, future.getUTCMonth(), day, 23, 59, 59)).toISOString()

            const body = {
                claimText: `Rockets or drones are launched directly from Israel to Iran, or from Iran to Israel, by ${day} ${month} ${year}.`,
                resolveByDatetime,
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            expect(response.status).toBe(201)
        })

        it('allows creation when claim text has no explicit date phrase', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)

            const newForecast = { id: 'fc-no-date', claimText: 'Candidate X will win 50% of voters', status: 'DRAFT' }
            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            const body = {
                claimText: 'Candidate X will win 50% of voters',
                resolveByDatetime: '2026-12-31T23:59:59Z',
                outcomeType: 'BINARY',
                resolutionRules: 'Resolves YES if the event occurs as described.',
            }

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify(body),
            })

            const response = await POST(request, { params: {} } as any)
            expect(response.status).toBe(201)
        })

        // TEST-5: background translation failure path
        it('returns 201 and the created forecast even when background translation throws', async () => {
            const { prisma } = await import('@/lib/prisma')

            mockAuth.mockResolvedValue({
                user: { id: 'user1', email: 'user@example.com', role: 'USER' },
            } as any)
            vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user1', rs: 100 } as any)

            const newForecast = { id: 'fc-1', claimText: 'Forecast with failing translation', status: 'DRAFT' }
            vi.mocked(prisma.prediction.create).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findUnique).mockResolvedValue(newForecast as any)
            vi.mocked(prisma.prediction.findMany).mockResolvedValue([])

            // Translation rejects — the route should swallow this via .catch() and still return 201
            mockTranslate.mockRejectedValue(new Error('Translation service unavailable'))

            const request = new NextRequest('http://localhost/api/forecasts', {
                method: 'POST',
                body: JSON.stringify({
                    claimText: 'Forecast with failing translation',
                    resolveByDatetime: '2026-12-31T23:59:59Z',
                    outcomeType: 'BINARY',
                    resolutionRules: 'Resolves YES if the event occurs.',
                }),
            })

            const response = await POST(request, { params: {} } as any)

            expect(response.status).toBe(201)
            // Translation was attempted (fire-and-forget)
            expect(mockTranslate).toHaveBeenCalledWith('fc-1')
        })
    })
})
