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
    costCents: null,
  },
  previous: null,
  findings: [
    {
      id: 'tool-failure:x',
      kind: 'tool-failure',
      severity: 'high',
      title: 'Bash fails: Cannot find module "…"',
      tool: 'Bash',
      count: 2,
      sessions: 1,
      suggestion: 'Fix the import path.',
      examples: [{ sessionId: 's1', eventId: 7, input: 'node run.js', error: 'boom' }],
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
})
