/**
 * Hosts a Web Push subscription endpoint may point at: the browsers' own push
 * services. The server POSTs every notification to the stored endpoint, so an
 * endpoint anywhere else would let a signed-in user aim those POSTs at any
 * address, internal ones included.
 *
 * - Chrome, Opera, Samsung Internet and other Chromium browsers: Firebase Cloud
 *   Messaging (`fcm.googleapis.com`; `android.googleapis.com` is its old GCM name).
 * - Firefox: `updates.push.services.mozilla.com`.
 * - Safari: any subdomain of `push.apple.com` (Apple's Web Push docs).
 * - Edge on Windows: any subdomain of `notify.windows.com` (WNS).
 *
 * A browser on a service missing here can't turn notifications on: the
 * subscribe call answers 400, and the toggle stays off.
 */
const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'android.googleapis.com'])
const PARENT_DOMAINS = ['push.services.mozilla.com', 'push.apple.com', 'notify.windows.com']

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const host = url.hostname.replace(/\.$/, '')
  return EXACT_HOSTS.has(host) || PARENT_DOMAINS.some((parent) => host.endsWith(`.${parent}`))
}

/** The endpoint's host, for a log line. */
export function pushEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname
  } catch {
    return '(not a URL)'
  }
}
