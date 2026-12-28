/** The "current situation" text on a forecast page (`context_summary` stage, prompt `update-context`). */
import { isSelfReferentialContext } from '@/lib/forecast-seo'
import { fillPrompt, getPromptTemplate } from './bedrock-prompts'

export interface ContextArticle {
  title: string
  source?: string | null
  publishedDate?: string | null
  snippet: string
}

/** `currentText` is the text already on the page, if any: the model updates it. */
export async function buildContextPrompt(
  claimText: string,
  currentText: string | null | undefined,
  articles: ContextArticle[],
  now = new Date(),
): Promise<string> {
  const articlesText = articles
    .map((a, i) => `[Article ${i + 1}]\nTitle: ${a.title}\nSource: ${a.source || 'Unknown'}\nPublished: ${a.publishedDate || 'Unknown'}\nSnippet: ${a.snippet}\n`)
    .join('\n')
  const changeInstruction = currentText
    ? `\nText now on the page:\n"${currentText}"\n\nKeep what is still true in it and add the new developments.\n`
    : ''
  return fillPrompt(await getPromptTemplate('update-context'), {
    claimText, articlesText, currentDate: now.toISOString().slice(0, 10), changeInstruction,
  })
}

/**
 * The summary to store, or '' when this run found nothing to say about the claim: the model
 * answered with the prompt's marker, or described its inputs instead of the world. An empty
 * summary leaves the text on the page as it was (daatan#2243).
 */
export function usableSummary(text: string): string {
  const summary = text.trim()
  return summary.includes('NO_RELEVANT_FACTS') || isSelfReferentialContext(summary) ? '' : summary
}
