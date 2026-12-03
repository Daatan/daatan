import RetroIndex from './RetroIndex'
import RetroJsonLd from './RetroJsonLd'

export default function RetroanalysisPage() {
  return (
    <>
      <RetroJsonLd namespace="retroIndex" path="/retroanalysis" />
      <RetroIndex />
    </>
  )
}
