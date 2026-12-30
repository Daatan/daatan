import { describe, it, expect } from 'vitest'
import { PROMPTS } from '../bedrock-prompts'

// daatan#2769: the draft rewrote clear claims into stiff ones and lost words like "again".
const PROMPT = PROMPTS['express-prediction']
const rule = PROMPT.split('\n').find((l) => l.startsWith('1e.')) ?? ''

describe('express-prediction: rule 1e — the author\'s wording', () => {
  it('keeps the words that carry meaning', () => {
    expect(rule).toMatch(/Keep every word that carries meaning, including small ones like "again"/)
  })

  it('sends definitions and thresholds to the resolution rules', () => {
    expect(rule).toMatch(/do not add qualifiers, definitions, thresholds or descriptions to the claim: they belong in the resolution rules/)
  })

  it('adds no deadline to an event that already says when', () => {
    expect(rule).toMatch(/Add a deadline only when the sentence does not say when/)
  })

  it('has no other rule asking for the longer phrasing', () => {
    expect(PROMPT).not.toMatch(/even if it's longer/)
    expect(PROMPT).not.toMatch(/Formal claim statement/)
  })
})
