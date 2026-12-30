import { createLogger } from '@/lib/logger'
import dns from 'dns'
import net from 'net'
import util from 'util'

const log = createLogger('scraper')
const resolve4 = util.promisify(dns.resolve4)
const resolve6 = util.promisify(dns.resolve6)

// Ranges a server-side fetch must never reach. Two lists, one per family: an
// IPv6 rule in Node's BlockList also matches IPv4 addresses through their
// mapped form (a `::ffff:0:0/96` rule blocks 8.8.8.8), so the families are
// never mixed in one list.
const BLOCKED_V4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. the cloud metadata server
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
]
const BLOCKED_V6: ReadonlyArray<[string, number]> = [
  ['::', 96], // unspecified (connects to this host), loopback ::1, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped, in any spelling (::ffff:127.0.0.1 = ::ffff:7f00:1)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique-local, the IPv6 RFC 1918
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
]

function blockList(family: 'ipv4' | 'ipv6', ranges: ReadonlyArray<[string, number]>): net.BlockList {
  const list = new net.BlockList()
  for (const [address, prefix] of ranges) list.addSubnet(address, prefix, family)
  return list
}
const blockedV4 = blockList('ipv4', BLOCKED_V4)
const blockedV6 = blockList('ipv6', BLOCKED_V6)

/**
 * True when `ip` is an IP literal in a private, local or reserved range.
 * Anything that isn't an IP literal (a hostname) returns false: resolve it and
 * check the addresses. Accepts the bracketed form `URL.hostname` gives IPv6
 * literals (`new URL('https://[::1]/').hostname === '[::1]'`, daatan#1317).
 */
export function isPrivateIP(ip: string): boolean {
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1)
  }
  switch (net.isIP(ip)) {
    case 4:
      return blockedV4.check(ip, 'ipv4')
    case 6:
      return blockedV6.check(ip, 'ipv6')
    default:
      return false
  }
}

/**
 * Validate that a URL is https and resolves only to public IPs. Throws on
 * violation. Called for the initial URL AND every redirect hop.
 */
async function assertSafeUrl(rawUrl: string): Promise<void> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new Error('Invalid URL format')
  }

  // SSRF Protection 1: Enforce HTTPS
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTPS URLs are allowed')
  }

  // SSRF Protection 2: reject internal hosts, then resolve and check the IPs.
  // A trailing dot is the same host (`localhost.`), and `*.localhost` is
  // loopback by definition (RFC 6761).
  const host = parsedUrl.hostname.toLowerCase().replace(/\.$/, '')
  if (isPrivateIP(host) || host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('Fetching internal or private IPs is forbidden')
  }
  // A public IP literal has nothing to resolve.
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) return
  // Check both A and AAAA records: a domain with no A record but a private
  // AAAA record (e.g. pointing at ::1 or an fc00::/7 address) would otherwise
  // pass this check (resolve4 fails, swallowed below as a genuine DNS miss)
  // and then fetch() — which does support IPv6 — would connect via the
  // unchecked AAAA record anyway.
  let resolved = 0
  for (const resolver of [resolve4, resolve6]) {
    try {
      const ips = await resolver(parsedUrl.hostname)
      resolved += ips.length
      for (const ip of ips) {
        if (isPrivateIP(ip)) {
          throw new Error('Resolved domain points to a private/internal IP')
        }
      }
    } catch (dnsErr) {
      // Our own violation bubbles up; a genuine DNS-resolution failure (no
      // record of this type) is left for fetch() to surface as a network
      // error, or is caught by the other resolver's iteration.
      if (dnsErr instanceof Error && dnsErr.message.includes('Resolved domain')) {
        throw dnsErr
      }
    }
  }
  // No A or AAAA record in DNS. fetch() would still try the system resolver,
  // which also reads /etc/hosts (the container's own name, `localhost.`), so a
  // name DNS doesn't know is refused rather than handed to it unchecked.
  if (resolved === 0) {
    throw new Error('Could not resolve the host')
  }
}

/** A public HTTPS page's HTML. Throws on a refused address, a non-2xx status or an abort. */
export async function fetchHtml(url: string, signal?: AbortSignal): Promise<string> {
  // Re-validate the initial URL and every redirect hop: default fetch follows
  // redirects, so a validated public host could 30x-redirect to an internal
  // one (e.g. 169.254.169.254). redirect:'manual' + per-hop assertSafeUrl
  // closes that bypass.
  let currentUrl = url
  let response: Response | undefined
  for (let hop = 0; hop < 5; hop++) {
    await assertSafeUrl(currentUrl)
    response = await fetch(currentUrl, {
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
      },
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) break
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }
    break
  }

  if (!response || !response.ok) {
    throw new Error(`Failed to fetch URL: ${response?.statusText ?? 'too many redirects'}`)
  }

  return response.text()
}

export async function fetchUrlContent(url: string): Promise<string> {
  try {
    const html = await fetchHtml(url)

    // Simple HTML to text extraction
    // Remove scripts and styles
    let text = html.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gmi, '')
    text = text.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gmi, '')

    // Remove HTML tags
    text = text.replace(/<[^>]+>/g, ' ')

    // Normalize whitespace
    text = text.replace(/\s+/g, ' ').trim()

    // Limit text length to avoid token limits (e.g., first 10k characters)
    return text.substring(0, 10000)
  } catch (error) {
    log.error({ err: error, url }, 'Scraper error')
    throw error
  }
}
