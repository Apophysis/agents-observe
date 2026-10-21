import { describe, it, expect, beforeEach } from 'vitest'
import { useUIStore } from './ui-store'
import type { ParsedEvent } from '@/types'

const raw: ParsedEvent[] = [1, 2, 3, 4, 5].map((id) => ({
  id,
  agentId: 'a',
  hookName: 'X',
  timestamp: id * 1000,
  payload: {},
}))

beforeEach(() => {
  useUIStore.getState().stopReplay()
  useUIStore.setState({ rewindMode: false, frozenEvents: null, autoFollow: false })
})

describe('replay', () => {
  it('starts playing from zero events, in rewind layout, following new rows', () => {
    useUIStore.getState().startReplay(raw, new Set([1, 2, 4]))
    const s = useUIStore.getState()
    expect(s.replayStops).toEqual([1, 2, 4])
    expect(s.replayCount).toBe(0)
    expect(s.replayPlaying).toBe(true)
    expect(s.rewindMode).toBe(true)
    expect(s.frozenEvents).toBeNull()
    expect(s.autoFollow).toBe(true)
  })

  it('clamps positions and stops playing at the end', () => {
    const st = useUIStore.getState()
    st.startReplay(raw, new Set([1, 2, 4]))
    st.setReplayPos(2)
    expect(useUIStore.getState().replayCount).toBe(2)
    st.setReplayPos(99)
    expect(useUIStore.getState()).toMatchObject({
      replayPos: 3,
      replayCount: 5,
      replayPlaying: false,
    })
    st.setReplayPos(-4)
    expect(useUIStore.getState().replayPos).toBe(0)
  })

  it('play at the end restarts from the beginning', () => {
    const st = useUIStore.getState()
    st.startReplay(raw, new Set([1, 2, 4]))
    st.setReplayPos(3)
    st.setReplayPlaying(true)
    expect(useUIStore.getState()).toMatchObject({ replayPos: 0, replayPlaying: true })
  })

  it('stopping restores the pre-replay follow state and leaves rewind', () => {
    const st = useUIStore.getState()
    st.startReplay(raw, new Set([1]))
    st.stopReplay()
    expect(useUIStore.getState()).toMatchObject({
      replayEvents: null,
      rewindMode: false,
      autoFollow: false,
    })
  })

  it('switching sessions ends the replay', () => {
    useUIStore.setState({ selectedSessionId: 's1' })
    useUIStore.getState().startReplay(raw, new Set([1]))
    useUIStore.getState().setSelectedSessionId('s2')
    expect(useUIStore.getState().replayEvents).toBeNull()
    expect(useUIStore.getState().rewindMode).toBe(false)
  })

  it('exiting rewind from the timeline also ends the replay', () => {
    useUIStore.getState().startReplay(raw, new Set([1]))
    useUIStore.getState().exitRewindMode()
    expect(useUIStore.getState().replayEvents).toBeNull()
  })
})
