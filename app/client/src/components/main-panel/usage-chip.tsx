import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Coins } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useEvents } from '@/hooks/use-events'
import { useAgents } from '@/hooks/use-agents'
import { useUIStore } from '@/stores/ui-store'
import { getAgentDisplayName } from '@/lib/agent-utils'
import { formatCostCents, formatTokens, usageDetail, usageShortLabel } from '@/lib/usage-format'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

/** Re-check usage this often while the session is live. The server only
 *  re-parses when the transcript changed, so idle sessions cost a stat(). */
const LIVE_REFETCH_MS = 2 * 60_000

/**
 * Scope-bar chip with the session's token / cost totals and a per-agent
 * breakdown on hover. Hidden when usage isn't available (no transcript,
 * unsupported agent class, transcript stats disabled).
 */
export function UsageChip({ sessionId }: { sessionId: string }) {
  const { data: session } = useQuery({
    queryKey: ['session', sessionId],
    queryFn: () => api.getSession(sessionId),
    staleTime: 30_000,
  })
  const active = session?.status === 'active'

  const { data: usage } = useQuery({
    queryKey: ['usage', sessionId],
    queryFn: () => api.getSessionUsage(sessionId),
    staleTime: 60_000,
    retry: false,
    refetchInterval: active ? LIVE_REFETCH_MS : false,
    // Seed from the session row's cached copy so the chip shows instantly.
    placeholderData: session?.usage ?? undefined,
  })

  const { data: events } = useEvents(sessionId)
  const agents = useAgents(sessionId, events)
  const selectAgent = useUIStore((s) => s.setSelectedAgentIds)

  const rows = useMemo(() => {
    if (!usage) return []
    const byId = new Map(agents.map((a) => [a.id, a]))
    return Object.entries(usage.agents)
      .map(([id, u]) => {
        const agent = byId.get(id)
        const name = agent ? getAgentDisplayName(agent) : id === sessionId ? 'Main' : id.slice(0, 8)
        return { id, name, ...u, total: u.inputTokens + u.outputTokens }
      })
      .filter((r) => r.total > 0)
      .sort((a, b) => (b.costCents ?? 0) - (a.costCents ?? 0) || b.total - a.total)
  }, [usage, agents, sessionId])

  if (!usage) return null

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="flex items-center gap-1 h-7 px-1.5 text-xs tabular-nums text-muted-foreground cursor-default"
          aria-label={`Session usage: ${usageDetail(usage)}`}
        >
          <Coins className="h-3.5 w-3.5" />
          {usageShortLabel(usage)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" className="text-xs p-2 max-w-sm">
        <div className="font-medium mb-1">{usageDetail(usage)}</div>
        {rows.length > 1 && (
          <table className="w-full">
            <thead>
              <tr className="opacity-60 text-left">
                <th className="font-normal pr-3">Agent</th>
                <th className="font-normal pr-3 text-right">Tokens</th>
                <th className="font-normal text-right">Cost</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="pr-3 truncate max-w-[180px]">
                    <button
                      className="hover:underline cursor-pointer text-left"
                      onClick={() => selectAgent([r.id])}
                    >
                      {r.name}
                    </button>
                  </td>
                  <td className="pr-3 text-right tabular-nums">{formatTokens(r.total)}</td>
                  <td className="text-right tabular-nums">{formatCostCents(r.costCents) ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="opacity-50 mt-1">Input includes cache reads and writes.</div>
      </TooltipContent>
    </Tooltip>
  )
}
