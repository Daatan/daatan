import { tagSlug } from '@/lib/utils/tag-slug'

export const MAX_FORECAST_TAGS = 5
export const MAX_TAG_LENGTH = 50

/**
 * Coerce an untrusted tag list (LLM output, client payload) into one the
 * forecast schema accepts: strings only, trimmed, no empties or over-long
 * entries, de-duplicated by slug (connectOrCreate keys on it), first
 * MAX_FORECAST_TAGS kept. Over-long tags are dropped rather than truncated —
 * a cut-off tag makes a garbage slug.
 */
export function normalizeForecastTags(tags: readonly unknown[] | null | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags ?? []) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim()
    if (!tag || tag.length > MAX_TAG_LENGTH) continue
    const key = tagSlug(tag)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
    if (out.length === MAX_FORECAST_TAGS) break
  }
  return out
}

export const ISRAELI_ELECTIONS_2026_TAG = 'Israeli Elections 2026'

const ISRAEL_CONTEXT =
  /\b(israel\w*|knesset|likud|netanyahu|eisenkot|eizenkot|bennett|lapid|gantz|lieberman|liberman|ben[- ]gvir|smotrich|deri|joint list|yesh atid|shas|ra'?am|hadash|ta'?al|religious zionism|otzma yehudit|democrats party|yisrael beytenu|haredi\w*)\b|ישראל|כנסת|ליכוד|נתניהו|איזנקוט|בנט|לפיד|גנץ|ליברמן|סמוטריץ|בן[- ]גביר|דרעי|הרשימה המשותפת|חרדי/i

const ELECTION_PROCESS =
  /\b(elections?|polls?|seats?|coalition|government formation|form(?:s|ing)? (?:a|the|next) government|next government|vote of confidence|confidence vote|no[- ]confidence|dissol\w+ (?:the )?knesset|knesset dissolution|prime minister candidate|party list|electoral|electorate|ballot|threshold|primar(?:y|ies)|merge\w*|run(?:s|ning)? (?:together|jointly|independently|for))\b|בחירות|קואליציה|הקמת (?:ה)?ממשלה|ממשלה (?:בראשות|הבאה)|אמון|מושבים|מנדטים|פיזור הכנסת|אחוז החסימה|פריימריז|רשימה משותפת|איחוד/i

/**
 * daatan: forecasts about the 2026 Israeli elections — campaign, polls, party mergers, coalition
 * negotiations, government formation — always carry the canonical "Israeli Elections 2026" tag
 * (its topic page and the per-tag pundit ratings key on it), instead of whatever the LLM picked
 * ("Elections"). The generic "Elections" tag is replaced, not kept alongside it. Deterministic on
 * purpose: the prompt asks for the tag too, but a model that skips it must not cost a manual fix.
 */
export function withIsraeliElectionsTag(
  tags: readonly string[],
  ...texts: ReadonlyArray<string | null | undefined>
): string[] {
  if (tags.some(t => tagSlug(t) === tagSlug(ISRAELI_ELECTIONS_2026_TAG))) {
    return tags.filter(t => tagSlug(t) !== 'elections')
  }
  const text = texts.filter((t): t is string => !!t).join('\n')
  if (!ISRAEL_CONTEXT.test(text) || !ELECTION_PROCESS.test(text)) return [...tags]
  const kept = tags.filter(t => tagSlug(t) !== 'elections')
  return [ISRAELI_ELECTIONS_2026_TAG, ...kept].slice(0, MAX_FORECAST_TAGS)
}
