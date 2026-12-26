import { tagMetadata, TagPageView, type TagPageProps } from './tag-page'

export function generateMetadata(props: TagPageProps) {
  return tagMetadata(props, 'en')
}

export default function TagPage(props: TagPageProps) {
  return TagPageView(props, 'en')
}
