/**
 * A write on a latched forecast that kept its pin (daatan#2558): the row's own number and
 * `oracleSnapshot.settled` are the pool's, but the forecast stands at the pin and is settled.
 */
export function isLatchHold(meta: unknown): boolean {
  const hold = (meta as { latchHold?: unknown } | null | undefined)?.latchHold
  return typeof hold === 'object' && hold !== null
}
