import { JsonLd } from '@/components/JsonLd'
import type { RetroPath } from './links'
import { retroJsonLd, type RetroNamespace } from './metadata'

/** Article/CollectionPage + BreadcrumbList for a retro page; place it before the report body. */
export default async function RetroJsonLd({ namespace, path, locale }: { namespace: RetroNamespace; path: RetroPath; locale?: string }) {
  const data = await retroJsonLd(namespace, path, locale)
  return (
    <>
      {data.map((d, i) => (
        <JsonLd key={i} data={d} />
      ))}
    </>
  )
}
