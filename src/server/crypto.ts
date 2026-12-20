import { createHash, timingSafeEqual } from 'node:crypto'

/** Compares two strings without leaking their contents through timing. */
export function tokensMatch(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}
