import { Suspense } from 'react'
import VerifyEmailClient from './VerifyEmailClient'

// The <Suspense> boundary is required by useSearchParams() in the client component.
export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-navy-800" />}>
      <VerifyEmailClient />
    </Suspense>
  )
}
