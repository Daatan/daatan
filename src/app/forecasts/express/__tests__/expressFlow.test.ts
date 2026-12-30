import { describe, it, expect } from 'vitest'
import type { MarketMatch } from '@/components/forecasts/MarketSuggestionCard'
import {
  expressFlowReducer, initExpressFlow, stepOf, reviewDraft, publishBlock, applyEdit, editNeedsDefinednessRecheck,
  weakerRules, reviewDisplay, type ExpressFlowAction, type ExpressFlowState, type GeneratedPrediction,
} from '../expressFlow'

const draft: GeneratedPrediction = {
  claimText: 'Bitcoin will reach $100k by 2027',
  resolveByDatetime: '2027-12-31T23:59:59Z',
  detailsText: 'Context',
  tags: ['Crypto'],
  resolutionRules: 'Resolved by CoinMarketCap',
  outcomeType: 'BINARY',
  options: [],
  probabilitySuggestion: 0,
  probabilityReasoning: 'Unlikely',
  newsAnchor: null,
  additionalLinks: [],
}
const unclear = { verdict: 'unclear' as const, enforced: true, term: 'reach', question: 'Which reading?', options: ['A', 'B'] }
const match: MarketMatch = {
  externalMarketId: 'm1', provider: 'POLYMARKET', providerLabel: 'Polymarket',
  question: 'Will BTC hit $100k?', yesProbability: 40, url: 'https://polymarket.com/x', score: 90,
}

// Frozen inputs: a reducer that mutates its state throws here instead of passing.
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}
const run = (state: ExpressFlowState, ...actions: ExpressFlowAction[]) =>
  actions.reduce((s, a) => expressFlowReducer(deepFreeze(s), deepFreeze(a)), state)

const start = (input = 'Bitcoin 100k') => initExpressFlow(input)
const inReview = (generated: GeneratedPrediction = draft, input = 'Bitcoin 100k') =>
  run(start(input), { type: 'generateStarted', message: 'Checking…' }, { type: 'draftReady', generated, originalLang: null })
const editing = (generated: GeneratedPrediction = draft) => run(inReview(generated), { type: 'editStarted' })
const editFormOf = (s: ExpressFlowState) => (s.phase.kind === 'review' ? s.phase.editForm : undefined)

describe('news article (daatan#2768)', () => {
  const found = { url: 'https://a.com/1', title: 'Found', snippet: '' }
  const article = { url: 'https://b.com/2', title: 'Chosen', snippet: 's', source: 'b.com' }

  it('blocks Publish while the new article is read, then attaches it and nothing else changes', () => {
    const loading = run(inReview({ ...draft, newsAnchor: found }), { type: 'articleLookupStarted' })
    expect(publishBlock(loading)).toBe('article')
    expect(reviewDraft(loading)?.newsAnchor).toEqual(found)
    const done = run(loading, { type: 'articleReplaced', article })
    expect(publishBlock(done)).toBeNull()
    expect(reviewDraft(done)).toEqual({ ...draft, newsAnchor: article })
  })

  it('keeps the old article when the lookup fails, and drops it on remove', () => {
    const failed = run(inReview({ ...draft, newsAnchor: found }), { type: 'articleLookupStarted' }, { type: 'articleLookupFailed' })
    expect(publishBlock(failed)).toBeNull()
    expect(reviewDraft(failed)?.newsAnchor).toEqual(found)
    expect(reviewDraft(run(failed, { type: 'articleRemoved' }))?.newsAnchor).toBeNull()
  })

  it('a saved edit keeps an article that arrived while editing', () => {
    const s = run(inReview({ ...draft, newsAnchor: found }), { type: 'articleLookupStarted' }, { type: 'editStarted' },
      { type: 'articleReplaced', article }, { type: 'editSaved' })
    expect(reviewDraft(s)?.newsAnchor).toEqual(article)
  })

  it.each<ExpressFlowAction>([{ type: 'startedOver' }, { type: 'generateStarted', message: 'm' }])('$type forgets a running lookup', action => {
    expect(run(inReview(), { type: 'articleLookupStarted' }, action).isReplacingArticle).toBe(false)
  })
})

describe('expressFlowReducer', () => {
  it('starts on the input step with the initial input and nothing in flight', () => {
    const s = start('hello world')
    expect(s.phase).toEqual({ kind: 'input' })
    expect(stepOf(s.phase)).toBe('input')
    expect(s).toMatchObject({ userInput: 'hello world', skipSources: false, error: '', isGuessing: false, isRechecking: false, isPublishing: false })
  })

  it('input, skip-sources and error changes leave the phase alone', () => {
    const s = run(inReview(), { type: 'inputChanged', value: 'x' }, { type: 'skipSourcesChanged', value: true }, { type: 'errorShown', message: 'bad' })
    expect(s).toMatchObject({ userInput: 'x', skipSources: true, error: 'bad' })
    expect(s.phase.kind).toBe('review')
  })

  describe('generating', () => {
    it('generateStarted clears the error and opens a fresh run at row 1, from any phase', () => {
      for (const from of [start(), inReview(), run(start(), { type: 'generateFailed', message: 'x' })]) {
        const s = run({ ...from, error: 'old' }, { type: 'generateStarted', message: 'Checking…' })
        expect(s.error).toBe('')
        expect(s.phase).toEqual({
          kind: 'generating', stage: 'checking', progress: 1, message: 'Checking…', articlesFound: 0, sourcesSummary: '', preview: null,
        })
      }
    })

    it.each<[ExpressFlowAction, string, number]>([
      [{ type: 'streamProgress', stage: 'checking', message: 'm' }, 'checking', 1],
      [{ type: 'streamProgress', stage: 'searching', message: 'm' }, 'searching', 2],
      [{ type: 'streamProgress', stage: 'found_articles', message: 'm', count: 4, sources: 'A, B' }, 'analyzing', 3],
      [{ type: 'streamProgress', stage: 'analyzing', message: 'm' }, 'analyzing', 4],
      [{ type: 'streamProgress', stage: 'prediction_formed', message: 'm', preview: null }, 'generating', 5],
    ])('%o → stage %s, stepper row %i', (action, stage, row) => {
      const s = run(start(), { type: 'generateStarted', message: 'Checking…' }, action)
      expect(s.phase).toMatchObject({ kind: 'generating', stage, progress: row, message: 'm' })
      expect(stepOf(s.phase)).toBe(stage)
    })

    it('found_articles records the count and sources; the preview survives a later event without one', () => {
      const preview = { claim: 'BTC 100k', resolveBy: '2027-12-31' }
      const s = run(start(),
        { type: 'generateStarted', message: 'Checking…' },
        { type: 'streamProgress', stage: 'found_articles', message: 'Found 4', count: 4, sources: 'A, B' },
        { type: 'streamProgress', stage: 'prediction_formed', message: 'Drafted', preview },
        { type: 'streamProgress', stage: 'prediction_formed', message: 'Drafted again', preview: null },
      )
      expect(s.phase).toMatchObject({ articlesFound: 4, sourcesSummary: 'A, B', preview, message: 'Drafted again' })
    })

    it('finalizing moves the row to 5 without changing the stage, and does nothing outside a run', () => {
      const s = run(start(),
        { type: 'generateStarted', message: 'Checking…' },
        { type: 'streamProgress', stage: 'analyzing', message: 'm' },
        { type: 'streamProgress', stage: 'finalizing', message: 'Finalizing' },
      )
      expect(s.phase).toMatchObject({ stage: 'analyzing', progress: 5, message: 'Finalizing' })
      const review = inReview()
      expect(run(review, { type: 'streamProgress', stage: 'finalizing', message: 'x' })).toBe(review)
    })

    // Unreachable today: the server closes the stream after complete/error.
    it('a stage event outside a run opens a fresh one, as the old setStep did', () => {
      const s = run(inReview(), { type: 'streamProgress', stage: 'searching', message: 'm' })
      expect(s.phase).toEqual({
        kind: 'generating', stage: 'searching', progress: 2, message: 'm', articlesFound: 0, sourcesSummary: '', preview: null,
      })
    })

    it('draftReady opens the review, not in edit mode, with the author\'s language', () => {
      const s = run(start(), { type: 'generateStarted', message: 'm' }, { type: 'draftReady', generated: draft, originalLang: 'he' })
      expect(s.phase).toEqual({ kind: 'review', generated: draft, editForm: null, originalLang: 'he' })
      expect(reviewDraft(s)).toBe(draft)
    })
  })

  describe('error step', () => {
    const details = { searchedFor: 'btc', isUrl: false, isNonLatin: true }

    it('generateFailed shows the message, with the no-articles details when given', () => {
      const s = run(start(), { type: 'generateStarted', message: 'm' }, { type: 'generateFailed', message: 'Nothing found', noArticles: details })
      expect(s.error).toBe('Nothing found')
      expect(s.phase).toEqual({ kind: 'error', noArticles: details })
      expect(run(start(), { type: 'generateFailed', message: 'x' }).phase).toEqual({ kind: 'error', noArticles: null })
    })

    it('a second failure without details keeps the details already shown', () => {
      const s = run(start(), { type: 'generateFailed', message: 'a', noArticles: details }, { type: 'generateFailed', message: 'b' })
      expect(s.phase).toEqual({ kind: 'error', noArticles: details })
    })

    it('Create without sources turns skipSources on and clears the error and details', () => {
      const s = run(start(), { type: 'generateFailed', message: 'Nothing found', noArticles: details }, { type: 'skipSourcesRetry' })
      expect(s).toMatchObject({ skipSources: true, error: '', phase: { kind: 'error', noArticles: null } })
    })
  })

  describe('Start over', () => {
    const busy = (): ExpressFlowState => ({
      ...editing({ ...draft, definedness: unclear }),
      skipSources: true,
      error: 'old',
      marketSuggestion: match,
      definednessRechecked: true,
      isGuessing: true,
      isRechecking: true,
      isPublishing: true,
    })

    it('returns to the input step and clears the draft, error, suggestion, re-check and guess', () => {
      const s = run(busy(), { type: 'startedOver' })
      expect(s.phase).toEqual({ kind: 'input' })
      expect(s).toMatchObject({ error: '', marketSuggestion: null, definednessRechecked: false, isGuessing: false })
    })

    it('keeps the typed input, the skip-sources choice, and the re-check and publish flags', () => {
      const s = run(busy(), { type: 'startedOver' })
      expect(s).toMatchObject({ userInput: 'Bitcoin 100k', skipSources: true, isRechecking: true, isPublishing: true })
    })
  })

  describe('editing', () => {
    it('Edit copies the shown draft; changes go to the copy only', () => {
      const s = run(inReview(), { type: 'editStarted' }, { type: 'editChanged', patch: { claimText: 'New claim', tags: ['A', 'B'] } })
      expect(editFormOf(s)).toMatchObject({ claimText: 'New claim', tags: ['A', 'B'] })
      expect(reviewDraft(s)).toBe(draft)
    })

    it('changes outside edit mode, and edit actions outside the review, do nothing', () => {
      const review = inReview()
      expect(run(review, { type: 'editChanged', patch: { claimText: 'x' } })).toEqual(review)
      const input = start()
      for (const type of ['editStarted', 'editCancelled', 'editSaved'] as const) {
        expect(run(input, { type })).toBe(input)
      }
    })

    it('Cancel drops the copy and keeps the shown draft', () => {
      const s = run(editing(), { type: 'editChanged', patch: { claimText: 'x' } }, { type: 'editCancelled' })
      expect(editFormOf(s)).toBeNull()
      expect(reviewDraft(s)).toBe(draft)
    })

    it('Save applies the edit and leaves edit mode', () => {
      const s = run(editing(), { type: 'editChanged', patch: { detailsText: 'More context' } }, { type: 'editSaved' })
      expect(editFormOf(s)).toBeNull()
      expect(reviewDraft(s)?.detailsText).toBe('More context')
    })

    it('applyEdit takes only the form\'s fields from the edit; the rest comes from the draft as it is now', () => {
      const now: GeneratedPrediction = { ...draft, probabilitySuggestion: 42, probabilityReasoning: 'Fresh', definedness: null }
      const staleCopy: GeneratedPrediction = {
        ...draft, probabilitySuggestion: null, probabilityReasoning: '', definedness: unclear,
        detailsText: 'Edited', tags: ['Edited'], resolveByDatetime: '2027-06-30T23:59:59Z',
      }
      expect(applyEdit(now, staleCopy)).toMatchObject({
        probabilitySuggestion: 42, probabilityReasoning: 'Fresh', definedness: null,
        detailsText: 'Edited', tags: ['Edited'], resolveByDatetime: '2027-06-30T23:59:59Z',
      })
    })
  })

  describe('#1784: an edited claim drops the stale estimate', () => {
    it('Save after a claim change clears the suggestion, so publish sends no confidence', () => {
      const s = run(editing(), { type: 'editChanged', patch: { claimText: 'At least 4 of the seven' } }, { type: 'editSaved' })
      expect(reviewDraft(s)).toMatchObject({ claimText: 'At least 4 of the seven', probabilitySuggestion: null, probabilityReasoning: '' })
    })

    it('a 0% estimate survives a save that leaves the claim unchanged', () => {
      const s = run(editing(), { type: 'editChanged', patch: { resolutionRules: 'Other rules' } }, { type: 'editSaved' })
      expect(reviewDraft(s)).toMatchObject({ probabilitySuggestion: 0, probabilityReasoning: 'Unlikely' })
    })

    it('applyEdit drops the rules-direction verdict when the claim or rules change, and keeps it otherwise', () => {
      const g = { ...draft, rulesDirection: { direction: 'inverted' } }
      expect(applyEdit(g, { ...g, claimText: 'x' }).rulesDirection).toBeNull()
      expect(applyEdit(g, { ...g, resolutionRules: 'x' }).rulesDirection).toBeNull()
      expect(applyEdit(g, { ...g, detailsText: 'x' }).rulesDirection).toEqual({ direction: 'inverted' })
    })

    it('applyEdit treats a hand-set date as explicit and no longer the looked-up one', () => {
      const g: GeneratedPrediction = {
        ...draft, dateBasis: 'assumed',
        groundedDate: { fired: true, status: 'found', event: 'Summit', date: '2027-12-31', sourceUrl: '', adopted: true },
      }
      const moved = applyEdit(g, { ...g, resolveByDatetime: '2027-06-30T23:59:59Z' })
      expect(moved).toMatchObject({ dateBasis: 'explicit_in_claim', groundedDate: undefined })
      expect(applyEdit(g, { ...g })).toMatchObject({ dateBasis: 'assumed', groundedDate: g.groundedDate })
    })

    it('#2586: applyEdit drops the assumed-year notice once the author moves the date', () => {
      const g: GeneratedPrediction = { ...draft, assumedYear: { month: 5, otherYear: 2028 } }
      expect(applyEdit(g, { ...g, resolveByDatetime: '2028-06-30T23:59:59Z' }).assumedYear).toBeNull()
      expect(applyEdit(g, { ...g, detailsText: 'More' }).assumedYear).toEqual(g.assumedYear)
    })

    it('applyEdit keeps a flagged year only while the claim or date still has it, and recomputes the claim/date mismatch', () => {
      const g = { ...draft, ungroundedYears: ['2027'], claimDeadlineMismatch: null }
      expect(applyEdit(g, { ...g, claimText: 'Bitcoin will reach $100k by 2026', resolveByDatetime: '2026-12-31T23:59:59Z' }).ungroundedYears).toEqual([])
      expect(applyEdit(g, { ...g, claimText: 'Bitcoin will reach $100k soon' }).ungroundedYears).toEqual(['2027'])
      expect(applyEdit(g, { ...g, claimText: 'Bitcoin will reach $100k by June 15, 2027' }).claimDeadlineMismatch).toBe('2027-06-15T23:59:59.999Z')
    })

    it('daatan#2734: applyEdit recomputes the rules/date mismatch', () => {
      const g = { ...draft, resolveByDatetime: '2099-12-31T23:59:59Z', rulesDeadlineMismatch: '2098-12-31T23:59:59.999Z' }
      expect(applyEdit(g, { ...g, resolutionRules: 'YES if it happens by December 31, 2099.' }).rulesDeadlineMismatch).toBeNull()
      expect(applyEdit(g, { ...g, resolutionRules: 'YES if it happens by June 15, 2098.' }).rulesDeadlineMismatch).toBe('2098-06-15T23:59:59.999Z')
    })
  })

  describe('#2166: claim definedness re-check', () => {
    const rechecked = (claimText: string, resolutionRules = draft.resolutionRules) =>
      ({ type: 'recheckFinished', claimText, resolutionRules, definedness: null }) as const

    // daatan#2427: the verdict used to land on whatever draft was under review.
    it('a re-check for a claim or rules the draft no longer has is dropped', () => {
      const s = run(inReview({ ...draft, definedness: unclear }), { type: 'recheckStarted' })
      for (const stale of [rechecked('Earlier claim'), rechecked(draft.claimText, 'Earlier rules')]) {
        const done = run(s, stale)
        expect(done.isRechecking).toBe(false)
        expect(reviewDraft(done)?.definedness).toEqual(unclear)
      }
    })

    it('Rewrite with AI gives a fresh re-check (#2427)', () => {
      const s = run({ ...inReview(), definednessRechecked: true }, { type: 'rewriteRequested', claimText: 'x' })
      expect(s.definednessRechecked).toBe(false)
    })

    it('a picked reading uses up the re-check and drops the market suggestion', () => {
      const s = run({ ...inReview({ ...draft, definedness: unclear }), marketSuggestion: match }, { type: 'definednessOptionPicked' })
      expect(s).toMatchObject({ definednessRechecked: true, marketSuggestion: null })
    })

    it('a hand edit of the claim or rules of an unclear draft is re-checked once', () => {
      const e = editing({ ...draft, definedness: unclear })
      const claimEdit = run(e, { type: 'editChanged', patch: { claimText: 'Clearer claim' } })
      expect(editNeedsDefinednessRecheck(claimEdit)).toBe(true)
      expect(editNeedsDefinednessRecheck(run(e, { type: 'editChanged', patch: { resolutionRules: 'Clearer rules' } }))).toBe(true)
      expect(editNeedsDefinednessRecheck(run(e, { type: 'editChanged', patch: { detailsText: 'x' } }))).toBe(false)

      const saved = run(claimEdit, { type: 'editSaved' })
      expect(saved.definednessRechecked).toBe(true)
      const again = run(saved, { type: 'editStarted' }, { type: 'editChanged', patch: { claimText: 'Another' } })
      expect(editNeedsDefinednessRecheck(again)).toBe(false)
    })

    it('a picked one-condition version is a fresh draft: the re-check stays for a blocking verdict (#2472)', () => {
      const compound = { ...unclear, enforced: false, fault: 'compound' }
      const s = run({ ...inReview({ ...draft, definedness: compound }), definednessRechecked: true }, { type: 'definednessOptionPicked' })
      expect(s.definednessRechecked).toBe(false)
    })

    it('an edit of a compound claim is re-checked without using up the re-check, even after it was used (#2472)', () => {
      const compound = { ...unclear, enforced: false, fault: 'compound' }
      const e = run(editing({ ...draft, definedness: compound }), { type: 'editChanged', patch: { claimText: 'One condition' } })
      expect(editNeedsDefinednessRecheck(e)).toBe(true)
      expect(run(e, { type: 'editSaved' }).definednessRechecked).toBe(false)
      const used = { ...e, definednessRechecked: true }
      expect(editNeedsDefinednessRecheck(used)).toBe(true)
      expect(run(used, { type: 'editSaved' }).definednessRechecked).toBe(true)
    })

    it('a compound verdict never blocks publishing (#2472)', () => {
      expect(publishBlock(inReview({ ...draft, definedness: { ...unclear, enforced: false, fault: 'compound' } }))).toBeNull()
    })

    it('a clear draft is never re-checked', () => {
      const e = run(editing({ ...draft, definedness: { ...unclear, verdict: 'ok' } }), { type: 'editChanged', patch: { claimText: 'x' } })
      expect(editNeedsDefinednessRecheck(e)).toBe(false)
      expect(run(e, { type: 'editSaved' }).definednessRechecked).toBe(false)
    })

    it('the re-check result lands on the draft under review and clears the flag', () => {
      const s = run(inReview({ ...draft, definedness: unclear }), { type: 'recheckStarted' })
      expect(s.isRechecking).toBe(true)
      const done = run(s, rechecked(draft.claimText))
      expect(done.isRechecking).toBe(false)
      expect(reviewDraft(done)?.definedness).toBeNull()
      expect(run(start(), { type: 'recheckStarted' }, rechecked(draft.claimText)).phase).toEqual({ kind: 'input' })
    })

    // daatan#2405: Save used to restore the snapshot Edit took, putting the old verdict back.
    it('a re-check that lands while the author edits again is kept by the Save', () => {
      const saved = run(editing({ ...draft, definedness: unclear }),
        { type: 'editChanged', patch: { claimText: 'Clearer claim' } },
        { type: 'editSaved' },
        { type: 'recheckStarted' },
      )
      const s = run(saved,
        { type: 'editStarted' },
        { type: 'editChanged', patch: { detailsText: 'More context' } },
        rechecked('Clearer claim'),
        { type: 'editSaved' },
      )
      expect(reviewDraft(s)).toMatchObject({ claimText: 'Clearer claim', detailsText: 'More context', definedness: null })
      expect(publishBlock(s)).toBeNull()
    })

    it('Publish is blocked by an enforced unclear claim until the re-check is used, and while it runs', () => {
      const blocked = inReview({ ...draft, definedness: unclear })
      expect(publishBlock(blocked)).toBe('choose')
      // The question comes first even while a guess runs: that click only leads to it (#2584).
      expect(publishBlock({ ...blocked, isGuessing: true })).toBe('choose')
      expect(publishBlock({ ...blocked, definednessRechecked: true })).toBeNull()
      expect(publishBlock(inReview({ ...draft, definedness: { ...unclear, enforced: false } }))).toBeNull()
      expect(publishBlock(run(inReview(), { type: 'recheckStarted' }))).toBe('rechecking')
    })

    it('Regenerate (definednessRecheckReset) gives a fresh re-check', () => {
      const s = run({ ...inReview(), definednessRechecked: true }, { type: 'definednessRecheckReset' })
      expect(s.definednessRechecked).toBe(false)
    })
  })

  describe('#1885: rules-strength hint', () => {
    const weaker = {
      verdict: 'weaker' as const,
      kind: 'announcement',
      yesTrigger: 'CoinMarketCap announces a $100k print',
      fixedRules: 'Resolved YES if CoinMarketCap shows a daily close above $100k',
    }
    const flagged = { ...draft, rulesStrength: weaker }

    it('shows the hint only on a weaker verdict that names an event', () => {
      expect(weakerRules(flagged)).toEqual({ yesTrigger: weaker.yesTrigger, fixedRules: weaker.fixedRules })
      expect(weakerRules({ ...draft, rulesStrength: { ...weaker, verdict: 'ok' } })).toBeNull()
      expect(weakerRules({ ...draft, rulesStrength: { ...weaker, verdict: 'error' } })).toBeNull()
      expect(weakerRules({ ...flagged, rulesStrength: { ...weaker, yesTrigger: '' } })).toBeNull()
      expect(weakerRules(draft)).toBeNull()
      expect(weakerRules(null)).toBeNull()
    })

    it('leaves the swap out when there is no rewrite, or it is the rules already shown', () => {
      expect(weakerRules({ ...flagged, rulesStrength: { ...weaker, fixedRules: '' } })?.fixedRules).toBe('')
      expect(weakerRules({ ...flagged, resolutionRules: weaker.fixedRules })?.fixedRules).toBe('')
    })

    it('gives way to the inverted-rules warning', () => {
      expect(weakerRules({ ...flagged, rulesDirection: { direction: 'inverted' } })).toBeNull()
    })

    it('never blocks Publish', () => {
      expect(publishBlock(inReview(flagged))).toBeNull()
    })

    it('the swap takes the stricter rules and drops both rules verdicts', () => {
      const s = run(inReview({ ...flagged, rulesDirection: { direction: 'consistent' } }), { type: 'stricterRulesApplied' })
      expect(reviewDraft(s)).toMatchObject({ resolutionRules: weaker.fixedRules, rulesStrength: null, rulesDirection: null })
      expect(weakerRules(reviewDraft(s))).toBeNull()
    })

    it('the swap does nothing without a rewrite', () => {
      const s = inReview({ ...flagged, rulesStrength: { ...weaker, fixedRules: '' } })
      expect(run(s, { type: 'stricterRulesApplied' })).toEqual(s)
    })

    it('applyEdit drops the verdict when the claim or rules change, and keeps it otherwise', () => {
      expect(applyEdit(flagged, { ...flagged, claimText: 'x' }).rulesStrength).toBeNull()
      expect(applyEdit(flagged, { ...flagged, resolutionRules: 'x' }).rulesStrength).toBeNull()
      expect(applyEdit(flagged, { ...flagged, detailsText: 'x' }).rulesStrength).toEqual(weaker)
    })

    describe('reviewDisplay', () => {
      const HE = { language: 'he', claimText: 'טענה', detailsText: 'הקשר', resolutionRules: 'כללים', options: [] }

      it('returns an English draft as is', () => {
        expect(reviewDisplay(flagged)).toBe(flagged)
      })

      it('shows the localized text and the translated hint', () => {
        const shown = reviewDisplay({ ...flagged, localized: { ...HE, rulesStrength: { yesTrigger: 'הכרזה', fixedRules: 'כללים מחמירים' } } })
        expect(shown).toMatchObject({ claimText: 'טענה', detailsText: 'הקשר', resolutionRules: 'כללים' })
        expect(weakerRules(shown)).toEqual({ yesTrigger: 'הכרזה', fixedRules: 'כללים מחמירים' })
      })

      it('an untranslated hint stays, in English, without the swap', () => {
        for (const rulesStrength of [null, undefined]) {
          const shown = reviewDisplay({ ...flagged, localized: { ...HE, rulesStrength } })
          expect(weakerRules(shown)).toEqual({ yesTrigger: weaker.yesTrigger, fixedRules: '' })
        }
      })
    })
  })

  describe('#2195: guess and publish in flight', () => {
    const guessed = (claimText = draft.claimText) =>
      ({ type: 'guessSucceeded', claimText, probability: 42, reasoning: 'Coin flip' }) as const

    it('Publish is disabled while a guess runs, and the guess lands on the draft', () => {
      const s = run(inReview({ ...draft, probabilitySuggestion: null }), { type: 'errorShown', message: 'old' }, { type: 'guessStarted' })
      expect(s).toMatchObject({ isGuessing: true, error: '' })
      expect(publishBlock(s)).toBe('guessing')
      const done = run(s, guessed(), { type: 'guessSettled' })
      expect(reviewDraft(done)).toMatchObject({ probabilitySuggestion: 42, probabilityReasoning: 'Coin flip' })
      expect(publishBlock(done)).toBeNull()
    })

    // daatan#2427: Publish used to wait for a guess the new draft would discard.
    it('a new run stops waiting for the guess', () => {
      const s = run(inReview(), { type: 'guessStarted' }, { type: 'generateStarted', message: 'm' }, { type: 'draftReady', generated: draft, originalLang: null })
      expect(s.isGuessing).toBe(false)
      expect(publishBlock(s)).toBeNull()
    })

    it('a guess that lands after a Save changed the claim is dropped (#1784)', () => {
      const s = run(inReview({ ...draft, probabilitySuggestion: null }),
        { type: 'guessStarted' },
        { type: 'editStarted' },
        { type: 'editChanged', patch: { claimText: 'At least 4 of the seven' } },
        { type: 'editSaved' },
        guessed(draft.claimText),
      )
      expect(reviewDraft(s)).toMatchObject({ claimText: 'At least 4 of the seven', probabilitySuggestion: null, probabilityReasoning: '' })
    })

    it('Start over clears the guess flag (the component aborts the request)', () => {
      expect(run(inReview(), { type: 'guessStarted' }, { type: 'startedOver' }).isGuessing).toBe(false)
    })

    // daatan#2405: Save used to restore the snapshot Edit took, dropping the guess.
    it('a guess that lands mid-edit is kept by a Save that leaves the claim unchanged, and dropped by one that changes it', () => {
      const s = run(editing({ ...draft, probabilitySuggestion: null }), { type: 'editChanged', patch: { detailsText: 'More context' } }, guessed())
      expect(reviewDraft(s)?.probabilitySuggestion).toBe(42)
      expect(reviewDraft(run(s, { type: 'editSaved' }))).toMatchObject({ detailsText: 'More context', probabilitySuggestion: 42 })
      const claimEdited = run(s, { type: 'editChanged', patch: { claimText: 'Another claim' } }, { type: 'editSaved' })
      expect(reviewDraft(claimEdited)).toMatchObject({ claimText: 'Another claim', probabilitySuggestion: null })
    })

    it('publish: started clears the error; a failure shows it and frees the buttons', () => {
      const s = run({ ...inReview(), error: 'old' }, { type: 'publishStarted' })
      expect(s).toMatchObject({ isPublishing: true, error: '' })
      expect(run(s, { type: 'publishFailed', message: 'Unauthorized' })).toMatchObject({ isPublishing: false, error: 'Unauthorized' })
    })

    it('showing /create again after a publish starts over from an empty input', () => {
      const published = run({ ...inReview(), marketSuggestion: match }, { type: 'publishStarted' })
      const s = run(published, { type: 'publishedPageShown' })
      expect(s.phase).toEqual({ kind: 'input' })
      expect(s).toMatchObject({ userInput: '', isPublishing: false, marketSuggestion: null, error: '' })
    })
  })

  describe('#2135: the edit-mode actions', () => {
    it('Save changes keeps the author\'s text exactly as typed', () => {
      const s = run(editing(), { type: 'editChanged', patch: { claimText: 'Hungru opens a branch in Tel Aviv' } }, { type: 'editSaved' })
      expect(reviewDraft(s)?.claimText).toBe('Hungru opens a branch in Tel Aviv')
      expect(s.phase.kind).toBe('review')
    })

    it('Rewrite with AI leaves the review for the input step, with the edited claim as the input', () => {
      const s = run({ ...editing(), marketSuggestion: match, definednessRechecked: true }, { type: 'rewriteRequested', claimText: 'Edited claim' })
      expect(s.phase).toEqual({ kind: 'input' })
      expect(s).toMatchObject({ userInput: 'Edited claim', marketSuggestion: match, definednessRechecked: false })
    })

    it('the labelled Start over returns to the input step', () => {
      expect(run(editing(), { type: 'startedOver' }).phase).toEqual({ kind: 'input' })
    })
  })

  describe('market suggestion (daatan#2069)', () => {
    it('linking writes the market into the draft and an open edit, and clears the offer', () => {
      const s = run(editing(), { type: 'marketSuggested', match }, { type: 'marketLinked' })
      const linked = { externalMarketId: 'm1', market: { provider: 'POLYMARKET', providerLabel: 'Polymarket', question: match.question, url: match.url, probability: 40 } }
      expect(reviewDraft(s)).toMatchObject(linked)
      expect(editFormOf(s)).toMatchObject(linked)
      expect(s.marketSuggestion).toBeNull()
    })

    it('linking with no offer does nothing; dismissing clears the offer', () => {
      const review = inReview()
      expect(run(review, { type: 'marketLinked' })).toBe(review)
      expect(run(review, { type: 'marketSuggested', match }, { type: 'marketDismissed' }).marketSuggestion).toBeNull()
    })

    // daatan#2405: it used to outlive a Regenerate and sit on a draft it was not looked up for.
    it('a new run drops the offer: it was looked up for the previous draft', () => {
      const s = run({ ...inReview(), marketSuggestion: match }, { type: 'generateStarted', message: 'm' })
      expect(s.marketSuggestion).toBeNull()
      expect(run(s, { type: 'draftReady', generated: draft, originalLang: null }).marketSuggestion).toBeNull()
    })
  })
})
