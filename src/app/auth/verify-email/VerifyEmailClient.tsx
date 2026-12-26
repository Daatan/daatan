'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react'
import { BrandLogo } from '@/components/BrandLogo'
import { Button } from '@/components/ui/Button'
import { ResendVerification } from '@/components/auth/ResendVerification'
import { useTranslations } from 'next-intl'

export default function VerifyEmailClient() {
  const t = useTranslations('auth.verifyEmail')
  const searchParams = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const email = searchParams.get('email') ?? ''

  const [isLoading, setIsLoading] = useState(false)
  const [state, setState] = useState<'ready' | 'confirmed' | 'invalid' | 'failed'>(
    token && email ? 'ready' : 'invalid',
  )

  const confirm = async () => {
    setIsLoading(true)
    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, token }),
      })
      setState(res.ok ? 'confirmed' : res.status === 400 ? 'invalid' : 'failed')
    } catch {
      setState('failed')
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-navy-800 flex flex-col items-center justify-center p-4">
      <div className="max-w-md w-full bg-navy-700 rounded-2xl shadow-xs border border-navy-600 p-8 space-y-6">
        <div className="flex flex-col items-center text-center">
          <Link href="/">
            <BrandLogo fallbackSrc="/logo-icon.svg" width={64} height={64} className="mb-4" />
          </Link>
          <h1 className="text-2xl font-bold text-white">{t('title')}</h1>
        </div>

        {(state === 'ready' || state === 'failed') && (
          <>
            <p className="text-gray-400 text-sm text-center break-words">{t('confirmPrompt', { email })}</p>
            {state === 'failed' && (
              <p role="alert" className="text-red-400 text-sm text-center">{t('failed')}</p>
            )}
            <Button
              className="w-full py-3"
              onClick={confirm}
              disabled={isLoading}
              leftIcon={isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <CheckCircle2 className="w-5 h-5" />}
            >
              {t('confirm')}
            </Button>
          </>
        )}

        {state === 'confirmed' && (
          <p role="status" className="text-white text-center">{t('confirmed')}</p>
        )}

        {state === 'invalid' && (
          <>
            <div className="bg-red-900/20 border border-red-800/40 text-red-400 px-4 py-3 rounded-lg text-sm flex items-start gap-3">
              <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
              <p>{t('invalidLink')}</p>
            </div>
            <ResendVerification email={email || undefined} />
          </>
        )}

        <p className="text-center text-sm">
          <Link href="/auth/signin" className="text-blue-400 hover:text-blue-300 font-medium">
            {t('signIn')}
          </Link>
        </p>
      </div>
    </div>
  )
}
