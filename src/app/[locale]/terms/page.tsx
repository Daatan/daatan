import { BookOpen } from 'lucide-react'
import LegalPage from '@/components/LegalPage'
import TermsContentHe from '@/components/legal/translations/TermsContent.he'
import TermsContentRu from '@/components/legal/translations/TermsContent.ru'
import TermsContentEo from '@/components/legal/translations/TermsContent.eo'
import { getTranslations } from 'next-intl/server'
import { getAppUrl } from '@/lib/branding'
import { isRtl, type Locale } from '@/i18n/config'

// The [locale] layout rejects every segment but these three.
const BODIES = { he: TermsContentHe, ru: TermsContentRu, eo: TermsContentEo }

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'footer' })
  const appUrl = getAppUrl()
  return {
    title: t('terms'),
    alternates: {
      canonical: `${appUrl}/${locale}/terms`,
      languages: {
        'x-default': `${appUrl}/terms`,
        en: `${appUrl}/terms`,
        he: `${appUrl}/he/terms`,
        ru: `${appUrl}/ru/terms`,
      },
    },
  }
}

export default async function TermsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'footer' })
  const Body = BODIES[locale as keyof typeof BODIES]

  return (
    <div dir={isRtl(locale as Locale) ? 'rtl' : 'ltr'} lang={locale}>
      <LegalPage title={t('terms')} Icon={BookOpen}>
        <Body />
      </LegalPage>
    </div>
  )
}
