import type { Metadata } from 'next'
import RetroIndex from '@/app/retroanalysis/RetroIndex'
import { retroMetadata } from '@/app/retroanalysis/metadata'
import RetroJsonLd from '@/app/retroanalysis/RetroJsonLd'

type Props = { params: Promise<{ locale: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return retroMetadata('retroIndex', '/retroanalysis', (await params).locale)
}

export default async function LocaleRetroanalysisPage({ params }: Props) {
  const { locale } = await params
  return (
    <>
      <RetroJsonLd namespace="retroIndex" path="/retroanalysis" locale={locale} />
      <RetroIndex />
    </>
  )
}
