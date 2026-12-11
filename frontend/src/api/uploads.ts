import { INTERNSHIP_OPTIONS, INTERVIEW_MODES, TRANSPORT_OPTIONS } from '../lib/constants'
import { cleanEmail, cleanPhone } from '../lib/normalize'
import type { ContactInput, UploadPreview, UploadRowResult, UploadSummary } from '../lib/types'
import { createContact, validateContact } from './contacts'
import { ApiError, canSeeContact, db, delay, me, newId } from './mockDb'

/** Turn one raw spreadsheet row (all strings) into a ContactInput. */
export function rowToInput(raw: Record<string, string>): ContactInput {
  const get = (k: string) => (raw[k] ?? '').toString().trim()
  const matchOption = <T extends string>(value: string, options: readonly T[]): T | null =>
    options.find((o) => o.toLowerCase() === value.toLowerCase()) ?? null
  const count = parseInt(get('hr_count'), 10)
  return {
    hr_name: get('hr_name'),
    phone: get('phone'),
    email: get('email') || null,
    company: get('company'),
    interview_mode: matchOption(get('interview_mode'), INTERVIEW_MODES),
    hr_count: Number.isNaN(count) ? 1 : count,
    transport: matchOption(get('transport'), TRANSPORT_OPTIONS),
    internship: matchOption(get('internship'), INTERNSHIP_OPTIONS),
    address: get('address') || null,
  }
}

/** Check each row: new / duplicate / invalid. Never reveals who owns a duplicate. */
export async function previewUpload(inputs: ContactInput[]): Promise<UploadPreview> {
  // TODO Supabase: supabase.rpc('preview_upload', { rows })
  await delay(500)
  me()
  const seenPhones = new Set<string>()
  const seenEmails = new Set<string>()
  const results: UploadRowResult[] = inputs.map((data, i) => {
    const row = i + 2 // +2 because row 1 is the header in the spreadsheet
    const errors = validateContact(data)
    const dupMsg = [errors.phone, errors.email].find((m) => m?.includes('already in HRDB'))
    if (dupMsg) return { row, kind: 'duplicate', data, message: 'Already in HRDB' }

    const otherErrors = Object.values(errors).filter((m) => !m?.includes('already in HRDB'))
    if (otherErrors.length) return { row, kind: 'invalid', data, message: otherErrors.join(', ') }

    // Duplicates INSIDE the same file
    const p = cleanPhone(data.phone)
    const e = cleanEmail(data.email)
    if (seenPhones.has(p) || (e && seenEmails.has(e)))
      return { row, kind: 'duplicate', data, message: 'Repeated in this file' }
    seenPhones.add(p)
    if (e) seenEmails.add(e)
    return { row, kind: 'new', data }
  })
  return {
    results,
    counts: {
      new: results.filter((r) => r.kind === 'new').length,
      duplicate: results.filter((r) => r.kind === 'duplicate').length,
      invalid: results.filter((r) => r.kind === 'invalid').length,
    },
  }
}

/** Insert the valid rows. Duplicates that appeared since preview are skipped (first come, first served). */
export async function commitUpload(inputs: ContactInput[], fileName: string, targetOwnerId?: string): Promise<UploadSummary> {
  // TODO Supabase: supabase.rpc('commit_upload', { rows, target_owner_id, file_name })
  const user = me()
  const owner = targetOwnerId ?? user.id
  if (!canSeeContact(user, owner)) throw new ApiError('You can only upload for members of your team', 403)
  let added = 0
  let skipped = 0
  let errors = 0
  for (const input of inputs) {
    try {
      await createContact(input, owner)
      added++
    } catch (e) {
      if (e instanceof ApiError && Object.values(e.fieldErrors ?? {}).some((m) => m.includes('already in HRDB'))) skipped++
      else errors++
    }
  }
  const upload = {
    id: newId('up'),
    uploaded_by: user.id,
    target_owner_id: owner,
    file_name: fileName,
    added,
    skipped,
    errors,
    created_at: new Date().toISOString(),
  }
  db.upload_transfers.push(upload)
  return { upload_id: upload.id, added, skipped, errors }
}

/** Fetch a public Google Sheet as CSV text. */
export async function fetchGoogleSheetCsv(url: string): Promise<string> {
  // Turns https://docs.google.com/spreadsheets/d/<ID>/edit#gid=<GID> into a CSV export link.
  const id = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)?.[1]
  if (!id) throw new ApiError('That does not look like a Google Sheets link')
  const gid = url.match(/[#&?]gid=(\d+)/)?.[1] ?? '0'
  const res = await fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`)
  if (!res.ok) throw new ApiError('Could not read the sheet. Is it shared as "Anyone with the link can view"?')
  return res.text()
}
