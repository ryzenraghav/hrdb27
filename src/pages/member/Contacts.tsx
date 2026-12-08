import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Plus, Upload } from 'lucide-react'
import { ContactFormModal } from '../../components/contacts/ContactFormModal'
import { ContactTable } from '../../components/contacts/ContactTable'
import { StatusDialog } from '../../components/contacts/StatusDialog'
import { Button } from '../../components/ui/Button'
import { PageHeader } from '../../components/ui/Card'
import { useProfile } from '../../context/AuthContext'
import type { ContactRow } from '../../lib/types'

/** "My contacts": the logged-in person's own contacts (Member and ED). */
export default function MyContacts() {
  const profile = useProfile()
  const [adding, setAdding] = useState(false)
  const [statusFor, setStatusFor] = useState<ContactRow | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const refresh = () => setReloadKey((k) => k + 1)

  const addButton = (
    <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
      Add contact
    </Button>
  )

  return (
    <>
      <PageHeader
        title="My contacts"
        subtitle="HR contacts you own. Tap a status to update it."
        actions={
          <>
            <Link to="/upload">
              <Button variant="secondary" icon={<Upload className="size-4" />}>
                Upload
              </Button>
            </Link>
            {addButton}
          </>
        }
      />

      <ContactTable ownerId={profile.id} onStatusClick={setStatusFor} reloadKey={reloadKey} emptyAction={addButton} />

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={refresh} />
      <StatusDialog contact={statusFor} onClose={() => setStatusFor(null)} onSaved={refresh} />
    </>
  )
}
