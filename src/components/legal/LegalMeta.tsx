import { LEGAL_LAST_UPDATED } from './version'

export default function LegalMeta({ label = 'Last updated' }: { label?: string }) {
  return (
    <p className="text-sm text-text-secondary/80">
      {label}: <time dateTime={LEGAL_LAST_UPDATED}>{LEGAL_LAST_UPDATED}</time>
    </p>
  )
}
