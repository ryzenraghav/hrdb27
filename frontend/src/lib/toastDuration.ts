/**
 * How long a toast stays on screen (BV-04). Success messages are short and stay 3.5 s. Errors stay
 * longer: at least 6 s, plus reading time for long messages (about 15 characters a second), at
 * most 12 s. Every toast can also be dismissed by hand.
 */
export function toastDuration(kind: 'success' | 'error', message: string): number {
  if (kind === 'success') return 3500
  return Math.min(12_000, Math.max(6000, Math.round((message.length / 15) * 1000)))
}
