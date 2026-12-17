/** The start date as express-prediction rule 9b writes it. */
const START = /\bon or after (\d{4}-\d{2}-\d{2}|[A-Z][a-z]+ \d{1,2}, \d{4})/

/**
 * #2589: a model that rewrites resolution rules sometimes drops the day the event counts from,
 * mostly on "will not" claims, where a shorter period reads as an easier YES. Telling the
 * prompt to keep it was not enough (2 of 29 drafts still lost it), so it is put back here.
 */
export function keepStartDate(original: string, rewrite: string): string {
  const day = START.exec(original)?.[1]
  if (!day || !rewrite || START.test(rewrite)) return rewrite
  return `${rewrite} Only an occurrence on or after ${day} counts; earlier ones do not.`
}
