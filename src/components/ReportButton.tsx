'use client'

import { useState } from 'react'
import { useSession } from 'next-auth/react'
import { useTranslations } from 'next-intl'
import { Flag } from 'lucide-react'
import { toast } from 'react-hot-toast'
import { REPORT_DETAILS_MAX, REPORT_REASONS, type ReportReason } from '@/lib/validations/report'

type Target = { commentId: string } | { predictionId: string }

/** Shown to signed-in people only, never on their own content. */
export default function ReportButton({ target, authorId }: { target: Target; authorId: string }) {
  const { data: session } = useSession()
  const t = useTranslations('report')
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<ReportReason>('spam')
  const [details, setDetails] = useState('')
  const [sending, setSending] = useState(false)

  if (!session?.user?.id || session.user.id === authorId) return null

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSending(true)
    try {
      const res = await fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...target, reason, details: details.trim() || undefined }),
      })
      if (res.ok) toast.success(t('sent'))
      else toast.error(t(res.status === 409 ? 'already' : res.status === 429 ? 'tooMany' : 'failed'))
      if (res.ok || res.status === 409) {
        setOpen(false)
        setDetails('')
      }
    } catch {
      toast.error(t('failed'))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className={open ? 'w-full' : undefined}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1 px-2 py-1 text-sm text-gray-400 hover:bg-navy-700 rounded-lg transition-colors"
      >
        <Flag className="w-4 h-4" />
        {t('button')}
      </button>
      {open && (
        <form onSubmit={submit} className="mt-2 space-y-2 max-w-md text-sm">
          <label className="block text-text-secondary">
            {t('reasonLabel')}
            <select
              value={reason}
              onChange={(e) => setReason(e.target.value as ReportReason)}
              className="mt-1 block w-full px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg text-white"
            >
              {REPORT_REASONS.map((r) => (
                <option key={r} value={r}>{t(`reasons.${r}`)}</option>
              ))}
            </select>
          </label>
          <label className="block text-text-secondary">
            {t('detailsLabel')}
            <textarea
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              maxLength={REPORT_DETAILS_MAX}
              rows={2}
              className="mt-1 block w-full px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg text-white resize-none"
            />
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={sending} className="px-3 py-1 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50">
              {t('submit')}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="px-3 py-1 text-text-secondary hover:bg-navy-700 rounded-lg">
              {t('cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
