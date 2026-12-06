// Cleaning phone/email so "98765 43210", "+91-9876543210" and "9876543210"
// are treated as the SAME number when checking duplicates.
// (Raghav's database does the real check; this is for the upload preview.)

export function cleanPhone(raw: string): string {
  let p = raw.replace(/[\s\-().]/g, '') // remove spaces, dashes, brackets, dots
  if (p.startsWith('+91')) p = p.slice(3)
  else if (p.startsWith('91') && p.length === 12) p = p.slice(2)
  if (p.startsWith('0') && p.length === 11) p = p.slice(1)
  return p
}

export function cleanEmail(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase()
}

export function isValidPhone(raw: string): boolean {
  return /^\d{10}$/.test(cleanPhone(raw))
}

export function isValidEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim())
}
