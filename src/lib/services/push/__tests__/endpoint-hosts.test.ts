import { describe, it, expect } from 'vitest'
import { isAllowedPushEndpoint, pushEndpointHost } from '../endpoint-hosts'

describe('isAllowedPushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:APA91b',
    'https://fcm.googleapis.com/wp/abc',
    'https://android.googleapis.com/gcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
    'https://FCM.googleapis.com/fcm/send/abc',
  ])('accepts a browser push service: %s', (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true)
  })

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc', // not https
    'https://fcm.googleapis.com:8443/fcm/send/abc', // another port
    'https://user:pass@fcm.googleapis.com/fcm/send/abc', // credentials in the URL
    'https://fcm.googleapis.com@evil.example/fcm/send/abc', // the host is evil.example
    'https://fcm.googleapis.com.evil.example/fcm/send/abc', // a lookalike suffix
    'https://evil.example/fcm.googleapis.com/abc', // the name only in the path
    'https://evilnotify.windows.com/w/', // no dot boundary before the parent
    'https://push.apple.com.evil.example/', // a lookalike suffix
    'https://googleapis.com/fcm/send/abc', // the parent of an exact host
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/',
    'https://localhost/',
    'https://push.example.com/endpoint/abc',
    'not-a-url',
  ])('refuses: %s', (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false)
  })
})

describe('pushEndpointHost', () => {
  it('returns only the host', () => {
    expect(pushEndpointHost('https://fcm.googleapis.com/fcm/send/secret-token')).toBe('fcm.googleapis.com')
    expect(pushEndpointHost('nope')).toBe('(not a URL)')
  })
})
