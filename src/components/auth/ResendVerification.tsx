'use client'

import { useState } from 'react'
import { Mail, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useTranslations } from 'next-intl'

/** "Send the link again". Without an `email` it asks for one. */
export function ResendVerification({ email }: { email?: string }) {
  const t = useTranslations('auth.verifyEmail')
  const [typed, setTyped] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [outcome, setOutcome] = useState<'sent' | 'tooMany' | 'failed' | null>(null)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsLoading(true)
    setOutcome(null)
    try {
      const res = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email ?? typed }),
      })
      setOutcome(res.ok ? 'sent' : res.status === 429 ? 'tooMany' : 'failed')
    } catch {
      setOutcome('failed')
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      {!email && (
        <input
          type="email"
          required
          aria-label={t('emailLabel')}
          placeholder={t('emailLabel')}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          className="w-full px-4 py-2.5 bg-navy-800 border border-navy-600 rounded-xl text-white placeholder-gray-500 focus:outline-hidden focus:ring-2 focus:ring-blue-500/50"
        />
      )}
      <Button
        type="submit"
        variant="outline"
        className="w-full py-3 border-navy-600 hover:bg-navy-800 text-text-secondary"
        disabled={isLoading}
        leftIcon={isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Mail className="w-5 h-5" />}
      >
        {t('resend')}
      </Button>
      {outcome && (
        <p role="status" className="text-sm text-gray-400 text-center">{t(outcome)}</p>
      )}
    </form>
  )
}
