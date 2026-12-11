'use client'
import { useState } from 'react'
import { useSession } from 'next-auth/react'
import { useRouter } from 'next/navigation'
import { toast } from 'react-hot-toast'
import { Lock, LockOpen, Loader2 } from 'lucide-react'
import { deadlineEndsAt } from '@/lib/utils/date'
import type { Prediction } from './types'

interface Props {
  prediction: Prediction
  // The parent holds the prediction in client state, so router.refresh() alone
  // would leave the old status on the page.
  onChanged: (status: 'ACTIVE' | 'PENDING') => void
}

/**
 * Admin-only: close a forecast for stakes without resolving it, and reopen it (daatan#2534).
 *
 * Closing is the move to PENDING that the deadline makes on its own: staking stops, the
 * forecast waits in Awaiting Resolution, evidence keeps arriving. Reopening is offered
 * only while the deadline has not ended, because the deadline sweep would close it again.
 */
export function StakingLockAdmin({ prediction, onChanged }: Props) {
  const { data: session } = useSession()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [nowMs] = useState(() => Date.now())

  if (session?.user?.role !== 'ADMIN') return null
  const closed = prediction.status === 'PENDING'
  if (!closed && prediction.status !== 'ACTIVE') return null
  if (closed && deadlineEndsAt(new Date(prediction.resolveByDatetime)).getTime() <= nowMs) return null

  const next = closed ? 'ACTIVE' : 'PENDING'

  async function change() {
    setBusy(true)
    try {
      const res = await fetch(`/api/admin/forecasts/${prediction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(typeof data.error === 'string' ? data.error : 'Change failed')
      }
      toast.success(closed ? 'Staking reopened' : 'Staking closed')
      onChanged(next)
      router.refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Change failed')
    } finally {
      setBusy(false)
    }
  }

  const Icon = closed ? LockOpen : Lock
  return (
    <div className="mb-8 p-4 border border-navy-600 rounded-xl bg-navy-700" data-testid="staking-lock-admin">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-start gap-2 text-sm text-gray-300">
          <Icon className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            {closed
              ? 'Staking is closed and the forecast is awaiting resolution. Reopening puts it back in the feeds and lets people stake again.'
              : 'Close staking without resolving: no new or changed stakes, the forecast moves to Awaiting Resolution and keeps receiving evidence. Resolve it later as usual.'}
          </span>
        </div>
        <button
          onClick={change}
          disabled={busy}
          className="px-3 py-2 text-sm font-semibold bg-cobalt hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1 shrink-0"
        >
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} {closed ? 'Reopen staking' : 'Close staking'}
        </button>
      </div>
    </div>
  )
}
