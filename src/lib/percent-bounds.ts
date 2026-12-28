/**
 * Every bound on the 0-100 percent scale, one definition per meaning (daatan#2539). No imports,
 * so an LLM module, a client component and a service can all read it.
 */

/**
 * The settlement pin's values, and the clamp of the glide: never a literal 0/100. A single
 * ungrounded LLM read (`GUESS_PERCENT_MIN/MAX`) is held to the same pair, because it is weaker
 * evidence than a pinned settlement and must not sit above one.
 */
export const PIN_LOW = 3
export const PIN_HIGH = 97

/**
 * A published probability never touches a literal 0 or 100 — our evidence is
 * *reporting*, not observation, so even a pinned outcome keeps a reporting-error
 * margin (system-model §6.2).
 *
 * Deliberately wider than `[PIN_LOW, PIN_HIGH]`: that is the settlement *pin value*
 * convention, and imposing it here would compress honestly-wide intervals — a forecast
 * that means 2–98 should be allowed to say so. The only rule this bound encodes is
 * the one §6.2 states: not 0, not 100.
 */
export const PUBLISH_PERCENT_MIN = 1
export const PUBLISH_PERCENT_MAX = 99

/**
 * Symmetric band outside which a forecast is added to the "Awaiting Resolution" tab
 * (`context.ts`), and outside which the estimate implies an outcome that a resolver must
 * acknowledge contradicting (`pin-contradiction.ts`). 10 and 90 were chosen by hand
 * (2026-07-09), not measured.
 */
export const AWAITING_AI_RESOLUTION_LOW = 10
export const AWAITING_AI_RESOLUTION_HIGH = 90
