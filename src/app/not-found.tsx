'use client'

import { Home } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/Button'

// A client component on purpose: /he/<missing> also lands here, and the root layout's
// provider carries the URL locale's messages, while a server-side lookup would follow
// the cookie / Accept-Language and render English under Hebrew chrome (#2371).
export default function NotFound() {
  const t = useTranslations('notFound')
  const tRoot = useTranslations()
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] text-center px-4">
      <h1 className="text-6xl font-bold text-gray-200 mb-4">404</h1>
      <h2 className="text-2xl font-semibold text-white mb-2">{t('pageTitle')}</h2>
      <p className="text-gray-500 mb-8 max-w-md">{t('pageDescription')}</p>
      <Button
        href="/"
        size="lg"
        leftIcon={<Home className="w-5 h-5" />}
      >
        {tRoot('backToFeed')}
      </Button>
    </div>
  )
}
