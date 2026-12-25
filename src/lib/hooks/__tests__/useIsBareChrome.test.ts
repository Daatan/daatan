import { renderHook } from '@testing-library/react'
import * as navigation from 'next/navigation'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useIsBareChrome } from '../useIsBareChrome'

const isBare = (pathname: string, segments: string[]) => {
  vi.spyOn(navigation, 'usePathname').mockReturnValue(pathname)
  vi.spyOn(navigation, 'useSelectedLayoutSegments').mockReturnValue(segments)
  return renderHook(useIsBareChrome).result.current
}

describe('useIsBareChrome', () => {
  afterEach(() => vi.restoreAllMocks())

  it('is bare when the landing page is served at the root by a rewrite (daatan#2334)', () => {
    expect(isBare('/', ['home'])).toBe(true)
    expect(isBare('/he', ['he', 'home'])).toBe(true)
  })

  it('keeps the chrome on the feed at the root', () => {
    expect(isBare('/', [])).toBe(false)
    expect(isBare('/he', ['he'])).toBe(false)
  })

  it('is still bare by URL alone', () => {
    expect(isBare('/auth/signin', ['auth', 'signin'])).toBe(true)
  })
})
