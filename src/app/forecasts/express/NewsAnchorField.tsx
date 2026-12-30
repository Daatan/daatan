'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2 } from 'lucide-react'
import type { GeneratedPrediction } from './expressFlow'

interface NewsAnchorFieldProps {
  anchor: GeneratedPrediction['newsAnchor']
  /** Off while the draft is being edited or published. */
  canChange: boolean
  isLoading: boolean
  /** Resolves to false when the article could not be attached. */
  onReplace: (url: string) => Promise<boolean>
  onRemove: () => void
}

const isWebLink = (value: string) => /^https?:\/\//i.test(value) && URL.canParse(value)

const actionClass = 'text-sm text-text-secondary underline underline-offset-2 hover:text-white disabled:opacity-50'

/** The draft's news article on the review screen; the author can replace or remove it (daatan#2768). */
export function NewsAnchorField({ anchor, canChange, isLoading, onReplace, onRemove }: NewsAnchorFieldProps) {
  const t = useTranslations('expressForecast')
  const [isOpen, setIsOpen] = useState(false)
  const [link, setLink] = useState('')
  const [error, setError] = useState('')

  const linkInput = useRef<HTMLInputElement>(null)

  // The button that opened the field is gone, so the keyboard focus moves to the field.
  useEffect(() => {
    if (isOpen) linkInput.current?.focus()
  }, [isOpen])

  const close = () => {
    setIsOpen(false)
    setLink('')
    setError('')
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const url = link.trim()
    if (!isWebLink(url)) {
      setError(t('articleLinkInvalid'))
      return
    }
    setError('')
    if (await onReplace(url)) close()
    else setError(t('articleLinkFailed'))
  }

  return (
    <div>
      <h3 className="text-sm font-bold text-text-secondary mb-2">{anchor ? t('newsAnchor') : t('sourceLabel')}</h3>
      {anchor ? (
        <a
          href={anchor.url}
          target="_blank"
          rel="noopener noreferrer"
          className="block p-4 border border-navy-600 rounded-xl hover:border-blue-300 hover:bg-cobalt/10 transition-colors"
        >
          <p className="font-medium text-white mb-1 wrap-break-word" dir="auto">{anchor.title}</p>
          {anchor.source && <p className="text-sm text-gray-500">{anchor.source}</p>}
        </a>
      ) : (
        <div className="p-4 border border-purple-500/30 bg-purple-500/10 rounded-xl">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-purple-400 px-2 py-0.5 bg-purple-500/20 rounded-full mb-1">{t('personal')}</span>
          <p className="text-sm text-gray-400">{t('personalHint')}</p>
        </div>
      )}

      {canChange && !isOpen && (
        <div className="mt-2 flex gap-4">
          <button type="button" className={actionClass} onClick={() => setIsOpen(true)}>
            {anchor ? t('articleReplace') : t('articleAdd')}
          </button>
          {anchor && (
            <button type="button" className={actionClass} onClick={onRemove}>{t('articleRemove')}</button>
          )}
        </div>
      )}

      {canChange && isOpen && (
        <form onSubmit={submit} noValidate className="mt-2 space-y-2">
          <div className="flex flex-wrap gap-2">
            <input
              type="url"
              dir="ltr"
              ref={linkInput}
              value={link}
              onChange={e => setLink(e.target.value)}
              disabled={isLoading}
              aria-label={t('articleLinkLabel')}
              aria-invalid={!!error}
              placeholder={t('articleLinkLabel')}
              className="flex-1 min-w-48 px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg text-white text-sm"
            />
            <button
              type="submit"
              disabled={isLoading || !link.trim()}
              className="inline-flex items-center gap-2 px-3 py-2 text-sm rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 disabled:opacity-50"
            >
              {isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
              {t('articleUse')}
            </button>
            <button type="button" className={actionClass} onClick={close} disabled={isLoading}>{t('cancel')}</button>
          </div>
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        </form>
      )}
    </div>
  )
}
