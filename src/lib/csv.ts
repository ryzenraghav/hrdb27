import Papa from 'papaparse'
import { UPLOAD_COLUMNS } from './constants'
import type { ContactRow } from './types'

/** Make the browser download a text file. */
export function downloadFile(filename: string, text: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export function downloadTemplate() {
  const example = ['Anand Kumar', '9876543210', 'anand@company.com', 'Zoho', 'Online', '1', 'Provided', 'Yes', 'OMR, Chennai']
  downloadFile('hrdb-upload-template.csv', Papa.unparse({ fields: [...UPLOAD_COLUMNS], data: [example] }))
}

export function exportContactsCsv(rows: ContactRow[], filename: string) {
  const data = rows.map((c) => ({
    hr_name: c.hr_name,
    phone: c.phone,
    email: c.email ?? '',
    company: c.company,
    interview_mode: c.interview_mode ?? '',
    hr_count: c.hr_count,
    transport: c.transport ?? '',
    internship: c.internship ?? '',
    address: c.address ?? '',
    status: c.status,
    follow_up_date: c.follow_up_date ?? '',
    owner: c.owner_name,
    team: c.team_name ?? '',
    updated_at: c.updated_at,
  }))
  downloadFile(filename, Papa.unparse(data))
}

/** "HR Name" / "hr name" / "HR_Name" → "hr_name" so headers match our columns. */
export function normalizeHeader(h: string) {
  return h.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

/** Read a CSV or Excel file into rows of { column: value }. */
export async function parseSpreadsheet(file: File): Promise<Record<string, string>[]> {
  const name = file.name.toLowerCase()
  if (name.endsWith('.csv')) return parseCsvText(await file.text())
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const XLSX = await import('xlsx') // loaded only when needed (it's a big library)
    const wb = XLSX.read(await file.arrayBuffer())
    const sheet = wb.Sheets[wb.SheetNames[0]]
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', raw: false })
    return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [normalizeHeader(k), String(v ?? '')])))
  }
  throw new Error('Please choose a .csv or .xlsx file')
}

export function parseCsvText(text: string): Record<string, string>[] {
  const result = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: 'greedy', transformHeader: normalizeHeader })
  return result.data
}
