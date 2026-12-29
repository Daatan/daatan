'use client'

import { useTranslations } from 'next-intl'
import { ExternalLink, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import type { OutcomeTime } from '@/lib/utils/outcome-time'
import type { OutcomeTimeSuggestion } from '@/lib/services/outcome-time-suggestion'

/** What the resolver has entered so far; `at` is a datetime-local value in the browser's zone. */
export interface OutcomeTimeDraft {
  kind: OutcomeTime['kind'] | null
  at: string
  url: string
}

export const EMPTY_OUTCOME_TIME: OutcomeTimeDraft = { kind: null, at: '', url: '' }

/** ISO instant → the value a datetime-local input shows for it in the browser's zone. */
export function toLocalInput(iso: string): string {
  const d = new Date(iso)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

/** The answer to send, or null while the draft is incomplete. */
export function completeOutcomeTime(draft: OutcomeTimeDraft): OutcomeTime | null {
  if (draft.kind !== 'event') return draft.kind ? { kind: draft.kind } : null
  const at = new Date(draft.at)
  const url = draft.url.trim()
  if (Number.isNaN(at.getTime()) || !URL.canParse(url)) return null
  return { kind: 'event', at: at.toISOString(), url }
}

export function draftFromSuggestion(s: OutcomeTimeSuggestion): OutcomeTimeDraft {
  return s.kind === 'deadline' ? { ...EMPTY_OUTCOME_TIME, kind: 'deadline' } : { kind: 'event', at: toLocalInput(s.at), url: s.url }
}

interface OutcomeTimeFieldProps {
  value: OutcomeTimeDraft
  onChange: (next: OutcomeTimeDraft) => void
  /** The deadline as shown to the resolver; null hides the choice (none, or not passed yet). */
  passedDeadline: string | null
  suggestion: OutcomeTimeSuggestion | null
  suggestStatus: 'idle' | 'loading' | 'none' | 'failed'
  /** Absent when AI features are off on this instance. */
  onSuggest?: () => void
}

const INPUT =
  'w-full px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm text-white placeholder-gray-500'

/** "When did the outcome become known?" — required for a scored binary resolution (daatan#2739). */
export function OutcomeTimeField({ value, onChange, passedDeadline, suggestion, suggestStatus, onSuggest }: OutcomeTimeFieldProps) {
  const t = useTranslations('outcomeTime')
  const choice = (kind: OutcomeTime['kind'], label: string) => (
    <label className="flex items-center gap-2 text-sm text-text-secondary cursor-pointer">
      <input type="radio" name="outcome-time" checked={value.kind === kind} onChange={() => onChange({ ...value, kind })} />
      {label}
    </label>
  )

  return (
    <fieldset className="space-y-3" data-testid="outcome-time">
      <legend className="text-sm font-medium text-text-secondary">{t('question')}</legend>
      <p className="text-xs text-gray-400">{t('hint')}</p>
      {onSuggest && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onSuggest}
          loading={suggestStatus === 'loading'}
          leftIcon={suggestStatus !== 'loading' && <Sparkles className="w-4 h-4" />}
        >
          {suggestStatus === 'loading' ? t('suggesting') : t('suggest')}
        </Button>
      )}
      {suggestion && (
        <div className="p-3 border border-cobalt/30 rounded-lg bg-navy-800 text-sm text-text-secondary space-y-1" data-testid="outcome-time-suggestion">
          <p>{t('suggestion', { event: suggestion.event })}</p>
          {suggestion.kind === 'event' && (
            <>
              <a href={suggestion.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-cobalt-light hover:underline">
                {suggestion.title || suggestion.url}
                {suggestion.source ? ` (${suggestion.source})` : ''}
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
              {suggestion.dateOnly && <p className="text-amber-300">{t('dateOnly')}</p>}
            </>
          )}
        </div>
      )}
      {suggestStatus === 'none' && <p className="text-sm text-text-secondary">{t('noneFound')}</p>}
      {suggestStatus === 'failed' && <p className="text-sm text-amber-300">{t('failed')}</p>}

      {choice('event', t('atTime'))}
      {value.kind === 'event' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="outcome-time-at" className="block text-xs text-gray-400 mb-1">{t('time')}</label>
            <input id="outcome-time-at" type="datetime-local" value={value.at} onChange={(e) => onChange({ ...value, at: e.target.value })} className={INPUT} />
          </div>
          <div>
            <label htmlFor="outcome-time-url" className="block text-xs text-gray-400 mb-1">{t('link')}</label>
            <input id="outcome-time-url" type="url" value={value.url} onChange={(e) => onChange({ ...value, url: e.target.value })} placeholder="https://example.com/first-report" className={INPUT} />
          </div>
        </div>
      )}
      {passedDeadline && choice('deadline', t('deadline', { date: passedDeadline }))}
      {choice('unknown', t('unknown'))}
    </fieldset>
  )
}
