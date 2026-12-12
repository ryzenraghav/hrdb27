import { Link } from 'react-router-dom'
import { Download, Info, Plus } from 'lucide-react'
import { Button } from '../components/ui/Button'
import { Card, PageHeader } from '../components/ui/Card'
import { useCurrentUser } from '../context/AuthContext'
import { UPLOAD_COLUMNS, downloadTemplate } from '../lib/csv'

/**
 * Bulk import is NOT available yet: the backend has no import endpoint (it offers single-contact
 * create, and upload records for EDs and admins). Rather than import row by row from the browser,
 * this page stays visible, explains that, and offers the template so sheets can be prepared.
 */
export default function UploadPage() {
  const me = useCurrentUser()
  const contactsPath = me.role === 'admin' ? '/admin/contacts' : me.role === 'ed' ? '/ed/contacts' : '/contacts'

  return (
    <>
      <PageHeader
        title="Upload contacts"
        subtitle="Add many HR contacts at once from a CSV, Excel file or Google Sheet."
        actions={
          <Button variant="secondary" icon={<Download className="size-4" />} onClick={downloadTemplate}>
            Download template
          </Button>
        }
      />

      <Card className="max-w-3xl p-6">
        <div className="flex gap-3">
          <Info className="mt-0.5 size-5 shrink-0 text-amber-500" />
          <div className="space-y-3 text-sm text-slate-700">
            <p className="font-medium text-slate-900">Importing a sheet is not available yet.</p>
            <p>
              HRDB's server cannot import a whole sheet yet. Until it can, add contacts one at a time. Duplicate phone numbers and emails are still
              refused there, as they will be on import.
            </p>
            <p>
              You can prepare your sheet now: download the template and fill in one contact per row, with these columns:{' '}
              <span className="font-mono text-xs text-slate-600">{UPLOAD_COLUMNS.join(', ')}</span>. Use Online or Offline for interview_mode, None,
              Own or Required for transport, and Yes or No for internship.
            </p>
            <Link to={contactsPath}>
              <Button icon={<Plus className="size-4" />}>Add contacts one by one</Button>
            </Link>
          </div>
        </div>
      </Card>
    </>
  )
}
