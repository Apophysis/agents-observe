import { describe, it, expect, vi, afterEach } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import { renderWithProviders } from '@/test/test-utils'
import { ImproveButton, improveCommandFor } from './improve-dialog'
import { api, type RetroData } from '@/lib/api-client'

afterEach(() => vi.restoreAllMocks())

const retro: RetroData = {
  scope: { sessionId: 's1', until: 0 },
  metrics: {
    sessions: 1,
    toolCalls: 4,
    toolFailures: 2,
    failureRate: 0.5,
    loops: 1,
    permissionPrompts: 0,
    permissionDenials: 0,
    slowTools: 0,
    earlyCompactions: 0,
    costCents: null,
    wastedCostCents: 120,
  },
  previous: null,
  findings: [
    {
      id: 'f_0123456789',
      kind: 'tool-failure',
      severity: 'high',
      title: 'Bash fails: Cannot find module "…"',
      tool: 'Bash',
      count: 2,
      sessions: 1,
      suggestion: 'Fix the import path.',
      examples: [{ sessionId: 's1', eventId: 7, input: 'node run.js', error: 'boom' }],
      costCents: 120,
      fixedBy: { id: 3, title: 'Use the repo-root path', appliedAt: Date.UTC(2026, 11, 3) },
    },
  ],
  fixes: [
    {
      id: 3,
      projectId: 1,
      kind: 'claude-md-rule',
      title: 'Use the repo-root path',
      detail: null,
      findingId: 'f_0123456789',
      findingTitle: 'Bash fails: Cannot find module "…"',
      sessionId: 's0',
      appliedAt: Date.UTC(2026, 11, 3),
      createdAt: Date.UTC(2026, 11, 3),
      measure: 'Bash fails: Cannot find module "…"',
      windowMs: 1,
      before: { count: 11, sessions: 6, perSession: 11 / 6 },
      after: { count: 2, sessions: 5, perSession: 0.4 },
      verdict: 'improved',
    },
  ],
  prompt: '# Agent improvement retro\n',
}

describe('improveCommandFor', () => {
  it('maps scopes to the slash command', () => {
    expect(improveCommandFor({ sessionId: 's' })).toBe('/observe improve')
    expect(improveCommandFor({ days: 7, projectId: 3 })).toBe('/observe improve project 7')
    expect(improveCommandFor({ days: 30 })).toBe('/observe improve all 30')
  })
})

describe('ImproveButton', () => {
  it('loads the retro on open and shows findings and the command', async () => {
    const getRetro = vi.spyOn(api, 'getRetro').mockResolvedValue(retro)
    renderWithProviders(<ImproveButton scope={{ sessionId: 's1' }} />)
    expect(getRetro).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTitle(/Improve/))
    expect(await screen.findByText('Bash fails: Cannot find module "…"')).toBeInTheDocument()
    expect(getRetro).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(screen.getByText('Fix the import path.')).toBeInTheDocument()
    expect(screen.getByText('/observe improve')).toBeInTheDocument()
    expect(screen.getByText('50%')).toBeInTheDocument()
  })

  it('shows applied fixes with their measured impact and cost', async () => {
    vi.spyOn(api, 'getRetro').mockResolvedValue(retro)
    renderWithProviders(<ImproveButton scope={{ sessionId: 's1' }} />)
    fireEvent.click(screen.getByTitle(/Improve/))

    expect(await screen.findByText('Improved')).toBeInTheDocument()
    expect(screen.getByText(/11 in 6 sessions before → 2 in 5 sessions after/)).toBeInTheDocument()
    expect(screen.getByText(/Still happening after the fix/)).toBeInTheDocument()
    expect(screen.getAllByText(/≈\$1\.20/).length).toBeGreaterThan(0)
  })

  it('records a fix from "Mark as fixed"', async () => {
    vi.spyOn(api, 'getRetro').mockResolvedValue(retro)
    const create = vi.spyOn(api, 'createImprovement').mockResolvedValue({} as never)
    renderWithProviders(<ImproveButton scope={{ sessionId: 's1' }} />)
    fireEvent.click(screen.getByTitle(/Improve/))

    fireEvent.click(await screen.findByText('Mark as fixed'))
    fireEvent.change(screen.getByPlaceholderText(/What did you change/), {
      target: { value: 'Run scripts from the repo root' },
    })
    fireEvent.click(screen.getByText('Save'))
    await vi.waitFor(() => expect(create).toHaveBeenCalled())
    expect(create.mock.calls[0][0]).toEqual({
      title: 'Run scripts from the repo root',
      kind: 'env-fix',
      sessionId: 's1',
      findingId: 'f_0123456789',
      findingTitle: 'Bash fails: Cannot find module "…"',
    })
  })

  it('offers the digest on window retros only', async () => {
    vi.spyOn(api, 'getRetro').mockResolvedValue({ ...retro, scope: { until: 0, since: 0 } })
    const getDigests = vi.spyOn(api, 'getDigests').mockResolvedValue({
      intervalDays: 7,
      webhookConfigured: false,
      dir: '/home/u/.agents-observe/data/digests',
      state: { lastRunAt: null, last: null },
      files: [],
    })
    renderWithProviders(<ImproveButton scope={{ days: 7 }} variant="label" />)
    fireEvent.click(screen.getByText('Improve'))
    expect(await screen.findByText('Retro digest')).toBeInTheDocument()
    expect(screen.getByText(/Every 7 days/)).toBeInTheDocument()
    expect(getDigests).toHaveBeenCalled()
  })
})
