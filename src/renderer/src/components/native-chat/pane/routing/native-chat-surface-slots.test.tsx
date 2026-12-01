// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import {
  NativeChatPaneLifetime,
  useNativeChatPaneLifetimeEffect,
  useNativeChatPaneMountedRef
} from '../ownership/native-chat-pane-lifetime'
import { useNativeChatSessionSwapState } from '../ownership/use-native-chat-session-swap-state'
import {
  NativeChatComposerEditorOwner,
  useNativeChatComposerEditor
} from '../../composer/editor/native-chat-composer-editor-owner'
import { useNativeChatTranscriptScroll } from '../../viewport/scroll/use-native-chat-transcript-scroll'
import StarterKit from '@tiptap/starter-kit'
import type { Editor } from '@tiptap/core'
import {
  NativeChatViewTabContext,
  releaseNativeChatViewTabs,
  useNativeChatViewMemory,
  useNativeChatViewState,
  writeNativeChatViewMemory
} from '../ownership/native-chat-view-memory'
import {
  useNativeChatComposerError,
  useNativeChatComposerNotice
} from '../../composer/controls/use-native-chat-composer-notice'
import {
  assignNativeChatSurfaceSlots,
  EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE,
  type ShownNativeChatSurfaceEntry,
  type StructuredAgentSessionTab
} from './native-chat-surface-slots'

function makeEntry(
  id: string,
  overrides: Partial<ShownNativeChatSurfaceEntry> & {
    sessionId?: string
    worktreeId?: string
  } = {}
): ShownNativeChatSurfaceEntry {
  const worktreeId = overrides.worktreeId ?? `wt-${id}`
  const tab: StructuredAgentSessionTab = {
    id: `tab-${id}`,
    worktreeId,
    groupId: overrides.groupId ?? `group-${id}`,
    contentType: 'agent-session',
    entityId: overrides.sessionId ?? `session-${id}`,
    agentSessionAgent: 'claude',
    label: `Chat ${id}`,
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: 0
  }
  return {
    worktreeId,
    tab,
    groupId: overrides.groupId ?? `group-${id}`,
    owner: overrides.owner ?? 'local',
    isActive: overrides.isActive ?? true,
    isFocusedGroup: overrides.isFocusedGroup ?? true,
    preparingHandoff: overrides.preparingHandoff ?? false,
    hasSplitGroups: overrides.hasSplitGroups ?? false,
    handoffId: overrides.handoffId ?? null
  }
}

afterEach(() => {
  cleanup()
})

describe('assignNativeChatSurfaceSlots', () => {
  it('never mounts more slots than visible chat panes and reuses slots across workspaces and bot switches', () => {
    let state = EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE
    const seenSlotIds = new Set<string>()
    for (let i = 0; i < 25; i += 1) {
      // Every iteration simulates a different workspace/group (e.g. bot-to-bot across Home workspaces).
      state = assignNativeChatSurfaceSlots(state, [makeEntry(`chat-${i}`)])
      expect(state.slots).toHaveLength(1)
      seenSlotIds.add(state.slots[0]!.slotId)
    }
    expect([...seenSlotIds]).toEqual(['primary'])

    // Hiding all chats releases all mounted slots.
    state = assignNativeChatSurfaceSlots(state, [])
    expect(state.slots).toHaveLength(0)
  })

  it('preserves split-pane slot affinity on switch and sibling close', () => {
    let state = EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE
    state = assignNativeChatSurfaceSlots(state, [
      makeEntry('a', { groupId: 'g1', hasSplitGroups: true }),
      makeEntry('b', { groupId: 'g2', hasSplitGroups: true, isFocusedGroup: false })
    ])
    expect(state.slots.map((s) => s.slotId)).toEqual(['primary', 'split-1'])

    // Switch chat in split-1: neither slot remounts.
    state = assignNativeChatSurfaceSlots(state, [
      makeEntry('a', { groupId: 'g1', hasSplitGroups: true }),
      makeEntry('c', { groupId: 'g2', hasSplitGroups: true, isFocusedGroup: false })
    ])
    expect(state.slots.map((s) => s.slotId)).toEqual(['primary', 'split-1'])

    // Close g1: g2 keeps its existing split-1 instance instead of flickering to primary.
    state = assignNativeChatSurfaceSlots(state, [
      makeEntry('c', { groupId: 'g2', hasSplitGroups: false })
    ])
    expect(state.slots.map((s) => s.slotId)).toEqual(['split-1'])

    // Switching to another workspace reuses the surviving slot.
    state = assignNativeChatSurfaceSlots(state, [makeEntry('d', { groupId: 'g9' })])
    expect(state.slots.map((s) => s.slotId)).toEqual(['split-1'])
  })

  it('keys a pending-creation handoff only until the slot leaves that tab, and remounts on same-tab host change', () => {
    let state = EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE
    state = assignNativeChatSurfaceSlots(state, [makeEntry('a', { groupId: 'g1' })])
    expect(state.slots.map((s) => s.slotId)).toEqual(['primary'])

    // Pending worktree creation prepares handoff alongside active chat.
    state = assignNativeChatSurfaceSlots(state, [
      makeEntry('a', { groupId: 'g1' }),
      makeEntry('b', {
        groupId: 'g2',
        isActive: false,
        isFocusedGroup: false,
        preparingHandoff: true,
        handoffId: 'create-1'
      })
    ])
    expect(state.slots.map((s) => s.slotId)).toEqual(['primary', 'handoff:create-1'])

    // Redirect completes to tab-b: keeps the handoff instance without remounting.
    state = assignNativeChatSurfaceSlots(state, [makeEntry('b', { groupId: 'g2' })])
    expect(state.slots.map((s) => s.slotId)).toEqual(['handoff:create-1'])

    // Leaving tab-b returns to the shared primary slot.
    state = assignNativeChatSurfaceSlots(state, [makeEntry('c', { groupId: 'g3' })])
    expect(state.slots.map((s) => s.slotId)).toEqual(['primary'])

    // Same tab changing host gets a fresh key; switching to a different tab on another host reuses the slot.
    const beforeHostChange = state.slots[0]!.slotId
    state = assignNativeChatSurfaceSlots(state, [
      makeEntry('c', { groupId: 'g3', owner: 'env:remote-1' })
    ])
    expect(state.slots[0]!.slotId).not.toBe(beforeHostChange)

    const afterHostChange = state.slots[0]!.slotId
    state = assignNativeChatSurfaceSlots(state, [makeEntry('d', { groupId: 'g4', owner: 'local' })])
    expect(state.slots[0]!.slotId).toBe(afterHostChange)
  })
})

describe('surviving chat surface isolation across swaps', () => {
  it('keeps one mounted instance while isolating per-chat view memory, notices, and lifetime effects', async () => {
    const tabA = { tabId: 'tab-a', worktreeId: 'wt-a', conversation: 'local:session-a' }
    const tabB = { tabId: 'tab-b', worktreeId: 'wt-b', conversation: 'local:session-b' }
    useAppStore.setState({
      unifiedTabsByWorktree: {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: memory checks read only tab ids.
        'wt-a': [{ id: 'tab-a' } as Tab],
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: memory checks read only tab ids.
        'wt-b': [{ id: 'tab-b' } as Tab]
      }
    })
    writeNativeChatViewMemory(tabA, 'row-sizes:1', { width: 600, rows: ['a-1'] })
    writeNativeChatViewMemory(tabB, 'row-sizes:1', { width: 600, rows: ['b-1'] })

    let mounts = 0
    const acquired: string[] = []
    const disposed: string[] = []
    type ProbeState = {
      findQuery: string
      promptHold: string | null
      keptRows: unknown
      noticesCount: number
      errorText: string | null
      setFindQuery: (q: string) => void
      setPromptHold: (v: string | null) => void
      setNotice: (text: string | null) => void
      reportError: (text: string | null) => void
    }
    const stateRef: { current: ProbeState | null } = { current: null }

    function Probe({ sessionId }: { sessionId: string }) {
      const [mounted] = useState(() => {
        mounts += 1
        return mounts
      })
      const [findQuery, setFindQuery] = useNativeChatViewState('find-query', '')
      const [promptHold, setPromptHold] = useNativeChatViewState<string | null>(
        'prompt-response-hold',
        null
      )
      const keptRows = useNativeChatViewMemory('row-sizes:1')
      const { notices, setNotice } = useNativeChatComposerNotice(undefined, null, sessionId)
      const { composerError, reportComposerError } = useNativeChatComposerError(
        { working: false, prompt: false, background: false, sending: false, retry: false },
        sessionId
      )
      useNativeChatPaneLifetimeEffect(
        useCallback(() => {
          acquired.push(sessionId)
          return () => {
            disposed.push(sessionId)
          }
        }, [sessionId])
      )
      useEffect(() => {
        stateRef.current = {
          findQuery,
          promptHold,
          keptRows: keptRows.saved,
          noticesCount: notices.length,
          errorText: composerError?.text ?? null,
          setFindQuery,
          setPromptHold,
          setNotice,
          reportError: (text) => reportComposerError(text)
        }
      })
      return <div data-mount={mounted}>{sessionId}</div>
    }

    function Harness({ active }: { active: 'a' | 'b' }) {
      const tab = active === 'a' ? tabA : tabB
      const sessionId = active === 'a' ? 'session-a' : 'session-b'
      return (
        <NativeChatViewTabContext value={tab}>
          <NativeChatPaneLifetime isVisible conversationKey={tab.conversation}>
            <Probe sessionId={sessionId} />
          </NativeChatPaneLifetime>
        </NativeChatViewTabContext>
      )
    }

    const view = render(<Harness active="a" />)
    expect(mounts).toBe(1)
    expect(acquired).toEqual(['session-a'])
    expect(stateRef.current?.keptRows).toEqual({ width: 600, rows: ['a-1'] })

    act(() => {
      stateRef.current?.setFindQuery('needle-a')
      stateRef.current?.setPromptHold('prompt-a:1')
      stateRef.current?.setNotice('attachment warning a')
      stateRef.current?.reportError('send error a')
    })
    expect(stateRef.current?.findQuery).toBe('needle-a')
    expect(stateRef.current?.promptHold).toBe('prompt-a:1')
    expect(stateRef.current?.noticesCount).toBe(1)
    expect(stateRef.current?.errorText).toBe('send error a')

    // Swap to chat B without unmounting the slot.
    view.rerender(<Harness active="b" />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(mounts).toBe(1)
    expect(acquired).toEqual(['session-a', 'session-b'])
    expect(disposed).toEqual(['session-a'])
    expect(stateRef.current?.findQuery).toBe('')
    expect(stateRef.current?.promptHold).toBeNull()
    expect(stateRef.current?.keptRows).toEqual({ width: 600, rows: ['b-1'] })
    expect(stateRef.current?.noticesCount).toBe(0)
    expect(stateRef.current?.errorText).toBeNull()

    // Swap back to chat A: its tab-kept find query, prompt hold, and kept rows return intact.
    view.rerender(<Harness active="a" />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(mounts).toBe(1)
    expect(disposed).toEqual(['session-a', 'session-b'])
    expect(stateRef.current?.findQuery).toBe('needle-a')
    expect(stateRef.current?.promptHold).toBe('prompt-a:1')
    expect(stateRef.current?.keptRows).toEqual({ width: 600, rows: ['a-1'] })

    view.unmount()
    releaseNativeChatViewTabs(['tab-a', 'tab-b'])
    vi.restoreAllMocks()
  })

  it('disposes outgoing lifetime effects before incoming effects run so mounted and presentation refs survive swaps', async () => {
    const events: string[] = []
    const refs: {
      mounted: { current: boolean } | null
      presentation: { current: string | null } | null
    } = { mounted: null, presentation: null }

    function SlotChild({ sessionId }: { sessionId: string }) {
      const mountedRef = useNativeChatPaneMountedRef()
      const presentationRef = useRef<string | null>(null)
      useNativeChatPaneLifetimeEffect(
        useCallback(() => {
          events.push(`setup:${sessionId}`)
          presentationRef.current = sessionId
          return () => {
            events.push(`dispose:${sessionId}`)
            presentationRef.current = null
          }
        }, [sessionId])
      )
      refs.mounted = mountedRef
      refs.presentation = presentationRef
      return null
    }

    const view = render(
      <NativeChatPaneLifetime isVisible conversationKey="local:session-a">
        <SlotChild sessionId="session-a" />
      </NativeChatPaneLifetime>
    )
    expect(refs.mounted?.current).toBe(true)
    expect(refs.presentation?.current).toBe('session-a')

    view.rerender(
      <NativeChatPaneLifetime isVisible conversationKey="local:session-b">
        <SlotChild sessionId="session-b" />
      </NativeChatPaneLifetime>
    )
    await act(async () => {
      await Promise.resolve()
    })

    expect(events).toEqual(['setup:session-a', 'dispose:session-a', 'setup:session-b'])
    expect(refs.mounted?.current).toBe(true)
    expect(refs.presentation?.current).toBe('session-b')
    view.unmount()
  })

  it('clears transient notice, error, and option picker state across A -> B -> A round trips', () => {
    const latest: {
      noticesCount: number
      errorText: string | null
      picker: unknown
      setNotice: ((text: string | null) => void) | null
      reportError: ((text: string | null) => void) | null
      setPicker: ((req: { kind: 'model' } | null) => void) | null
    } = {
      noticesCount: 0,
      errorText: null,
      picker: null,
      setNotice: null,
      reportError: null,
      setPicker: null
    }

    function TransientHarness({ sessionId }: { sessionId: string }) {
      const { notices, setNotice } = useNativeChatComposerNotice(undefined, null, sessionId)
      const { composerError, reportComposerError } = useNativeChatComposerError(
        { working: false, prompt: false, background: false, sending: false, retry: false },
        sessionId
      )
      const { optionPickerRequest, setOptionPickerRequest } = useNativeChatSessionSwapState(
        sessionId,
        null,
        0
      )
      latest.noticesCount = notices.length
      latest.errorText = composerError?.text ?? null
      latest.picker = optionPickerRequest
      latest.setNotice = setNotice
      latest.reportError = reportComposerError
      latest.setPicker = (req) =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal option picker request for swap test.
        setOptionPickerRequest(req as Parameters<typeof setOptionPickerRequest>[0])
      return null
    }

    const view = render(<TransientHarness sessionId="a" />)
    act(() => {
      latest.setNotice?.('attachment notice')
      latest.reportError?.('send error')
      latest.setPicker?.({ kind: 'model' })
    })
    expect(latest.noticesCount).toBe(1)
    expect(latest.errorText).toBe('send error')
    expect(latest.picker).toEqual({ kind: 'model' })

    view.rerender(<TransientHarness sessionId="b" />)
    expect(latest.noticesCount).toBe(0)
    expect(latest.errorText).toBeNull()
    expect(latest.picker).toBeNull()

    // Returning to A must not resurrect stale transient notices, errors, or unconsumed pickers.
    view.rerender(<TransientHarness sessionId="a" />)
    expect(latest.noticesCount).toBe(0)
    expect(latest.errorText).toBeNull()
    expect(latest.picker).toBeNull()
    view.unmount()
  })

  it('resets editor undo history on fallback string scope swap so Undo cannot restore the outgoing chat', () => {
    const captured: { editor: Editor | null } = { editor: null }
    function EditorHarness({ scope, content }: { scope: string; content: string }) {
      const { editor } = useNativeChatComposerEditor(scope, {
        extensions: [StarterKit],
        content
      })
      captured.editor = editor
      return null
    }

    const view = render(
      <NativeChatComposerEditorOwner>
        <EditorHarness scope="chat-a" content="<p>secret draft A</p>" />
      </NativeChatComposerEditorOwner>
    )
    expect(captured.editor?.getText()).toBe('secret draft A')

    view.rerender(
      <NativeChatComposerEditorOwner>
        <EditorHarness scope="chat-b" content="<p>fresh draft B</p>" />
      </NativeChatComposerEditorOwner>
    )
    expect(captured.editor?.getText()).toBe('fresh draft B')
    act(() => {
      captured.editor?.commands.undo()
    })
    expect(captured.editor?.getText()).toBe('fresh draft B')
    view.unmount()
  })

  it('causes zero re-renders on repeated identical scroll updates when showJump is unchanged', () => {
    let renders = 0
    const scroller = document.createElement('div')
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', {
      value: 1600,
      writable: true,
      configurable: true
    })
    const content = document.createElement('div')
    const scrollHolder: {
      onScroll: ((event: React.UIEvent<HTMLDivElement>) => void) | null
      readerLeavesEnd: (() => void) | null
      showJump: boolean
    } = { onScroll: null, readerLeavesEnd: null, showJump: false }

    function ScrollHarness() {
      renders += 1
      const scrollRef = useRef<HTMLDivElement | null>(scroller)
      const contentRef = useRef<HTMLDivElement | null>(content)
      const scroll = useNativeChatTranscriptScroll({
        scrollRef,
        contentRef,
        itemCount: 20,
        isWorking: false,
        showsTailRow: false,
        isVisible: true,
        alignToViewportTop: () => false,
        isAlignPending: () => false,
        scrollToEnd: () => {},
        restoreScrollOffset: () => {},
        consumeProgrammaticScroll: () => false,
        reconcileReaderScroll: () => {},
        transcriptKey: 'chat-a'
      })
      scrollHolder.onScroll = scroll.onScroll
      scrollHolder.readerLeavesEnd = scroll.readerLeavesEnd
      scrollHolder.showJump = scroll.showJump
      return null
    }

    const view = render(<ScrollHarness />)
    const baselineRenders = renders
    expect(scrollHolder.showJump).toBe(false)

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal UIEvent for scroll handler test.
    const fakeEvent = {
      nativeEvent: new Event('scroll')
    } as unknown as React.UIEvent<HTMLDivElement>
    act(() => {
      for (let i = 0; i < 600; i += 1) {
        scrollHolder.onScroll?.(fakeEvent)
      }
    })
    expect(renders).toBe(baselineRenders)
    expect(scrollHolder.showJump).toBe(false)

    // Control: detaching from the end far above the bottom transitions showJump to true in 1 render.
    scroller.scrollTop = 200
    act(() => {
      scrollHolder.readerLeavesEnd?.()
    })
    expect(scrollHolder.showJump).toBe(true)
    expect(renders).toBeGreaterThan(baselineRenders)
    view.unmount()
  })
})
