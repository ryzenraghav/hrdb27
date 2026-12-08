import { Ban } from 'lucide-react'
import { STATUS_BADGE, type Status } from '../../lib/constants'

/** Small coloured pill showing a contact's status. */
export function StatusBadge({ status }: { status: Status }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${STATUS_BADGE[status]}`}>
      {status === 'Blacklisted' && <Ban className="size-3" />}
      {status}
    </span>
  )
}

/** Big red warning shown on blacklisted contacts. */
export function BlacklistBanner() {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
      <Ban className="size-5 shrink-0 text-red-600" />
      <p>
        <span className="font-semibold">Do not contact.</span> This HR has been blacklisted.
      </p>
    </div>
  )
}
