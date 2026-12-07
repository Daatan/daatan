import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { generateAndStoreHeadline } from '@/lib/llm/headline'
import {
  checkTranslation,
  hasNonLatinScript,
  sourceHash,
  TRANSLATABLE_FIELDS,
  type ForecastTextFields,
  type TranslationMismatch,
} from '@/lib/services/translation'

const log = createLogger('english-correction')

type TextField = (typeof TRANSLATABLE_FIELDS)[number]

export interface EnglishCorrectionInput {
  claimText?: string
  detailsText?: string
  resolutionRules?: string
  /** The admin saw what the meaning check found and saves anyway. */
  acknowledgeMismatch?: boolean
}

/** How the corrected English was checked against the author's original. */
export type EnglishCorrectionCheck = 'ok' | 'unchecked' | 'acknowledged' | 'no-original'

export type EnglishCorrectionResult =
  | { ok: true; changed: TextField[]; check: EnglishCorrectionCheck | null }
  | { ok: false; status: 400 | 404 | 409; error: string; mismatches?: TranslationMismatch[] }

/**
 * An admin corrects the English canonical of a non-English forecast without touching the
 * author's original (daatan#2473: the he→en translation named the wrong party, and the
 * only ways to fix it re-ran the same translation or deleted the original).
 *
 * Per changed field: the English is replaced, the original-language row keeps its text and
 * is re-hashed to the new English (so it is not re-translated over), and the other
 * languages' rows are dropped to re-translate from the corrected English. Before saving,
 * the meaning check compares the original with the new English: a difference is returned
 * (409) unless `acknowledgeMismatch`; a check that fails to run does not block the save.
 */
export async function correctEnglishTranslation(
  id: string,
  input: EnglishCorrectionInput,
  adminId: string,
): Promise<EnglishCorrectionResult> {
  const p = await prisma.prediction.findUnique({
    where: { id },
    select: { originalLanguage: true, claimText: true, detailsText: true, resolutionRules: true },
  })
  if (!p) return { ok: false, status: 404, error: 'Forecast not found' }
  const lang = p.originalLanguage
  if (!lang || lang === 'en') {
    return { ok: false, status: 400, error: 'This forecast was written in English; edit it in the regular form.' }
  }

  const text = (f: TextField) => (input[f] ?? '').trim()
  const changed = TRANSLATABLE_FIELDS.filter((f) => input[f] !== undefined && text(f) !== (p[f] ?? '').trim())
  if (changed.length === 0) return { ok: true, changed: [], check: null }

  const notEnglish = changed.filter((f) => hasNonLatinScript(text(f)))
  if (notEnglish.length) {
    return { ok: false, status: 400, error: `Expected English text in: ${notEnglish.join(', ')}` }
  }

  const rows = await prisma.predictionTranslation.findMany({
    where: { predictionId: id, language: lang, fieldName: { in: changed } },
    select: { fieldName: true, translatedText: true, sourceHash: true },
  })
  // Only a row made from the current English is the author's text as it stands; a stale one
  // is left as it is, neither checked against nor re-hashed.
  const originalOf = new Map(
    rows
      .filter((r) => r.sourceHash === sourceHash(p[r.fieldName as TextField] ?? ''))
      .map((r) => [r.fieldName, r.translatedText]),
  )

  let check: EnglishCorrectionCheck
  if (originalOf.size === 0) {
    check = 'no-original'
  } else {
    const original: ForecastTextFields = { claimText: '' }
    const english: ForecastTextFields = { claimText: '' }
    for (const f of changed) {
      if (!originalOf.has(f)) continue
      original[f] = originalOf.get(f) as string
      english[f] = text(f)
    }
    const problems = await checkTranslation(original, english)
    if (problems === null) check = 'unchecked'
    else if (problems.length === 0) check = 'ok'
    else if (input.acknowledgeMismatch) check = 'acknowledged'
    else {
      return {
        ok: false,
        status: 409,
        error: 'The meaning check found a difference between the original and the new English.',
        mismatches: problems,
      }
    }
  }

  const claimChanged = changed.includes('claimText')
  await prisma.$transaction(async (tx) => {
    for (const f of changed) {
      if (originalOf.has(f)) {
        await tx.predictionTranslation.update({
          where: { predictionId_fieldName_language: { predictionId: id, fieldName: f, language: lang } },
          data: { sourceHash: sourceHash(text(f)) },
        })
      }
      await tx.predictionTranslation.deleteMany({ where: { predictionId: id, fieldName: f, language: { not: lang } } })
    }
    if (claimChanged) {
      // The headline is regenerated from the corrected claim.
      await tx.predictionTranslation.deleteMany({
        where: { predictionId: id, fieldName: { in: ['headline', 'displayHeadline'] } },
      })
    }
    await tx.prediction.update({
      where: { id },
      data: {
        claimText: claimChanged ? text('claimText') : undefined,
        headline: claimChanged ? null : undefined,
        detailsText: changed.includes('detailsText') ? text('detailsText') : undefined,
        resolutionRules: changed.includes('resolutionRules') ? text('resolutionRules') : undefined,
      },
    })
  })
  log.info({ predictionId: id, adminId, language: lang, changed, check }, 'English translation corrected')

  if (claimChanged) {
    await embedAndStoreForecast(id, text('claimText')).catch((err) =>
      log.error({ err, id }, 'embed failed after an English correction'),
    )
    generateAndStoreHeadline(id, text('claimText')).catch((err) =>
      log.error({ err, id }, 'headline failed after an English correction'),
    )
  }
  return { ok: true, changed, check }
}
