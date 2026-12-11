import { Link } from 'react-router-dom'
import { Button } from '../components/ui/Button'

// Shown for unknown URLs AND for pages your role can't open
// (we don't say "forbidden" — we just say it doesn't exist).
export default function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="text-sm font-semibold text-brand-600">404</p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="mt-2 text-sm text-slate-500">This page doesn't exist or you don't have access to it.</p>
      <Link to="/" className="mt-6">
        <Button variant="secondary">Go to your dashboard</Button>
      </Link>
    </div>
  )
}
