import Papa from 'papaparse'

/**
 * Columns of the upload template. Values use the backend's vocabulary: interview_mode Online or
 * Offline, transport None, Own or Required, internship Yes or No. Importing is not available until
 * the backend has an import endpoint; the template lets people prepare their sheets meanwhile.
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

export function downloadTemplate() {
  const example = ['Anand Kumar', '9876543210', 'anand@company.com', 'Zoho', 'Online', '1', 'Own', 'Yes', 'OMR, Chennai']
  downloadFile('hrdb-upload-template.csv', Papa.unparse({ fields: [...UPLOAD_COLUMNS], data: [example] }))
}
