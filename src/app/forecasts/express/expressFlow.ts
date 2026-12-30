// State machine for the Express create flow (daatan#2388): input → generating →
// review (or error), with Start over, Regenerate, Rewrite with AI, edit, guess,
// definedness re-check and publish as transitions. Pure — every fetch, abort and
// navigation stays in ExpressForecastClient.
import type { MarketMatch } from '@/components/forecasts/MarketSuggestionCard'
import type { DateBasis, GroundedDateOutcome } from '@/lib/llm/expressPrediction'
import type { AssumedYear } from '@/lib/utils/assumedYear'
import { findClaimTextDeadlineMismatch } from '@/lib/utils/extractDatesFromText'
import { deadlineThatAgrees, findTextDateConflict } from '@/lib/utils/text-date-conflict'

export interface GeneratedPrediction {
  claimText: string
  resolveByDatetime: string
  detailsText: string
  tags: string[]
  resolutionRules: string
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE'
  options: string[]
  probabilitySuggestion: number | null
  probabilityReasoning: string
  newsAnchor: {
    url: string
    title: string
    snippet: string
    source?: string
  } | null
  additionalLinks: Array<{
    url: string
    title: string
  }>
  externalMarketId?: string | null
  market?: {
    provider: string
    providerLabel: string
    question: string
    url: string
    probability: number | null
  } | null
  ungroundedYears?: string[]
  dateBasis?: DateBasis
  // Whether resolveByDatetime is the server's own rule 3/3a default (end-of-year
  // or +5-year horizon), computed server-side in expressPrediction.ts — the
  // +5-year calendar math is timezone-sensitive, so it must not be recomputed here.
  isDefaultHorizonDate?: boolean
  // #1706 option 2: set when the resolution date came from the web-grounded event-date
  // lookup. The lookup names the event it dated, and that is what the author has to
  // check — it can date a real event that isn't the one this forecast hinges on.
  groundedDate?: GroundedDateOutcome
  // #1706 proposal 5: ISO date extracted from claimText that disagrees with
  // resolveByDatetime (POST /api/forecasts' #1404 cross-check, run here too so
  // it surfaces on the review screen instead of only at publish time). Null when
  // the claim has no explicit date phrase or it agrees with resolveByDatetime.
  claimDeadlineMismatch?: string | null
  rulesDeadlineMismatch?: string | null
  // daatan#2762: the resolution date that would settle either mismatch, taken in one click.
  suggestedDeadline?: string | null
  // #2586: the author named a month and no year; `otherYear` is the one the draft did not take.
  assumedYear?: AssumedYear | null
  // #1813: 'inverted' when the server could not make the rules resolve YES on the
  // claim being true. Inverted rules it could fix arrive already fixed.
  rulesDirection?: { direction: string } | null
  // #2166: 'unclear' when a deciding term has two common readings or the rules contradict
  // the claim. The author picks a corrected claim (re-drafted from it) or edits by hand
  // (re-checked once). `enforced` = publishing stays blocked until then.
  definedness?: {
    verdict: 'ok' | 'unclear' | 'error'
    enforced: boolean
    // daatan#2472: 'compound' = the claim can come true only in part; offered, never enforced.
    fault?: string
    term: string
    question: string
    options: string[]
  } | null
  // #1885: 'weaker' when the rules would resolve YES on an easier event than the claim
  // (`yesTrigger`). Advisory: the author may swap in `fixedRules`, and Publish is never blocked.
  rulesStrength?: {
    verdict: 'ok' | 'weaker' | 'error'
    kind: string
    yesTrigger: string
    fixedRules: string
  } | null
  localized?: {
    language: string
    claimText: string
    detailsText: string
    resolutionRules: string
    options: string[]
    // The rules-strength hint in the author's language; null when it could not be translated.
    rulesStrength?: { yesTrigger: string; fixedRules: string } | null
  } | null
}

export type GeneratingStage = 'checking' | 'searching' | 'analyzing' | 'generating'
export type Step = 'input' | GeneratingStage | 'review' | 'error'

export interface NoArticlesDetails {
  searchedFor: string
  isUrl: boolean
  isNonLatin: boolean
}

export interface PredictionPreview {
  claim: string
  resolveBy: string
}

export type FlowPhase =
  | { kind: 'input' }
  | {
      kind: 'generating'
      stage: GeneratingStage
      // 1..5 honest progress row for the stepper: 1 check · 2 search · 3 found ·
      // 4 analyze+draft · 5 finalize. Moves on its own: found_articles is stage
      // 'analyzing' at row 3, and finalizing sets row 5 without changing the stage.
      progress: number
      message: string
      articlesFound: number
      sourcesSummary: string
      preview: PredictionPreview | null
    }
  | { kind: 'error'; noArticles: NoArticlesDetails | null }
  | {
      kind: 'review'
      generated: GeneratedPrediction
      // The draft being edited — a copy of `generated` taken when editing starts.
      // Null when not editing. Save takes only the form's fields from it (applyEdit).
      editForm: GeneratedPrediction | null
      // Non-null when the user typed in a non-English language: the preview/edit is shown in
      // that language; the English canonical is re-derived on create (createForecast).
      originalLang: string | null
    }

export interface ExpressFlowState {
  userInput: string
  skipSources: boolean
  phase: FlowPhase
  // Shown on the input, error and review steps (not on the stepper).
  error: string
  // daatan#2069: a high-similarity market offered on the review screen when the
  // input didn't already link one. It was looked up for one draft, so a new run drops it.
  marketSuggestion: MarketMatch | null
  // #2166: the one re-check the author gets — a picked option or a hand edit. After it, a
  // claim that is still unclear can be published anyway (the override is logged).
  definednessRechecked: boolean
  // Requests in flight. They are not tied to a phase, and block Publish until they return.
  // Each result lands only on a draft that still has the text it was asked about. A new run
  // cancels the guess; a re-check is left to return.
  isGuessing: boolean
  isRechecking: boolean
  isPublishing: boolean
  // daatan#2768: the article the author linked is being read; publishing now would save the old one.
  isReplacingArticle: boolean
}

export type StreamProgress =
  | { stage: 'checking' | 'searching' | 'analyzing' | 'finalizing'; message: string }
  | { stage: 'found_articles'; message: string; count: number; sources: string }
  | { stage: 'prediction_formed'; message: string; preview: PredictionPreview | null }

export type ExpressFlowAction =
  | { type: 'inputChanged'; value: string }
  | { type: 'skipSourcesChanged'; value: boolean }
  | { type: 'errorShown'; message: string }
  | { type: 'generateStarted'; message: string }
  | ({ type: 'streamProgress' } & StreamProgress)
  | { type: 'draftReady'; generated: GeneratedPrediction; originalLang: string | null }
  | { type: 'generateFailed'; message: string; noArticles?: NoArticlesDetails }
  | { type: 'startedOver' }
  | { type: 'publishedPageShown' }
  | { type: 'skipSourcesRetry' }
  | { type: 'rewriteRequested'; claimText: string }
  | { type: 'definednessRecheckReset' }
  | { type: 'definednessOptionPicked' }
  | { type: 'stricterRulesApplied' }
  | { type: 'editStarted' }
  | { type: 'editChanged'; patch: Partial<GeneratedPrediction> }
  | { type: 'editCancelled' }
  | { type: 'editSaved' }
  | { type: 'recheckStarted' }
  | { type: 'recheckFinished'; claimText: string; resolutionRules: string; definedness: GeneratedPrediction['definedness'] }
  | { type: 'guessStarted' }
  | { type: 'guessSucceeded'; claimText: string; probability: number | null; reasoning: string }
  | { type: 'guessSettled' }
  | { type: 'publishStarted' }
  | { type: 'publishFailed'; message: string; suggestedDeadline?: string | null }
  | { type: 'suggestedDeadlineTaken' }
  | { type: 'articleLookupStarted' }
  | { type: 'articleLookupFailed' }
  | { type: 'articleReplaced'; article: NonNullable<GeneratedPrediction['newsAnchor']> }
  | { type: 'articleRemoved' }
  | { type: 'marketSuggested'; match: MarketMatch }
  | { type: 'marketLinked' }
  | { type: 'marketDismissed' }

export function initExpressFlow(userInput: string): ExpressFlowState {
  return {
    userInput,
    skipSources: false,
    phase: { kind: 'input' },
    error: '',
    marketSuggestion: null,
    definednessRechecked: false,
    isGuessing: false,
    isRechecking: false,
    isPublishing: false,
    isReplacingArticle: false,
  }
}

export function stepOf(phase: FlowPhase): Step {
  return phase.kind === 'generating' ? phase.stage : phase.kind
}

export function reviewDraft(state: ExpressFlowState): GeneratedPrediction | null {
  return state.phase.kind === 'review' ? state.phase.generated : null
}

export function unclearDefinedness(generated: GeneratedPrediction | null) {
  return generated?.definedness?.verdict === 'unclear' ? generated.definedness : null
}

// daatan#2472: a claim that can come true only in part is offered one-condition versions and
// never blocks, so it stays out of the one re-check, which is the way past a blocking verdict.
function isCompound(generated: GeneratedPrediction | null): boolean {
  return unclearDefinedness(generated)?.fault === 'compound'
}

// #1885: the rules-strength hint, or null when there is none. Inverted rules already carry
// a stronger warning. `fixedRules` is empty when there is nothing to swap in.
export function weakerRules(generated: GeneratedPrediction | null) {
  const strength = generated?.rulesStrength
  if (!generated || strength?.verdict !== 'weaker' || !strength.yesTrigger) return null
  if (generated.rulesDirection?.direction === 'inverted') return null
  const fixedRules = strength.fixedRules !== generated.resolutionRules ? strength.fixedRules : ''
  return { yesTrigger: strength.yesTrigger, fixedRules }
}

// Non-Latin input: the review screen shows and edits the author's-language text, and the
// English stays under the hood (createForecast re-derives it). The rules-strength hint follows;
// untranslated, it loses its swap so English rules never land in the draft.
export function reviewDisplay(draft: GeneratedPrediction): GeneratedPrediction {
  const loc = draft.localized
  if (!loc) return draft
  const strength = draft.rulesStrength
  return {
    ...draft,
    claimText: loc.claimText,
    detailsText: loc.detailsText,
    resolutionRules: loc.resolutionRules,
    options: loc.options,
    rulesStrength: strength && {
      ...strength,
      yesTrigger: loc.rulesStrength?.yesTrigger || strength.yesTrigger,
      fixedRules: loc.rulesStrength?.fixedRules ?? '',
    },
  }
}

export type PublishBlock = 'rechecking' | 'choose' | 'guessing' | 'article'

/** What stands between the author and publishing this draft; null when Publish publishes. */
export function publishBlock(state: ExpressFlowState): PublishBlock | null {
  if (state.isRechecking) return 'rechecking'
  if (unclearDefinedness(reviewDraft(state))?.enforced && !state.definednessRechecked) return 'choose'
  // daatan#2195: publishing mid-guess left the phone stuck on this screen.
  if (state.isGuessing) return 'guessing'
  return state.isReplacingArticle ? 'article' : null
}

// The fields the edit form changes.
type EditableFields = Pick<GeneratedPrediction, 'claimText' | 'resolveByDatetime' | 'detailsText' | 'resolutionRules' | 'tags' | 'options'>

// The draft under review with the author's edits applied. Only the form's fields come
// from the edit; the rest is the draft as it is now, so a guess or re-check that landed
// mid-edit is kept (daatan#2405). Flags computed for the generated claim are carried,
// recomputed or dropped depending on what changed.
export function applyEdit(generated: GeneratedPrediction, editForm: EditableFields): GeneratedPrediction {
  // A flagged year stays suspect until it's gone from both the claim and the
  // date — an edit that leaves it in place hasn't fixed it. Any year the
  // author types themselves is grounded by definition, so filtering the
  // original flags is enough.
  const ungroundedYears = (generated.ungroundedYears ?? []).filter(
    y => editForm.claimText.includes(y) || editForm.resolveByDatetime.startsWith(y),
  )
  // A date the author sets by hand is explicit by definition, same reasoning
  // as the ungroundedYears filter above.
  const dateBasis: DateBasis = editForm.resolveByDatetime !== generated.resolveByDatetime
    ? 'explicit_in_claim'
    : (generated.dateBasis ?? 'assumed')
  // Recomputed fresh rather than filtered like ungroundedYears above: an edit
  // to either the claim text or the date can newly introduce OR resolve a
  // mismatch, so the flag from generation is stale either way.
  const claimDeadlineMismatch = editForm.resolveByDatetime
    ? findClaimTextDeadlineMismatch(editForm.claimText, new Date(editForm.resolveByDatetime))?.toISOString() ?? null
    : null
  const rulesDeadlineMismatch = editForm.resolveByDatetime
    ? findTextDateConflict({
        resolutionRules: editForm.resolutionRules,
        resolveByDatetime: new Date(editForm.resolveByDatetime),
      })?.date.toISOString() ?? null
    : null
  const suggestedDeadline = editForm.resolveByDatetime
    ? deadlineThatAgrees({ ...editForm, resolveByDatetime: new Date(editForm.resolveByDatetime) })?.toISOString() ?? null
    : null
  // Once the author moves the date it is no longer the looked-up one, nor our choice of year.
  const dateMoved = editForm.resolveByDatetime !== generated.resolveByDatetime
  const groundedDate = dateMoved ? undefined : generated.groundedDate
  const assumedYear = dateMoved ? null : generated.assumedYear
  // The suggestion was estimated for the generated claim; once the claim
  // changes it answers a different question (#1784). Null = "no estimate":
  // the author can re-guess, or the server-side creation estimate fills it.
  const claimChanged = editForm.claimText !== generated.claimText
  const probabilitySuggestion = claimChanged ? null : generated.probabilitySuggestion
  const probabilityReasoning = claimChanged ? '' : generated.probabilityReasoning
  // The direction and strength verdicts were for the generated claim and rules; once the
  // author rewrites either, they no longer apply.
  const rulesChanged = claimChanged || editForm.resolutionRules !== generated.resolutionRules
  const rulesDirection = rulesChanged ? null : generated.rulesDirection
  const rulesStrength = rulesChanged ? null : generated.rulesStrength
  const { claimText, resolveByDatetime, detailsText, resolutionRules, tags, options } = editForm
  return {
    ...generated, claimText, resolveByDatetime, detailsText, resolutionRules, tags, options,
    ungroundedYears, dateBasis, claimDeadlineMismatch, rulesDeadlineMismatch, suggestedDeadline, groundedDate, assumedYear, probabilitySuggestion, probabilityReasoning, rulesDirection, rulesStrength,
  }
}

// #2166 escape hatch: an unclear claim the author rewrote is checked once more.
export function editNeedsDefinednessRecheck(state: ExpressFlowState): boolean {
  if (state.phase.kind !== 'review' || !state.phase.editForm) return false
  const { generated, editForm } = state.phase
  return !!unclearDefinedness(generated)
    && (!state.definednessRechecked || isCompound(generated))
    && (editForm.claimText !== generated.claimText || editForm.resolutionRules !== generated.resolutionRules)
}

const NO_PROGRESS = {
  kind: 'generating', stage: 'checking', progress: 0, message: '', articlesFound: 0, sourcesSummary: '', preview: null,
} as const satisfies FlowPhase

function onReviewDraft(
  state: ExpressFlowState,
  update: (review: Extract<FlowPhase, { kind: 'review' }>) => Partial<Extract<FlowPhase, { kind: 'review' }>>,
): ExpressFlowState {
  if (state.phase.kind !== 'review') return state
  return { ...state, phase: { ...state.phase, ...update(state.phase) } }
}

export function expressFlowReducer(state: ExpressFlowState, action: ExpressFlowAction): ExpressFlowState {
  switch (action.type) {
    case 'inputChanged':
      return { ...state, userInput: action.value }
    case 'skipSourcesChanged':
      return { ...state, skipSources: action.value }
    case 'errorShown':
      return { ...state, error: action.message }

    case 'generateStarted':
      return { ...state, error: '', marketSuggestion: null, isGuessing: false, isReplacingArticle: false, phase: { ...NO_PROGRESS, progress: 1, message: action.message } }
    case 'streamProgress': {
      const current = state.phase.kind === 'generating' ? state.phase : null
      // finalizing only moves the stepper row; outside a run there's nothing to move.
      if (action.stage === 'finalizing') {
        return current ? { ...state, phase: { ...current, progress: 5, message: action.message } } : state
      }
      const phase = { ...(current ?? NO_PROGRESS), message: action.message }
      switch (action.stage) {
        case 'checking':
          return { ...state, phase: { ...phase, stage: 'checking', progress: 1 } }
        case 'searching':
          return { ...state, phase: { ...phase, stage: 'searching', progress: 2 } }
        case 'found_articles':
          return {
            ...state,
            phase: { ...phase, stage: 'analyzing', progress: 3, articlesFound: action.count, sourcesSummary: action.sources },
          }
        case 'analyzing':
          return { ...state, phase: { ...phase, stage: 'analyzing', progress: 4 } }
        case 'prediction_formed':
          return {
            ...state,
            phase: { ...phase, stage: 'generating', progress: 5, preview: action.preview ?? phase.preview },
          }
      }
      return state
    }
    case 'draftReady':
      return { ...state, phase: { kind: 'review', generated: action.generated, editForm: null, originalLang: action.originalLang } }
    case 'generateFailed':
      return {
        ...state,
        error: action.message,
        phase: {
          kind: 'error',
          noArticles: action.noArticles ?? (state.phase.kind === 'error' ? state.phase.noArticles : null),
        },
      }

    // Start over keeps what the author typed and their skip-sources choice; a
    // re-check or publish in flight keeps its flag until it returns.
    case 'startedOver':
      return {
        ...state,
        phase: { kind: 'input' },
        error: '',
        marketSuggestion: null,
        definednessRechecked: false,
        isGuessing: false,
        isReplacingArticle: false,
      }
    // daatan#2195: back on /create after a publish (the hidden <Activity> page is
    // shown again) — start over from an empty input.
    case 'publishedPageShown':
      return { ...expressFlowReducer(state, { type: 'startedOver' }), userInput: '', isPublishing: false }
    case 'skipSourcesRetry':
      return {
        ...state,
        skipSources: true,
        error: '',
        phase: state.phase.kind === 'error' ? { ...state.phase, noArticles: null } : state.phase,
      }
    case 'rewriteRequested':
      return { ...state, userInput: action.claimText, definednessRechecked: false, phase: { kind: 'input' } }

    case 'definednessRecheckReset':
      return { ...state, definednessRechecked: false }
    // #2166: a picked reading is re-drafted through the whole pipeline. It uses up
    // the author's one re-check; a picked one-condition version (#2472) is a fresh draft.
    case 'definednessOptionPicked':
      return { ...state, definednessRechecked: !isCompound(reviewDraft(state)), marketSuggestion: null }
    // #1885: the author takes the judge's stricter rules. Both rules verdicts read the old
    // rules, so they go, as on a hand edit.
    case 'stricterRulesApplied':
      return onReviewDraft(state, review => {
        const fixedRules = weakerRules(review.generated)?.fixedRules
        return fixedRules
          ? { generated: { ...review.generated, resolutionRules: fixedRules, rulesStrength: null, rulesDirection: null } }
          : {}
      })

    case 'editStarted':
      return onReviewDraft(state, review => ({ editForm: review.generated }))
    case 'editChanged':
      return onReviewDraft(state, review => ({ editForm: review.editForm && { ...review.editForm, ...action.patch } }))
    case 'editCancelled':
      return onReviewDraft(state, () => ({ editForm: null }))
    case 'editSaved': {
      if (state.phase.kind !== 'review' || !state.phase.editForm) return state
      const usesRecheck = editNeedsDefinednessRecheck(state) && !isCompound(state.phase.generated)
      return {
        ...state,
        definednessRechecked: state.definednessRechecked || usesRecheck,
        phase: { ...state.phase, generated: applyEdit(state.phase.generated, state.phase.editForm), editForm: null },
      }
    }

    case 'recheckStarted':
      return { ...state, isRechecking: true }
    // Like a guess, a verdict answers the text it was asked about: after a re-draft or a
    // later saved edit of the claim or rules it is dropped.
    case 'recheckFinished':
      return {
        ...onReviewDraft(state, review => review.generated.claimText === action.claimText
          && review.generated.resolutionRules === action.resolutionRules
          ? { generated: { ...review.generated, definedness: action.definedness } }
          : {}),
        isRechecking: false,
      }

    case 'guessStarted':
      return { ...state, isGuessing: true, error: '' }
    // An estimate answers the claim it was asked about (#1784): after a saved claim edit
    // it is dropped. An open edit's Save keeps it (applyEdit).
    case 'guessSucceeded':
      return onReviewDraft(state, review => review.generated.claimText === action.claimText
        ? { generated: { ...review.generated, probabilitySuggestion: action.probability, probabilityReasoning: action.reasoning } }
        : {})
    case 'guessSettled':
      return { ...state, isGuessing: false }

    case 'publishStarted':
      return { ...state, isPublishing: true, error: '' }
    case 'publishFailed':
      return {
        ...onReviewDraft(state, review => action.suggestedDeadline
          ? { generated: { ...review.generated, suggestedDeadline: action.suggestedDeadline } }
          : {}),
        isPublishing: false,
        error: action.message,
      }
    // The same as moving the date by hand.
    case 'suggestedDeadlineTaken':
      return {
        ...onReviewDraft(state, ({ generated }) => generated.suggestedDeadline
          ? { generated: applyEdit(generated, { ...generated, resolveByDatetime: generated.suggestedDeadline }) }
          : {}),
        error: '',
      }

    case 'articleLookupStarted':
      return { ...state, isReplacingArticle: true }
    case 'articleLookupFailed':
      return { ...state, isReplacingArticle: false }
    case 'articleReplaced':
      return {
        ...onReviewDraft(state, review => ({ generated: { ...review.generated, newsAnchor: action.article } })),
        isReplacingArticle: false,
      }
    case 'articleRemoved':
      return onReviewDraft(state, review => ({ generated: { ...review.generated, newsAnchor: null } }))

    case 'marketSuggested':
      return { ...state, marketSuggestion: action.match }
    case 'marketLinked': {
      const suggestion = state.marketSuggestion
      if (!suggestion) return state
      const linked = {
        externalMarketId: suggestion.externalMarketId,
        market: {
          provider: suggestion.provider,
          providerLabel: suggestion.providerLabel,
          question: suggestion.question,
          url: suggestion.url,
          probability: suggestion.yesProbability,
        },
      }
      return {
        ...onReviewDraft(state, review => ({
          generated: { ...review.generated, ...linked },
          editForm: review.editForm && { ...review.editForm, ...linked },
        })),
        marketSuggestion: null,
      }
    }
    case 'marketDismissed':
      return { ...state, marketSuggestion: null }
  }
}
