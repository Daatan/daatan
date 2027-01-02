// The feed URL last shown in this tab, filters included, for "Back to Forecasts" (daatan#2778).
// The App Router's history state doesn't say whether the previous entry is ours.
const KEY = 'daatan:last-feed-url'

export function rememberFeedUrl(url: string): void {
  try {
    sessionStorage.setItem(KEY, url)
  } catch {
    // Storage unavailable: the back button opens the default feed.
  }
}

export function lastFeedUrl(): string {
  try {
    return sessionStorage.getItem(KEY) ?? '/'
  } catch {
    return '/'
  }
}
