'use client'
import { useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'react-hot-toast'
import type { DraftPreview, DraftSource } from '@/lib/services/draft-preview'

function stanceLabel(stance: number | null): { text: string; className: string } {
    if (stance === null) return { text: 'not used', className: 'text-gray-500' }
    const value = `${stance > 0 ? '+' : ''}${stance.toFixed(2)}`
    if (stance > 0) return { text: `YES ${value}`, className: 'text-green-400' }
    if (stance < 0) return { text: `NO ${value}`, className: 'text-red-400' }
    return { text: `neutral ${value}`, className: 'text-gray-400' }
}

function SourceList({ sources }: { sources: DraftSource[] }) {
    if (sources.length === 0) return null
    const used = sources.filter((s) => s.stance !== null).length
    return (
        <details className="mt-2 text-xs text-gray-400">
            <summary className="cursor-pointer select-none hover:text-blue-400">
                View sources ({sources.length}, {used} used by the Oracul)
            </summary>
            <ul className="mt-1.5 space-y-1.5">
                {sources.map((s) => {
                    const stance = stanceLabel(s.stance)
                    return (
                        <li key={s.url}>
                            <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-text-secondary hover:text-blue-400 underline decoration-dotted wrap-anywhere">
                                {s.title || s.url}
                            </a>
                            <div>
                                {[s.outlet, s.publishedDate].filter(Boolean).join(' · ')}
                                {(s.outlet || s.publishedDate) && ' · '}
                                <span className={stance.className}>{stance.text}</span>
                            </div>
                        </li>
                    )
                })}
            </ul>
        </details>
    )
}

/**
 * What a reviewer needs to judge a draft: an "Analyze context" button, whose result lives on this
 * page only. The approvals list already has a retro draft's articles and passes them in; on the
 * forecast page the button loads the analysis that draft was made with.
 */
export function DraftAnalysisAdmin({ id, retroSources }: { id: string; retroSources?: DraftSource[] }) {
    const [preview, setPreview] = useState<DraftPreview | null>(null)
    const [isAnalyzing, setIsAnalyzing] = useState(false)

    if (retroSources) return <SourceList sources={retroSources} />

    const analyze = async () => {
        setIsAnalyzing(true)
        try {
            const res = await fetch(`/api/admin/approvals/${id}/analyze`, { method: 'POST' })
            const data = await res.json().catch(() => ({}))
            if (res.ok) setPreview(data)
            else toast.error(data.error || 'Failed to analyze the draft')
        } catch {
            toast.error('Network error — failed to analyze')
        } finally {
            setIsAnalyzing(false)
        }
    }

    return (
        <div className="mt-2">
            <button
                type="button"
                onClick={analyze}
                disabled={isAnalyzing}
                title="Searches the news and asks the Oracul. A trial run: nothing is saved to the forecast, and approving it makes its own estimate."
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-blue-400 bg-cobalt/10 hover:bg-cobalt/20 rounded-md disabled:opacity-50 transition-colors"
            >
                {isAnalyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                {isAnalyzing ? 'Analyzing, up to 2 minutes…' : preview ? 'Analyze again' : 'Analyze context'}
            </button>
            {preview && (
                <div className="mt-2 text-xs text-gray-400">
                    <div className="text-purple-300 font-medium">
                        {preview.probability !== null
                            ? `Oracul ${preview.asOf ? `as of ${preview.asOf}` : 'now'}: ${preview.probability}%`
                            : preview.insufficientData
                                ? 'Oracul: the articles do not bear on this question'
                                : 'Oracul: no estimate'}
                    </div>
                    {preview.summary && <p className="mt-1 whitespace-pre-wrap">{preview.summary}</p>}
                    <SourceList sources={preview.sources} />
                </div>
            )}
        </div>
    )
}
