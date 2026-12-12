import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { STATUS_GROUPS } from '../lib/constants'
import type { ByStatus } from '../lib/types'
import { EmptyState } from './ui/States'

/** One row of the chart/table: a member (or team) and their contacts per status. */
export interface GroupedCounts {
  id: string
  name: string
  total: number
  counts: ByStatus
}

/** One horizontal bar per member/team, split into coloured status groups. */
export function StatusStackedChart({ data }: { data: GroupedCounts[] }) {
  if (data.length === 0) return <EmptyState title="Nothing to chart yet" />

  // Recharts wants: [{ name: 'Kavya', 'Not started': 3, 'In progress': 5, ... }, ...]
  const rows = data.map((d) => ({
    name: d.name,
    ...Object.fromEntries(STATUS_GROUPS.map((g) => [g.label, g.statuses.reduce((sum, s) => sum + d.counts[s], 0)])),
  }))

  return (
    <div style={{ height: Math.max(220, data.length * 44 + 80) }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} layout="vertical" margin={{ top: 8, right: 16, bottom: 8, left: 8 }} barCategoryGap={10}>
          <CartesianGrid horizontal={false} stroke="#e2e8f0" />
          <XAxis type="number" allowDecimals={false} tick={{ fontSize: 12, fill: '#64748b' }} axisLine={false} tickLine={false} />
          <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 12, fill: '#334155' }} axisLine={false} tickLine={false} />
          <Tooltip cursor={{ fill: '#f1f5f9' }} contentStyle={{ borderRadius: 12, border: '1px solid #e2e8f0', fontSize: 12 }} />
          <Legend itemSorter={null} iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12, paddingTop: 8 }} />
          {STATUS_GROUPS.map((g, i) => (
            <Bar
              key={g.key}
              dataKey={g.label}
              stackId="s"
              fill={g.color}
              radius={i === STATUS_GROUPS.length - 1 ? [0, 4, 4, 0] : 0}
              stroke="#fff"
              strokeWidth={1}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

/** Same data as a table (for exact numbers + screen readers). */
export function GroupedCountsTable({ data, nameLabel }: { data: GroupedCounts[]; nameLabel: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
          <tr>
            <th className="px-4 py-3">{nameLabel}</th>
            <th className="px-4 py-3 text-right">Total</th>
            {STATUS_GROUPS.map((g) => (
              <th key={g.key} className="px-4 py-3 text-right whitespace-nowrap">
                <span className="mr-1.5 inline-block size-2 rounded-full" style={{ background: g.color }} />
                {g.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {data.map((d) => (
            <tr key={d.id} className="hover:bg-slate-50">
              <td className="px-4 py-3 font-medium whitespace-nowrap text-slate-900">{d.name}</td>
              <td className="px-4 py-3 text-right font-semibold tabular-nums">{d.total}</td>
              {STATUS_GROUPS.map((g) => (
                <td key={g.key} className="px-4 py-3 text-right text-slate-600 tabular-nums">
                  {g.statuses.reduce((sum, s) => sum + d.counts[s], 0)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
