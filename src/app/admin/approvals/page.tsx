'use client'
import { useState, useEffect } from 'react'
import { Loader2, CheckCircle, XCircle, ExternalLink, Bot, History, Compass, Hash, Pencil } from 'lucide-react'
import { toast } from 'react-hot-toast'
import Link from 'next/link'
import Image from 'next/image'
import { UserLink } from '@/components/UserLink'
import type { DraftSource } from '@/lib/services/draft-preview'
import { DraftAnalysisAdmin } from '@/app/forecasts/[id]/_forecast/DraftAnalysisAdmin'

type PendingForecast = {
    id: string
    claimText: string
    slug: string | null
    status: string
    outcomeType: string
    resolveByDatetime: string
    resolutionRules: string | null
    source: string | null
    createdAt: string
    publishedAt: string | null
    author: {
        id: string
        name: string | null
        username: string | null
        email: string
        image: string | null
        isBot: boolean
    }
    _count: { commitments: number; comments: number }
    retroSimulation: {
        asOf: string
        cutoffAt: string
        outcome: string
        eventText: string | null
        eventDate: string | null
        eventUrl: string | null
        oraculProbability: number | null
        articlesUsed: number | null
        /** Figures in the question that the outcome may have revealed. */
        figures: string[]
        /** The articles the draft was made from. */
        sources: DraftSource[]
    } | null
}

const PAGE_SIZE = 20

export default function ApprovalsPage() {
    const [predictions, setPredictions] = useState<PendingForecast[]>([])
    const [total, setTotal] = useState(0)
    const [page, setPage] = useState(1)
    const [totalPages, setTotalPages] = useState(0)
    const [loadedPage, setLoadedPage] = useState<number | null>(null)
    // The page `predictions` belongs to. It lags `page` while loading and when a load fails.
    const [listPage, setListPage] = useState<number | null>(null)
    const [reloadCount, setReloadCount] = useState(0)
    const isLoading = loadedPage !== page
    const [actioningId, setActioningId] = useState<string | null>(null)
    const [isBulkActioning, setIsBulkActioning] = useState(false)
    const [resolvedIds, setResolvedIds] = useState<Record<string, 'approved' | 'rejected'>>({})
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

    useEffect(() => {
        // A response that a newer request has overtaken must not replace what is on screen.
        let stale = false
        const load = async () => {
            try {
                const res = await fetch(`/api/admin/approvals?page=${page}&limit=${PAGE_SIZE}`)
                if (!res.ok) throw new Error(`HTTP ${res.status}`)
                const data: { predictions: PendingForecast[]; total: number; pages: number } = await res.json()
                if (stale) return
                if (data.predictions.length === 0 && data.total > 0 && page > data.pages) {
                    setPage(data.pages)
                    return
                }
                const loaded = new Set(data.predictions.map((p) => p.id))
                setPredictions(data.predictions)
                setSelectedIds((prev) => new Set([...prev].filter((id) => loaded.has(id))))
                setTotal(data.total)
                setTotalPages(data.pages)
                setListPage(page)
                setLoadedPage(page)
            } catch {
                if (stale) return
                toast.error('Failed to load pending approvals')
                setLoadedPage(page)
            }
        }
        load()
        return () => { stale = true }
    }, [page, reloadCount])

    // A failed load of another page must not leave the previous page's drafts on screen.
    const hasList = !isLoading && listPage === page
    const visible = hasList ? predictions : []

    const reload = () => setReloadCount((n) => n + 1)
    // The delay leaves the Approved / Rejected banner readable before the card goes.
    const reloadSoon = () => { setTimeout(reload, 800) }

    const goToPage = (next: number) => {
        setSelectedIds(new Set())
        setPage(next)
    }

    const retry = () => {
        setLoadedPage(null)
        reload()
    }

    // Bulk actions are built from these two lists, so they can only reach drafts on screen.
    const unresolvedIds = visible
        .filter((p) => !resolvedIds[p.id])
        .map((p) => p.id)
    const selected = unresolvedIds.filter((id) => selectedIds.has(id))

    const allSelected = unresolvedIds.length > 0 && unresolvedIds.every((id) => selectedIds.has(id))

    const toggleSelectAll = () => {
        if (allSelected) {
            setSelectedIds(new Set())
        } else {
            setSelectedIds(new Set(unresolvedIds))
        }
    }

    const toggleSelect = (id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev)
            next.has(id) ? next.delete(id) : next.add(id)
            return next
        })
    }

    const handleApprove = async (id: string) => {
        setActioningId(id)
        try {
            const res = await fetch(`/api/forecasts/${id}/approve`, { method: 'POST' })
            if (res.ok) {
                setResolvedIds((prev) => ({ ...prev, [id]: 'approved' }))
                setTotal((prev) => prev - 1)
                toast.success('Forecast approved')
            } else {
                const data = await res.json().catch(() => ({}))
                toast.error(data.error || 'Failed to approve forecast')
            }
        } catch {
            toast.error('Network error — failed to approve')
        } finally {
            setActioningId(null)
            reloadSoon()
        }
    }

    const handleReject = async (id: string) => {
        if (!confirm('Reject this forecast? It will be moved to VOID status.')) return
        setActioningId(id)
        try {
            const res = await fetch(`/api/forecasts/${id}/reject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ keywords: [], description: '' }),
            })
            if (res.ok) {
                setResolvedIds((prev) => ({ ...prev, [id]: 'rejected' }))
                setTotal((prev) => prev - 1)
                toast.success('Forecast rejected')
            } else {
                const data = await res.json().catch(() => ({}))
                toast.error(data.error || 'Failed to reject forecast')
            }
        } catch {
            toast.error('Network error — failed to reject')
        } finally {
            setActioningId(null)
            reloadSoon()
        }
    }

    const handleBulkApprove = async () => {
        const ids = selected
        if (!confirm(`Approve ${ids.length} selected forecast${ids.length !== 1 ? 's' : ''}?`)) return
        setIsBulkActioning(true)
        setSelectedIds(new Set())
        let approved = 0
        for (const id of ids) {
            try {
                const res = await fetch(`/api/forecasts/${id}/approve`, { method: 'POST' })
                if (res.ok) {
                    setResolvedIds((prev) => ({ ...prev, [id]: 'approved' }))
                    setTotal((prev) => prev - 1)
                    approved++
                }
            } catch { /* continue */ }
        }
        toast.success(`Approved ${approved} of ${ids.length} forecasts`)
        setIsBulkActioning(false)
        reloadSoon()
    }

    const handleBulkReject = async () => {
        const ids = selected
        if (!confirm(`Reject ${ids.length} selected forecast${ids.length !== 1 ? 's' : ''}? They will be moved to VOID status.`)) return
        setIsBulkActioning(true)
        setSelectedIds(new Set())
        let rejected = 0
        for (const id of ids) {
            try {
                const res = await fetch(`/api/forecasts/${id}/reject`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ keywords: [], description: '' }),
                })
                if (res.ok) {
                    setResolvedIds((prev) => ({ ...prev, [id]: 'rejected' }))
                    setTotal((prev) => prev - 1)
                    rejected++
                }
            } catch { /* continue */ }
        }
        toast.success(`Rejected ${rejected} of ${ids.length} forecasts`)
        setIsBulkActioning(false)
        reloadSoon()
    }

    const handleApproveAll = async () => {
        if (!confirm(`Approve all ${unresolvedIds.length} pending forecasts on this page?`)) return
        setIsBulkActioning(true)
        setSelectedIds(new Set())
        let approved = 0
        for (const id of unresolvedIds) {
            try {
                const res = await fetch(`/api/forecasts/${id}/approve`, { method: 'POST' })
                if (res.ok) {
                    setResolvedIds((prev) => ({ ...prev, [id]: 'approved' }))
                    setTotal((prev) => prev - 1)
                    approved++
                }
            } catch { /* continue */ }
        }
        toast.success(`Approved ${approved} forecasts`)
        setIsBulkActioning(false)
        reloadSoon()
    }

    const isActioning = isBulkActioning || actioningId !== null

    return (
        <div>
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                    <h2 className="text-xl font-bold text-white">Pending Approvals</h2>
                    <p className="text-sm text-gray-500 mt-1">
                        Forecasts awaiting human review before going live.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {selected.length > 0 && (
                        <>
                            <button
                                onClick={handleBulkApprove}
                                disabled={isActioning}
                                className="flex items-center gap-1.5 px-4 py-2 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors"
                            >
                                {isBulkActioning ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                                Approve selected ({selected.length})
                            </button>
                            <button
                                onClick={handleBulkReject}
                                disabled={isActioning}
                                className="flex items-center gap-1.5 px-4 py-2 bg-navy-700 border border-red-800/50 text-red-500 text-sm font-medium rounded-lg hover:bg-red-900/20 disabled:opacity-50 transition-colors"
                            >
                                <XCircle className="w-4 h-4" />
                                Reject selected ({selected.length})
                            </button>
                        </>
                    )}
                    {selected.length === 0 && unresolvedIds.length > 1 && (
                        <button
                            onClick={handleApproveAll}
                            disabled={isActioning}
                            className="flex items-center gap-2 px-4 py-2 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors"
                        >
                            {isBulkActioning ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                            Approve all on this page ({unresolvedIds.length})
                        </button>
                    )}
                </div>
            </div>

            {/* Select-all row */}
            {unresolvedIds.length > 0 && (
                <div className="flex items-center gap-2 mb-3 px-1">
                    <input
                        type="checkbox"
                        id="select-all"
                        checked={allSelected}
                        onChange={toggleSelectAll}
                        className="w-4 h-4 accent-blue-500 cursor-pointer"
                    />
                    <label htmlFor="select-all" className="text-sm text-gray-400 cursor-pointer select-none">
                        {allSelected ? 'Deselect all' : `Select all on this page (${unresolvedIds.length})`}
                    </label>
                </div>
            )}

            {isLoading ? (
                <div className="flex justify-center py-16">
                    <Loader2 className="w-8 h-8 text-blue-500 animate-spin" />
                </div>
            ) : !hasList ? (
                <div className="text-center py-16">
                    <p className="text-gray-500 font-medium">Could not load pending approvals.</p>
                    <button type="button" onClick={retry} className="mt-3 px-3 py-1 border rounded-sm text-sm text-gray-400 hover:bg-navy-800">
                        Retry
                    </button>
                </div>
            ) : total === 0 && predictions.length === 0 ? (
                <div className="text-center py-16">
                    <CheckCircle className="w-12 h-12 text-green-400 mx-auto mb-3" />
                    <p className="text-gray-500 font-medium">All clear!</p>
                    <p className="text-sm text-gray-400 mt-1">No forecasts pending approval.</p>
                </div>
            ) : (
                <div className="space-y-3">
                    {predictions.map((p) => {
                        const resolved = resolvedIds[p.id]
                        const isApproved = resolved === 'approved'
                        const isRejected = resolved === 'rejected'
                        const isSelected = selectedIds.has(p.id)

                        return (
                        <div
                            key={p.id}
                            className={`rounded-xl p-4 transition-all shadow-xs ${
                                isApproved
                                    ? 'bg-teal/10 border-2 border-green-400 opacity-75'
                                    : isRejected
                                    ? 'bg-red-900/20 border-2 border-red-300 opacity-75'
                                    : isSelected
                                    ? 'bg-navy-700 border-2 border-blue-500'
                                    : 'bg-navy-700 border border-amber-700/40 hover:border-amber-300'
                            }`}
                        >
                            {/* Approved / Rejected banner */}
                            {resolved && (
                                <div className={`flex items-center gap-2 mb-3 px-3 py-2 rounded-lg text-sm font-semibold ${
                                    isApproved ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                                }`}>
                                    {isApproved ? (
                                        <><CheckCircle className="w-5 h-5" /> Approved — now ACTIVE</>
                                    ) : (
                                        <><XCircle className="w-5 h-5" /> Rejected — moved to VOID</>
                                    )}
                                </div>
                            )}

                            {/* On a phone the buttons go under the text, or they leave it no width. */}
                            <div className="flex flex-wrap sm:flex-nowrap items-start gap-3">
                                {/* Checkbox */}
                                {!resolved && (
                                    <input
                                        type="checkbox"
                                        checked={isSelected}
                                        onChange={() => toggleSelect(p.id)}
                                        aria-label="Select forecast"
                                        className="mt-1 w-4 h-4 accent-blue-500 cursor-pointer shrink-0"
                                    />
                                )}

                                {/* Content */}
                                <div className="flex-1 min-w-0">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5">
                                        <UserLink
                                            userId={p.author.id}
                                            username={p.author.username}
                                            name={p.author.name}
                                            image={p.author.image}
                                            showAvatar={true}
                                            avatarSize={20}
                                        >
                                            <span className="text-sm font-medium text-text-secondary">
                                                {p.author.username || p.author.name || 'Anon'}
                                            </span>
                                        </UserLink>
                                        {p.author.isBot && (
                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs sm:text-[10px] font-medium bg-indigo-100 text-indigo-700">
                                                <Bot className="w-3 h-3" /> Bot
                                            </span>
                                        )}
                                        {p.retroSimulation && (
                                            <span
                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs sm:text-[10px] font-medium bg-purple-100 text-purple-700"
                                                title={`Retro simulation as of ${p.retroSimulation.asOf.slice(0, 10)}. Approving resolves it as ${p.retroSimulation.outcome === 'correct' ? 'YES' : 'NO'} and shows the event on the public /who-foresaw pages; the forecast itself stays private.`}
                                            >
                                                <History className="w-3 h-3" /> Retro · resolves {p.retroSimulation.outcome === 'correct' ? 'YES' : 'NO'}
                                            </span>
                                        )}
                                        {p.retroSimulation && p.retroSimulation.figures.length > 0 && (
                                            <span
                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs sm:text-[10px] font-medium bg-amber-100 text-amber-700"
                                                title="No report from before the event carries this figure, so it may have become known only from the outcome. Such a question is a lottery: edit the figure out, or approve it if people argued about that very threshold."
                                            >
                                                <Hash className="w-3 h-3" /> Check the figure: {p.retroSimulation.figures.join(', ')}
                                            </span>
                                        )}
                                        {p.source === 'topic_suggestion' && (
                                            <span
                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs sm:text-[10px] font-medium bg-teal-100 text-teal-700"
                                                title="Drafted by the daily topic run from this week's news. Edit it first if needed: approving publishes it as Daatan's forecast and runs the Oracul estimate; rejecting keeps it private."
                                            >
                                                <Compass className="w-3 h-3" /> Topic draft
                                            </span>
                                        )}
                                        <span className="text-xs text-gray-400">
                                            {new Date(p.createdAt).toLocaleDateString()} {new Date(p.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                        </span>
                                    </div>

                                    <Link
                                        href={`/forecasts/${p.slug || p.id}`}
                                        className="text-white font-medium hover:text-blue-600 transition-colors wrap-anywhere sm:line-clamp-2"
                                    >
                                        {p.claimText}
                                    </Link>

                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-xs text-gray-400">
                                        {!resolved && (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-900/20 text-amber-400 font-medium">
                                                Pending Approval
                                            </span>
                                        )}
                                        <span>{p._count.commitments} stakes</span>
                                        <span>{p._count.comments} comments</span>
                                        <span>Resolves: {new Date(p.resolveByDatetime).toLocaleDateString()}</span>
                                    </div>

                                    {p.source === 'topic_suggestion' && p.resolutionRules && (
                                        <p className="mt-2 text-sm sm:text-xs text-gray-400 wrap-anywhere sm:line-clamp-3">{p.resolutionRules}</p>
                                    )}

                                    {p.retroSimulation && p.retroSimulation.oraculProbability != null && (
                                        <div className="mt-2 text-sm sm:text-xs text-gray-400 space-y-0.5">
                                            <div>
                                                <span className="text-purple-300 font-medium">Oracul as of {p.retroSimulation.asOf.slice(0, 10)}: {Math.round(p.retroSimulation.oraculProbability * 100)}%</span>
                                                {' · '}{p.retroSimulation.articlesUsed ?? 0} articles used
                                                {p.retroSimulation.eventDate && <>{' · '}event {p.retroSimulation.eventDate.slice(0, 10)}</>}
                                            </div>
                                            {p.retroSimulation.eventText && (
                                                <div className="wrap-anywhere sm:line-clamp-2">
                                                    {p.retroSimulation.eventUrl ? (
                                                        <a href={p.retroSimulation.eventUrl} target="_blank" rel="noopener noreferrer" className="hover:text-blue-400 underline decoration-dotted">
                                                            {p.retroSimulation.eventText}
                                                        </a>
                                                    ) : p.retroSimulation.eventText}
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {!resolved && <DraftAnalysisAdmin id={p.id} retroSources={p.retroSimulation?.sources} />}
                                </div>

                                {/* Per-item actions — hidden once resolved */}
                                {!resolved && (
                                    <div className="flex items-center gap-2 w-full sm:w-auto shrink-0">
                                        <Link
                                            href={`/forecasts/${p.slug || p.id}`}
                                            className="p-2 text-gray-400 hover:text-blue-600 hover:bg-cobalt/10 rounded-lg transition-colors"
                                            title="View forecast"
                                        >
                                            <ExternalLink className="w-4 h-4" />
                                        </Link>
                                        {p.source === 'topic_suggestion' && (
                                            <Link
                                                href={`/forecasts/${p.slug || p.id}/edit`}
                                                className="p-2 text-gray-400 hover:text-blue-600 hover:bg-cobalt/10 rounded-lg transition-colors"
                                                title="Edit the draft before approving"
                                            >
                                                <Pencil className="w-4 h-4" />
                                            </Link>
                                        )}
                                        <button
                                            onClick={() => handleApprove(p.id)}
                                            disabled={isActioning}
                                            className="flex flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 py-2.5 sm:py-1.5 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors"
                                            title="Approve — set to ACTIVE"
                                        >
                                            {actioningId === p.id ? (
                                                <Loader2 className="w-4 h-4 animate-spin" />
                                            ) : (
                                                <CheckCircle className="w-4 h-4" />
                                            )}
                                            Approve
                                        </button>
                                        <button
                                            onClick={() => handleReject(p.id)}
                                            disabled={isActioning}
                                            className="flex flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 py-2.5 sm:py-1.5 bg-navy-700 border border-red-800/50 text-red-600 text-sm font-medium rounded-lg hover:bg-red-900/20 disabled:opacity-50 transition-colors"
                                            title="Reject — set to VOID"
                                        >
                                            <XCircle className="w-4 h-4" />
                                            Reject
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                        )
                    })}

                    <p className="text-xs text-gray-400 text-center pt-2">
                        {total} forecast{total !== 1 ? 's' : ''} pending approval, {unresolvedIds.length} of them on this page
                    </p>
                </div>
            )}

            {totalPages > 1 && (
                <div className="mt-4 flex justify-between items-center text-sm text-gray-600">
                    <div>Page {page} of {totalPages}</div>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => goToPage(Math.max(1, page - 1))}
                            disabled={page <= 1 || isLoading || isActioning}
                            className="px-3 py-1 border rounded-sm disabled:opacity-50 hover:bg-navy-800"
                        >
                            Previous
                        </button>
                        <button
                            type="button"
                            onClick={() => goToPage(Math.min(totalPages, page + 1))}
                            disabled={page >= totalPages || isLoading || isActioning}
                            className="px-3 py-1 border rounded-sm disabled:opacity-50 hover:bg-navy-800"
                        >
                            Next
                        </button>
                    </div>
                </div>
            )}
        </div>
    )
}
