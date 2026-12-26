'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { toast } from 'react-hot-toast'

type OpenReport = {
  id: string
  reason: string
  details: string | null
  createdAt: string
  reporter: { name: string | null; username: string | null }
  comment: { text: string; deletedAt: string | null; prediction: { id: string; slug: string | null } | null } | null
  prediction: { id: string; slug: string | null; claimText: string } | null
}

/** Open reports, above the table where the admin already acts on the item. */
export default function ReportsPanel({ target }: { target: 'comment' | 'forecast' }) {
  const t = useTranslations('admin')
  const tr = useTranslations('report')
  const [reports, setReports] = useState<OpenReport[]>([])

  useEffect(() => {
    fetch(`/api/admin/reports?target=${target}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => data && setReports(data.reports))
      .catch(() => toast.error(t('reportsFailed')))
  }, [target, t])

  const close = async (id: string) => {
    const res = await fetch(`/api/admin/reports/${id}`, { method: 'PATCH' })
    if (res.ok) setReports((list) => list.filter((r) => r.id !== id))
    else toast.error(t('reportsFailed'))
  }

  if (reports.length === 0) return null

  return (
    <section className="mb-6 border border-red-800/40 rounded-lg bg-navy-700">
      <h2 className="p-3 text-sm font-semibold text-white border-b border-navy-600">
        {t('openReports', { count: reports.length })}
      </h2>
      <ul className="divide-y divide-navy-600">
        {reports.map((r) => {
          const forecast = r.prediction ?? r.comment?.prediction
          return (
            <li key={r.id} className="p-3 flex flex-wrap items-start justify-between gap-3 text-sm">
              <div className="min-w-0 space-y-1">
                <p dir="auto" className="text-white wrap-break-word">
                  {r.comment ? r.comment.text : r.prediction?.claimText}
                  {r.comment?.deletedAt && <span className="ml-2 text-xs text-red-500 italic">{t('deleted')}</span>}
                </p>
                <p dir="auto" className="text-xs text-gray-400">
                  {tr(`reasons.${r.reason}`)} · {r.reporter.name || r.reporter.username} · {r.createdAt.slice(0, 10)}
                  {r.details && ` · ${r.details}`}
                </p>
                {forecast && (
                  <Link href={`/forecasts/${forecast.slug || forecast.id}`} className="text-xs text-cobalt-light hover:underline">
                    {t('viewForecast')}
                  </Link>
                )}
              </div>
              <button onClick={() => close(r.id)} className="px-3 py-1 border rounded-sm hover:bg-navy-800 text-text-secondary">
                {t('closeReport')}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
