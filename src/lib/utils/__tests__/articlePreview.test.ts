import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchHtml = vi.hoisted(() => vi.fn())
vi.mock('../scraper', async importOriginal => ({ ...(await importOriginal<typeof import('../scraper')>()), fetchHtml }))

import { extractTitle, previewArticle } from '../articlePreview'

describe('extractTitle', () => {
  it.each([
    ['og:title before <title>', '<title>Site | x</title><meta property="og:title" content="Robotaxi rules">', 'Robotaxi rules'],
    ['content before property, single quotes', `<meta content='He said "yes"' property='og:title'>`, 'He said "yes"'],
    ['<title> when og:title is empty', '<meta property="og:title" content=""><title data-x="1">\n Plain  title </title>', 'Plain title'],
    ['entities', '<title>A &amp; B &#8211; it&#x27;s &quot;on&quot; &unknown;</title>', 'A & B – it\'s "on" &unknown;'],
    ['Hebrew', '<title>מוניות ללא נהג</title>', 'מוניות ללא נהג'],
  ])('reads %s', (_label, html, title) => expect(extractTitle(html)).toBe(title))

  it.each([['no title', '<p>x</p>'], ['a wrongly decoded page', '<title>\uFFFD\uFFFD</title>'], ['an entity out of range', '<title> </title>']])(
    'is null for %s', (_label, html) => expect(extractTitle(html)).toBeNull())
})

describe('previewArticle', () => {
  beforeEach(() => { fetchHtml.mockReset() })
  const url = 'https://www.globes.co.il/a'

  it('takes the headline and description from the page', async () => {
    fetchHtml.mockResolvedValue('<title>T</title><meta name="og:description" content="Rules for driverless taxis"><body>Menu</body>')
    expect(await previewArticle(url)).toEqual({ url, title: 'T', snippet: 'Rules for driverless taxis', source: 'globes.co.il' })
  })

  it('takes the page text when the description is a placeholder', async () => {
    fetchHtml.mockResolvedValue('<title>T</title><meta property="og:description" content="&amp;nbsp;"><script>x()</script><p>Body text</p>')
    expect((await previewArticle(url)).snippet).toBe('T Body text')
  })

  it('keeps the link under the site name when the page cannot be read', async () => {
    fetchHtml.mockRejectedValue(new Error('403'))
    expect(await previewArticle(url)).toEqual({ url, title: 'globes.co.il', snippet: '', source: 'globes.co.il' })
  })
})
