/**
 * Date utilities for timezone-aware input handling.
 *
 * Problem: <input type="date"> returns a naive "YYYY-MM-DD" string with no
 * timezone. Appending "T23:59:59.999Z" treats it as UTC end-of-day, which is
 * wrong for non-UTC users (e.g. a user in UTC+3 sees their "today" shifted).
 *
 * Solution: always interpret date-picker strings as local time, then let
 * `.toISOString()` convert to UTC for storage.
 */

const pad = (n: number) => String(n).padStart(2, '0')

/**
 * Convert a "YYYY-MM-DD" string from <input type="date"> to a Date at
 * 23:59:59.999 in the user's local timezone.
 */
export function localEndOfDay(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number)
  // month is 1-based in date strings, 0-based in Date constructor
  return new Date(year, month - 1, day, 23, 59, 59, 999)
}

/**
 * Format a Date for <input type="datetime-local"> (value="YYYY-MM-DDTHH:MM")
 * using the user's local timezone. Needed when loading a UTC datetime from the
 * server — toISOString() would give UTC which the input then misinterprets.
 */
export function toLocalDatetimeInput(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  )
}

/**
 * Format a date for display in a **hydration-safe** way: fixed `en-US` locale
 * and UTC timezone, so the server and the client emit byte-identical text. This
 * lets date-bearing content render in the initial SSR HTML (so crawlers see it)
 * without an `isMounted` gate or a hydration mismatch. Returns '' for invalid
 * input. Use UTC-stable display anywhere the value must appear in the server HTML
 * (SEO); use the locale-aware `toLocaleString` only for client-only chrome.
 */
const DEADLINE_TIME_ZONE = 'Asia/Jerusalem'

function israelDay(instant: Date): string {
  return instant.toLocaleDateString('en-CA', { timeZone: DEADLINE_TIME_ZONE })
}

/**
 * When a resolve-by deadline actually ends. A 23:59 UTC stamp means "by that
 * calendar date", which ends at midnight in Israel, 2-3 h before the stamp
 * (daatan#2030). Any other stamp is an exact time and stands as written.
 */
export function deadlineEndsAt(deadline: Date): Date {
  if (deadline.getUTCHours() !== 23 || deadline.getUTCMinutes() !== 59) return deadline
  const y = deadline.getUTCFullYear()
  const m = deadline.getUTCMonth()
  const d = deadline.getUTCDate()
  // Read the offset at 20:00 UTC, which is late on that same Israeli day. DST
  // changes at about 02:00 local, so this is the offset in force at midnight.
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: DEADLINE_TIME_ZONE, timeZoneName: 'longOffset' })
    .formatToParts(new Date(Date.UTC(y, m, d, 20)))
    .find((part) => part.type === 'timeZoneName')?.value
  const offsetHours = Number(offset?.match(/[+-]\d{2}/)?.[0] ?? 2)
  return new Date(Date.UTC(y, m, d + 1) - offsetHours * 3_600_000)
}

/** True on the Israeli calendar day the deadline falls on, until it ends. */
export function isDeadlineToday(deadline: string | Date, nowMs: number): boolean {
  const endsAt = deadlineEndsAt(new Date(deadline))
  if (Number.isNaN(endsAt.getTime()) || endsAt.getTime() <= nowMs) return false
  return israelDay(new Date(endsAt.getTime() - 1)) === israelDay(new Date(nowMs))
}

/**
 * Site locale → Intl locale for the dates rendered in SSR and hydrated in the browser.
 * Only locales whose data Node and Chrome agree on: Chrome ships no `eo` date data and falls
 * back to en-US, so formatting `eo` on the server would mismatch on hydration. English keeps
 * the `en-US` month-first format.
 */
export function intlLocale(locale: string | undefined): string {
  return locale === 'he' || locale === 'ru' ? locale : 'en-US'
}

export function formatDisplayDate(date: string | Date | null | undefined, locale?: string): string {
  if (!date) return ''
  const d = typeof date === 'string' ? new Date(date) : date
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString(intlLocale(locale), { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** Like {@link formatDisplayDate} but with the time of day; renders an explicit "UTC" suffix. */
export function formatDisplayDateTime(date: string | Date | null | undefined, locale?: string): string {
  if (!date) return ''
  const d = typeof date === 'string' ? new Date(date) : date
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString(intlLocale(locale), {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  })
}

/**
 * Day-first text entry, used by DateTimeField instead of the native
 * datetime-local input whose display order follows the browser locale
 * (month-first for en-US users) rather than the site's DD/MM/YYYY convention.
 */

/** "YYYY-MM-DD" → "DD/MM/YYYY". Returns '' for input not in YYYY-MM-DD form. */
export function formatDdmmyyyy(ymd: string): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return ''
  return `${m[3]}/${m[2]}/${m[1]}`
}

/**
 * Parse day-first text ("31/12/2026", also "." or "-" separators, 1-digit day
 * and month allowed) to "YYYY-MM-DD". Returns null unless the text is a
 * complete, real calendar date with a 4-digit year.
 */
export function parseDdmmyyyy(text: string): string | null {
  const m = text.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
  if (!m) return null
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])]
  // Round-trip through Date to reject impossible dates like 31/02 (the
  // constructor would silently roll them over into the next month).
  const d = new Date(year, month - 1, day)
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
  return `${year}-${pad(month)}-${pad(day)}`
}

/** Parse 24-hour time text ("9:05", "18:30") to "HH:MM"; null if invalid. */
export function parseTime24(text: string): string | null {
  const m = text.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const [hours, minutes] = [Number(m[1]), Number(m[2])]
  if (hours > 23 || minutes > 59) return null
  return `${pad(hours)}:${m[2]}`
}

/** How far ahead of UTC `timeZone`'s wall clock reads at `utcInstant` (ms; DST-aware). */
function tzOffsetMs(utcInstant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
    .formatToParts(utcInstant)
    .reduce<Record<string, string>>((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value
      return acc
    }, {})
  const asIfUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  )
  return asIfUtc - utcInstant.getTime()
}

/**
 * Snap a resolveByDatetime to 23:59:59.999 of its own calendar day in
 * `timeZone` (default UTC — the house convention per daatan#1367). Reads the
 * intended last day from `date` as seen in `timeZone`, so this is idempotent:
 * normalizing an already-normalized instant returns the same instant.
 *
 * Pure — not wired into any write path yet (daatan#1402).
 */
export function normalizeResolveByDatetime(date: Date, timeZone = 'UTC'): Date {
  const dayParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .formatToParts(date)
    .reduce<Record<string, string>>((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value
      return acc
    }, {})
  const year = Number(dayParts.year)
  const month = Number(dayParts.month) - 1
  const day = Number(dayParts.day)

  const guess = new Date(Date.UTC(year, month, day, 23, 59, 59, 999))
  // formatToParts has no sub-second resolution, so look the offset up on a
  // whole-second instant (the offset itself can't change within that second)
  // and only then reapply the .999 to the actual guess.
  const flooredGuess = new Date(Math.floor(guess.getTime() / 1000) * 1000)
  const offsetMs = tzOffsetMs(flooredGuess, timeZone)
  return new Date(guess.getTime() - offsetMs)
}
