/**
 * Columns of the import template (backend import.service.ts IMPORT_COLUMNS). Values use the
 * backend's vocabulary: interview_mode Online or Offline, transport None, Own or Required,
 * internship Yes or No. The template itself comes from the backend (getImportTemplate).
 */
export const UPLOAD_COLUMNS = ['hr_name', 'phone', 'email', 'company', 'interview_mode', 'hr_count', 'transport', 'internship', 'address'] as const

/** Make the browser download a text file. */
export function downloadFile(filename: string, text: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/** Saves a CSV the backend produced (it already starts with a UTF-8 byte-order mark). */
export function downloadCsv(file: { fileName: string; csv: string }) {
  downloadFile(file.fileName, file.csv)
}

/** Largest file the import accepts (the backend allows 3,000,000 characters and 5,000 rows). */
export const MAX_IMPORT_CHARS = 3_000_000
export const MAX_IMPORT_ROWS = 5000
