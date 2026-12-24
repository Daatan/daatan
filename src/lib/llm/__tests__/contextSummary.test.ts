import { describe, expect, it } from 'vitest'
import { buildContextPrompt, usableSummary } from '../contextSummary'

const article = { title: 'Talks resume', source: 'Reuters', publishedDate: '2026-12-20', snippet: 'Envoys met in Doha.' }

describe('buildContextPrompt', () => {
  it('puts the claim, the year and every article with its snippet into the prompt', async () => {
    const prompt = await buildContextPrompt('A deal is signed', null, [article, { title: 'Second', snippet: 'Text two.' }], 2026)
    expect(prompt).toContain('A deal is signed')
    expect(prompt).toContain('Current year: 2026')
    expect(prompt).toContain('[Article 1]\nTitle: Talks resume\nSource: Reuters\nPublished: 2026-12-20\nSnippet: Envoys met in Doha.')
    expect(prompt).toContain('[Article 2]\nTitle: Second\nSource: Unknown\nPublished: Unknown\nSnippet: Text two.')
    expect(prompt).not.toContain('Text now on the page')
    expect(prompt).not.toMatch(/\{\{/)
  })

  it('asks to update the text already on the page', async () => {
    const prompt = await buildContextPrompt('A deal is signed', 'Talks stalled in May.', [article], 2026)
    expect(prompt).toContain('Text now on the page:\n"Talks stalled in May."')
  })
})

describe('usableSummary', () => {
  it('keeps a real summary, trimmed', () => {
    expect(usableSummary(' Envoys met in Doha.\n')).toBe('Envoys met in Doha.')
  })
  it('drops the marker for a run that found nothing', () => {
    expect(usableSummary('NO_RELEVANT_FACTS')).toBe('')
  })
})
