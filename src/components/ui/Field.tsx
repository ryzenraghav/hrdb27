import type { InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react'

// Shared label + error message wrapper so every form field looks the same.
interface FieldProps {
  label: string
  error?: string
  required?: boolean
  hint?: string
  children: ReactNode
  htmlFor: string
}

export function Field({ label, error, required, hint, children, htmlFor }: FieldProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-slate-700">
        {label}
        {required && <span className="ml-0.5 text-red-500">*</span>}
      </label>
      {children}
      {error ? (
        <p className="text-xs font-medium text-red-600" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-slate-500">{hint}</p>
      ) : null}
    </div>
  )
}

const base =
  'block rounded-lg border-0 bg-white px-3 text-sm text-slate-900 shadow-sm ring-1 ring-inset placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:outline-none disabled:bg-slate-50'

function ring(invalid?: boolean) {
  return invalid ? 'ring-red-300 focus:ring-red-500' : 'ring-slate-300 focus:ring-brand-500'
}

export function Input({ invalid, className = '', ...rest }: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return <input className={`${base} h-10 w-full ${ring(invalid)} ${className}`} aria-invalid={invalid || undefined} {...rest} />
}

export function Select({ invalid, className = '', children, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean }) {
  return (
    <select className={`${base} h-10 pr-8 ${/(^|\s)w-/.test(className) ? '' : 'w-full'} ${ring(invalid)} ${className}`} aria-invalid={invalid || undefined} {...rest}>
      {children}
    </select>
  )
}

export function Textarea({ invalid, className = '', ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }) {
  return <textarea className={`${base} w-full py-2 ${ring(invalid)} ${className}`} rows={3} {...rest} />
}
