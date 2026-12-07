'use client'
import { useState } from 'react'
import { useSession } from 'next-auth/react'
import { toast } from 'react-hot-toast'
import { Languages, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/Button'

type Field = 'claimText' | 'detailsText' | 'resolutionRules'
type EnglishText = Record<Field, string>
type StoredEnglish = { claimText: string; detailsText: string | null; resolutionRules: string | null }

interface Mismatch {
  original: string
  english: string
  why: string
}

interface Props {
  predictionId: string
  /** The forecast's original language; the block renders only for a non-English one. */
  language: string
  english: StoredEnglish
  /** The fields saved, with their new English. */
  onSaved?: (changes: Partial<EnglishText>) => void
}

const FIELDS: { key: Field; label: string; rows: number; max: number }[] = [
  { key: 'claimText', label: 'Claim', rows: 3, max: 500 },
  { key: 'detailsText', label: 'Details', rows: 4, max: 2000 },
  { key: 'resolutionRules', label: 'Resolution rules', rows: 4, max: 1000 },
]

/**
 * The edit form shows the English for a field that has no original to show. After a
 * correction those fields must show the new English, or the next save of the form would
 * write the old English back.
 */
export function followCorrection(
  form: EnglishText,
  oldEnglish: StoredEnglish,
  changes: Partial<EnglishText>,
): EnglishText {
  const next = { ...form }
  for (const key of Object.keys(changes) as Field[]) {
    const value = changes[key]
    if (value !== undefined && form[key].trim() === (oldEnglish[key] ?? '').trim()) next[key] = value
  }
  return next
}

/**
 * Admin-only correction of a non-English forecast's English text (daatan#2473). The form
 * above edits the author's original and re-translates it; this block changes only the
 * English and keeps the original. Before saving, the server compares the new English
 * with the original; a difference it finds is shown here and saved only on confirmation.
 */
export function EnglishCorrectionAdmin({ predictionId, language, english, onSaved }: Props) {
  const { data: session } = useSession()
  const [saved, setSaved] = useState<EnglishText>({
    claimText: english.claimText,
    detailsText: english.detailsText ?? '',
    resolutionRules: english.resolutionRules ?? '',
  })
  const [draft, setDraft] = useState<EnglishText>(saved)
  const [mismatches, setMismatches] = useState<Mismatch[] | null>(null)
  const [busy, setBusy] = useState(false)

  if (session?.user?.role !== 'ADMIN' || !language || language === 'en') return null

  const changed = FIELDS.filter(({ key }) => draft[key].trim() !== saved[key].trim())
  const cleared = changed.filter(({ key }) => !draft[key].trim())

  function edit(key: Field, value: string) {
    setDraft((d) => ({ ...d, [key]: value }))
    setMismatches(null)
  }

  async function save(acknowledgeMismatch: boolean) {
    setBusy(true)
    try {
      const changes: Partial<EnglishText> = {}
      for (const { key } of changed) changes[key] = draft[key].trim()
      const body = acknowledgeMismatch ? { ...changes, acknowledgeMismatch: true } : changes
      const res = await fetch(`/api/admin/forecasts/${predictionId}/english`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => null)
      if (res.status === 409 && Array.isArray(data?.mismatches)) {
        setMismatches(data.mismatches)
        return
      }
      if (!res.ok) throw new Error(data?.error ?? 'Saving the English failed')
      setSaved(draft)
      setMismatches(null)
      onSaved?.(changes)
      toast.success(
        data?.check === 'unchecked'
          ? 'English saved. The meaning check could not run, so it is unchecked.'
          : 'English saved; the original is kept.',
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Saving the English failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mt-10 p-4 sm:p-6 border border-amber-500/30 rounded-2xl bg-navy-900/40">
      <div className="flex items-center gap-2 mb-1">
        <Languages className="w-5 h-5 text-amber-400" />
        <h2 className="font-bold text-white">Fix the English translation (admin)</h2>
      </div>
      <p className="text-xs text-gray-400 mb-4">
        Changes only the English. The author&apos;s original ({language}) stays as it is; other languages
        re-translate from the new English.
      </p>

      <div className="space-y-4">
        {FIELDS.map(({ key, label, rows, max }) => (
          <div key={key}>
            <label htmlFor={`english-${key}`} className="block text-sm font-medium text-text-secondary mb-1">
              {label}
            </label>
            <textarea
              id={`english-${key}`}
              dir="ltr"
              value={draft[key]}
              onChange={(e) => edit(key, e.target.value)}
              rows={rows}
              maxLength={max}
              className="w-full px-4 py-3 border border-navy-600 rounded-xl text-sm bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-amber-500 focus:border-transparent resize-none"
            />
          </div>
        ))}
      </div>

      {mismatches && (
        <div className="mt-4 rounded-xl border border-red-500/40 bg-red-900/20 px-4 py-3 text-sm text-red-300">
          <div className="flex items-center gap-2 font-medium mb-2">
            <AlertTriangle className="w-4 h-4" />
            The meaning check found a difference from the original:
          </div>
          <ul className="space-y-2">
            {mismatches.map((m, i) => (
              <li key={i}>
                <span dir="auto">«{m.original}»</span> → «{m.english}»: {m.why}
              </li>
            ))}
          </ul>
        </div>
      )}

      {cleared.length > 0 && (
        <p className="mt-3 text-xs text-red-400">A field can be corrected here, not cleared.</p>
      )}

      <div className="mt-4 flex flex-col sm:flex-row gap-3">
        {mismatches ? (
          <>
            <Button onClick={() => save(true)} loading={busy} variant="danger" className="sm:flex-none">
              Save anyway
            </Button>
            <Button onClick={() => setMismatches(null)} variant="ghost" className="sm:flex-none">
              Back to editing
            </Button>
          </>
        ) : (
          <Button
            onClick={() => save(false)}
            loading={busy}
            disabled={changed.length === 0 || cleared.length > 0}
            className="sm:flex-none"
          >
            Check and save English
          </Button>
        )}
      </div>
    </section>
  )
}
