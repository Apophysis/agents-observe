import { useUIStore } from '@/stores/ui-store'
import { Button } from '@/components/ui/button'
import { LogsModal } from './logs-modal'
import { AgentCombobox } from './agent-combobox'
import { ExportMenu } from './export-menu'
import { AlertsMenu } from './alerts-menu'
import { UsageChip } from './usage-chip'
import { ReplayButton } from './replay-bar'
import { ImproveButton } from '@/components/improve/improve-dialog'
import { ArrowDownToLine, SquarePen, BarChart3, ChevronsDownUp, ChevronsUpDown } from 'lucide-react'

export function ScopeBar() {
  const {
    selectedSessionId,
    autoFollow,
    setAutoFollow,
    expandedEventIds,
    collapseAllEvents,
    requestExpandAll,
    setEditingSessionId,
  } = useUIStore()

  // Only a selected session is required. Unassigned sessions route as
  // `#/_/<sessionId>` with no project, so selectedProjectId is null — gating
  // on it here hid the whole bar (agent combobox + session icons) on those
  // sessions. The bar's contents only depend on the session.
  if (!selectedSessionId) return null

  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-border min-h-[40px]">
      <AgentCombobox />

      <div className="flex items-center gap-1 shrink-0">
        {/* Token / cost totals (hidden when unavailable) */}
        <UsageChip sessionId={selectedSessionId} />
        {/* Alerts (hidden when the session is clean) */}
        <AlertsMenu sessionId={selectedSessionId} />
        {/* Follow */}
        <Button
          variant={autoFollow ? 'default' : 'ghost'}
          size="icon"
          className="h-7 w-7"
          onClick={() => setAutoFollow(!autoFollow)}
          title={autoFollow ? 'Auto-follow enabled' : 'Auto-follow disabled'}
        >
          <ArrowDownToLine className="h-3.5 w-3.5" />
        </Button>
        {/* Expand/Collapse */}
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => {
            if (expandedEventIds.size > 0) {
              collapseAllEvents()
            } else {
              requestExpandAll()
            }
          }}
          title={expandedEventIds.size > 0 ? 'Collapse all' : 'Expand all'}
        >
          {expandedEventIds.size > 0 ? (
            <ChevronsDownUp className="h-3.5 w-3.5" />
          ) : (
            <ChevronsUpDown className="h-3.5 w-3.5" />
          )}
        </Button>
        {/* Replay */}
        <ReplayButton sessionId={selectedSessionId} />
        {/* Improve */}
        <ImproveButton scope={{ sessionId: selectedSessionId }} />
        {/* Logs */}
        <LogsModal />
        {/* Stats */}
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={() => setEditingSessionId(selectedSessionId, 'stats')}
          title="Session stats"
        >
          <BarChart3 className="h-3.5 w-3.5" />
        </Button>
        {/* Export */}
        <ExportMenu sessionId={selectedSessionId} />
        {/* Edit */}
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={() => setEditingSessionId(selectedSessionId)}
          title="Edit session"
        >
          <SquarePen className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}
