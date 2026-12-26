import { Shield } from 'lucide-react'
import LegalPage from '@/components/LegalPage'
import PrivacyContentHe from '@/components/legal/translations/PrivacyContent.he'
import PrivacyContentRu from '@/components/legal/translations/PrivacyContent.ru'
import PrivacyContentEo from '@/components/legal/translations/PrivacyContent.eo'
import { getTranslations } from 'next-intl/server'
import { getAppUrl } from '@/lib/branding'
import { isRtl, type Locale } from '@/i18n/config'

// The [locale] layout rejects every segment but these three.
const BODIES = { he: PrivacyContentHe, ru: PrivacyContentRu, eo: PrivacyContentEo }

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'footer' })
  const appUrl = getAppUrl()
  return {
    title: t('privacy'),
    alternates: {
      canonical: `${appUrl}/${locale}/privacy`,
      languages: {
        'x-default': `${appUrl}/privacy`,
        en: `${appUrl}/privacy`,
        he: `${appUrl}/he/privacy`,
        ru: `${appUrl}/ru/privacy`,
      },
    },
  }
}

export default async function PrivacyPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'footer' })
  const Body = BODIES[locale as keyof typeof BODIES]

  return (
    <div dir={isRtl(locale as Locale) ? 'rtl' : 'ltr'} lang={locale}>
      <LegalPage title={t('privacy')} Icon={Shield}>
        <Body />
      </LegalPage>
    </div>
  )
}
