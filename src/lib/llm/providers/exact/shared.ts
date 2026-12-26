/**
 * Shared by the `exact` legs: adapters that send what the request carries and nothing else,
 * with no defaults and no silently dropped setting. They serve a stage's own non-Google
 * primary (`stageLeg.ts`) and the AI panel (`panel/client.ts`). The chain's fallback legs
 * (`providers/*.ts`) are the lenient ones: whatever answers there is better than nothing.
 */

/** A non-2xx answer, with its status for callers that treat some of them specially. */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message)
    this.name = 'ProviderHttpError'
  }
}

/** Run `call` under `timeoutMs` and the caller's own signal. */
export async function withDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onCallerAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', onCallerAbort)
  try {
    return await call(controller.signal)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

/** The answer text, or an error: an empty answer must not pass as one. */
export function requireText(text: unknown, model: string): string {
  if (typeof text !== 'string' || text.trim() === '') throw new Error(`Empty response from ${model}`)
  return text
}
