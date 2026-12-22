import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ClipboardCopy, Download, Lightbulb, Send, Trash2, Wrench, X } from 'lucide-react'
import {
  api,
  type FixImpact,
  type ImprovementKind,
  type RetroData,
  type RetroFinding,
  type RetroScope,
} from '@/lib/api-client'
import { useUIStore } from '@/stores/ui-store'
import { downloadText } from '@/lib/session-export'
import { formatPercent } from '@/lib/analytics-utils'
import { formatCostCents } from '@/lib/usage-format'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const SEVERITY_STYLE: Record<RetroFinding['severity'], string> = {
  high: 'border-red-500/40 text-red-600 dark:text-red-400',
  medium: 'border-amber-500/40 text-amber-600 dark:text-amber-400',
  low: 'border-border text-muted-foreground',
}

/**
 * Improve button + dialog. Shows the retro for a session or a window of
 * sessions: metrics (with trend vs the previous period), recurring problems
 * with a suggested fix each, and a ready-to-paste prompt. The same brief
 * backs `/observe improve`, which has Claude apply the fixes.
 */
export function ImproveButton({
  scope,
  variant = 'icon',
}: {
  scope: RetroScope
  variant?: 'icon' | 'label'
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {variant === 'icon' ? (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={() => setOpen(true)}
          title="Improve: find recurring problems and how to fix them"
        >
          <Lightbulb className="h-3.5 w-3.5" />
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1 text-xs"
          onClick={() => setOpen(true)}
          title="Find recurring problems across these sessions and how to fix them"
        >
          <Lightbulb className="h-3.5 w-3.5" /> Improve
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        {open && <ImproveDialogBody scope={scope} onNavigate={() => setOpen(false)} />}
      </Dialog>
    </>
  )
}

function scopeKey(scope: RetroScope) {
  return 'sessionId' in scope
    ? ['retro', 'session', scope.sessionId]
    : ['retro', 'window', scope.days, scope.projectId ?? 'all']
}

/** The slash command that applies this scope's fixes from Claude Code. */
export function improveCommandFor(scope: RetroScope): string {
  if ('sessionId' in scope) return '/observe improve'
  return scope.projectId != null
    ? `/observe improve project ${scope.days}`
    : `/observe improve all ${scope.days}`
}

function ImproveDialogBody({ scope, onNavigate }: { scope: RetroScope; onNavigate: () => void }) {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: scopeKey(scope),
    queryFn: () => api.getRetro(scope),
    staleTime: 30_000,
  })

  return (
    <DialogContent
      aria-describedby={undefined}
      className="w-[760px] max-w-[92vw] max-h-[85vh] flex flex-col p-0"
    >
      <div className="flex items-center gap-2 px-5 pt-5 pb-3 border-b border-border">
        <Lightbulb className="h-4 w-4 text-amber-500" />
        <DialogTitle className="text-base">Improve</DialogTitle>
        <span className="text-xs text-muted-foreground">
          {'sessionId' in scope ? 'this session' : `last ${scope.days} days`}
        </span>
        <div className="flex-1" />
        <DialogClose className="text-muted-foreground hover:text-foreground cursor-pointer">
          <X className="h-4 w-4" />
        </DialogClose>
      </div>
      <div className="flex-1 overflow-y-auto px-5 py-4">
        {isLoading && <p className="text-sm text-muted-foreground">Analyzing sessions…</p>}
        {isError && (
          <p className="text-sm text-destructive-foreground">
            Failed to analyze: {(error as Error)?.message}
          </p>
        )}
        {data && <RetroView data={data} scope={scope} onNavigate={onNavigate} />}
      </div>
    </DialogContent>
  )
}

function Trend({
  cur,
  prev,
  lowerIsBetter = true,
}: {
  cur: number | null
  prev: number | null
  lowerIsBetter?: boolean
}) {
  if (cur == null || prev == null || cur === prev) return null
  const better = lowerIsBetter ? cur < prev : cur > prev
  return (
    <span
      className={cn(
        'ml-1 text-[10px]',
        better ? 'text-green-600 dark:text-green-400' : 'text-red-500',
      )}
      title="Compared with the previous period of the same length"
    >
      {cur < prev ? '↓' : '↑'}
    </span>
  )
}

function Metric({
  label,
  value,
  cur,
  prev,
}: {
  label: string
  value: string
  cur?: number | null
  prev?: number | null
}) {
  return (
    <div className="rounded-md border border-border px-2.5 py-1.5">
      <div className="text-[10px] text-muted-foreground">{label}</div>
      <div className="text-sm font-semibold tabular-nums">
        {value}
        {cur !== undefined && prev !== undefined && <Trend cur={cur} prev={prev} />}
      </div>
    </div>
  )
}

function RetroView({
  data,
  scope,
  onNavigate,
}: {
  data: RetroData
  scope: RetroScope
  onNavigate: () => void
}) {
  const m = data.metrics
  const p = data.previous
  const openSession = useUIStore((s) => s.openSession)
  const setScrollToEventId = useUIStore((s) => s.setScrollToEventId)
  const setAutoFollow = useUIStore((s) => s.setAutoFollow)
  const [copied, setCopied] = useState(false)

  function goTo(sessionId: string, eventId: number) {
    onNavigate()
    openSession(null, null, sessionId)
    setAutoFollow(false)
    // Wait for the session's events to load before scrolling to the row.
    setTimeout(() => setScrollToEventId(eventId), 600)
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(data.prompt)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard blocked (insecure context) — the download still works.
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Metric label="Sessions" value={String(m.sessions)} />
        <Metric
          label="Failure rate"
          value={formatPercent(m.failureRate)}
          cur={m.failureRate}
          prev={p?.failureRate}
        />
        <Metric label="Retry loops" value={String(m.loops)} cur={m.loops} prev={p?.loops} />
        <Metric
          label="Loop cost (est.)"
          value={m.wastedCostCents ? `≈${formatCostCents(m.wastedCostCents)}` : '—'}
          cur={m.wastedCostCents}
          prev={p?.wastedCostCents}
        />
        <Metric
          label="Permission prompts"
          value={String(m.permissionPrompts)}
          cur={m.permissionPrompts}
          prev={p?.permissionPrompts}
        />
        <Metric
          label="Denials"
          value={String(m.permissionDenials)}
          cur={m.permissionDenials}
          prev={p?.permissionDenials}
        />
        <Metric
          label="Early compactions"
          value={String(m.earlyCompactions)}
          cur={m.earlyCompactions}
          prev={p?.earlyCompactions}
        />
        <Metric label="Known cost" value={formatCostCents(m.costCents) ?? '—'} />
      </div>

      {data.fixes.length > 0 && <FixList fixes={data.fixes} />}

      {data.findings.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No recurring problems found. Nothing to change right now.
        </p>
      ) : (
        <ol className="flex flex-col gap-2">
          {data.findings.map((f) => (
            <li key={f.id} className="rounded-md border border-border p-3">
              <div className="flex items-start gap-2">
                <span
                  className={cn(
                    'text-[10px] uppercase tracking-wide px-1.5 py-px rounded border shrink-0 mt-0.5',
                    SEVERITY_STYLE[f.severity],
                  )}
                >
                  {f.severity}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium break-words">{f.title}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {f.count}× in {f.sessions} session{f.sessions === 1 ? '' : 's'}
                    {f.costCents ? ` · ≈${formatCostCents(f.costCents)}` : ''}
                  </div>
                  {f.fixedBy && (
                    <div className="text-[11px] mt-1 text-amber-600 dark:text-amber-400">
                      Still happening after the fix of {shortDate(f.fixedBy.appliedAt)} (“
                      {f.fixedBy.title}”). Revise that fix.
                    </div>
                  )}
                  <div className="text-xs mt-1">{f.suggestion}</div>
                  {f.examples.length > 0 && (
                    <ul className="mt-1.5 flex flex-col gap-0.5">
                      {f.examples.map((e) => (
                        <li key={`${e.sessionId}-${e.eventId}`} className="text-[11px] min-w-0">
                          <button
                            className="text-left hover:underline cursor-pointer text-muted-foreground w-full truncate"
                            onClick={() => goTo(e.sessionId, e.eventId)}
                            title="Open this event"
                          >
                            <span className="font-mono text-foreground/80">
                              {e.input || '(no input)'}
                            </span>
                            {e.error && <span> → {e.error}</span>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <MarkFixed finding={f} />
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}

      {!('sessionId' in scope) && <DigestPanel />}

      <div className="rounded-md border border-border bg-muted/30 p-3 flex flex-col gap-2">
        <div className="text-xs font-medium">Close the loop</div>
        <p className="text-xs text-muted-foreground">
          Run <code className="font-mono text-foreground">{improveCommandFor(scope)}</code> in
          {'sessionId' in scope || scope.projectId == null
            ? ' Claude Code'
            : ' a Claude Code session in this project'}{' '}
          to have Claude propose and apply these fixes (it asks before editing) and record them, or
          mark a finding as fixed yourself. Each recorded fix is then measured before vs after, so
          you can see which ones worked.
        </p>
        <div className="flex gap-2">
          <Button size="sm" className="h-7 gap-1 text-xs" onClick={copyPrompt}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <ClipboardCopy className="h-3.5 w-3.5" />}
            {copied ? 'Copied' : 'Copy prompt'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 text-xs"
            onClick={() => downloadText(data.prompt, 'agent-improvement-retro.md', 'text/markdown')}
          >
            <Download className="h-3.5 w-3.5" /> Download .md
          </Button>
        </div>
      </div>
    </div>
  )
}

function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const KIND_LABEL: Record<ImprovementKind, string> = {
  'claude-md-rule': 'CLAUDE.md rule',
  'allow-rule': 'Allow rule',
  'env-fix': 'Environment fix',
  other: 'Other',
}

/** Default fix kind for a finding: allow rules for prompts, rules otherwise. */
function defaultKind(f: RetroFinding): ImprovementKind {
  if (f.kind === 'permission-prompt') return 'allow-rule'
  if (f.kind === 'tool-failure') return 'env-fix'
  return 'claude-md-rule'
}

const VERDICT: Record<FixImpact['verdict'], { label: string; className: string }> = {
  improved: {
    label: 'Improved',
    className: 'text-green-600 dark:text-green-400 border-green-500/40',
  },
  'no-change': { label: 'No clear change', className: 'text-muted-foreground border-border' },
  worse: { label: 'Got worse', className: 'text-red-600 dark:text-red-400 border-red-500/40' },
  'too-early': { label: 'Too early', className: 'text-muted-foreground border-border' },
  'no-baseline': { label: 'No baseline', className: 'text-muted-foreground border-border' },
}

function sideText(s: FixImpact['before']): string {
  return `${s.count} in ${s.sessions} session${s.sessions === 1 ? '' : 's'}`
}

function useInvalidateRetro() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: ['retro'] })
}

/** Recorded fixes with their before/after measurement. */
function FixList({ fixes }: { fixes: FixImpact[] }) {
  const invalidate = useInvalidateRetro()
  const remove = useMutation({ mutationFn: api.deleteImprovement, onSuccess: invalidate })
  return (
    <section>
      <h3 className="text-xs font-medium mb-1.5">Applied fixes</h3>
      <ul className="flex flex-col gap-1.5">
        {fixes.map((f) => {
          const v = VERDICT[f.verdict]
          return (
            <li
              key={f.id}
              className="rounded-md border border-border px-3 py-2 flex gap-2 items-start"
            >
              <span
                className={cn(
                  'text-[10px] px-1.5 py-px rounded border shrink-0 mt-0.5 whitespace-nowrap',
                  v.className,
                )}
              >
                {v.label}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm break-words">
                  {f.title}{' '}
                  <span className="text-[11px] text-muted-foreground">
                    {KIND_LABEL[f.kind]} · {shortDate(f.appliedAt)}
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground break-words">
                  {f.measure}: {sideText(f.before)} before → {sideText(f.after)} after
                </div>
              </div>
              <button
                className="text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
                title="Delete this fix record"
                onClick={() => remove.mutate(f.id)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** "Mark as fixed" — records a fix against a finding from the dashboard. */
function MarkFixed({ finding }: { finding: RetroFinding }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<ImprovementKind>(defaultKind(finding))
  const invalidate = useInvalidateRetro()
  const save = useMutation({
    mutationFn: api.createImprovement,
    onSuccess: () => {
      setOpen(false)
      setTitle('')
      invalidate()
    },
  })
  // A fix belongs to a project; the server resolves it from a session.
  const sessionId = finding.examples[0]?.sessionId
  if (!sessionId) return null

  if (!open) {
    return (
      <button
        className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
        onClick={() => setOpen(true)}
      >
        <Wrench className="h-3 w-3" /> Mark as fixed
      </button>
    )
  }
  return (
    <form
      className="mt-2 flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (!title.trim()) return
        save.mutate({
          title: title.trim(),
          kind,
          sessionId,
          findingId: finding.id,
          findingTitle: finding.title,
        })
      }}
    >
      <select
        className="h-7 rounded-md border border-border bg-background px-1.5 text-xs"
        value={kind}
        onChange={(e) => setKind(e.target.value as ImprovementKind)}
        aria-label="Kind of fix"
      >
        {(Object.keys(KIND_LABEL) as ImprovementKind[]).map((k) => (
          <option key={k} value={k}>
            {KIND_LABEL[k]}
          </option>
        ))}
      </select>
      <input
        className="h-7 flex-1 min-w-[180px] rounded-md border border-border bg-background px-2 text-xs"
        placeholder="What did you change? e.g. Stop after two identical failures"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <Button
        type="submit"
        size="sm"
        className="h-7 text-xs"
        disabled={!title.trim() || save.isPending}
      >
        Save
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 text-xs"
        onClick={() => setOpen(false)}
      >
        Cancel
      </Button>
    </form>
  )
}

/** Digest schedule status + "send now" (window retros only). */
function DigestPanel() {
  const queryClient = useQueryClient()
  const { data } = useQuery({ queryKey: ['digests'], queryFn: api.getDigests, staleTime: 30_000 })
  const run = useMutation({
    mutationFn: api.runDigest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['digests'] }),
  })
  if (!data) return null
  const last = run.data ?? data.state.last
  return (
    <div className="rounded-md border border-border p-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <div className="min-w-0 flex-1 text-xs">
        <div className="font-medium">Retro digest</div>
        <div className="text-muted-foreground">
          {data.intervalDays > 0 ? `Every ${data.intervalDays} days` : 'Schedule off'}
          {data.webhookConfigured ? ', also sent to your webhook' : ''}.{' '}
          {last ? `Last: ${shortDate(last.generatedAt)}` : 'None yet'}
          {last?.webhook.status === 'failed' ? ` (webhook failed: ${last.webhook.detail})` : ''}.
          Saved in <code className="font-mono break-all">{data.dir}</code>
        </div>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="h-7 gap-1 text-xs"
        onClick={() => run.mutate()}
        disabled={run.isPending}
      >
        <Send className="h-3.5 w-3.5" /> {run.isPending ? 'Generating…' : 'Generate now'}
      </Button>
    </div>
  )
}
