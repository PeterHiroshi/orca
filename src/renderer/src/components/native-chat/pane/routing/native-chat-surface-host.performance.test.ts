// Perf contract (PR #52724): unrelated app-store publications must perform zero tab traversal
// in NativeChatSurfaceHost's selector regardless of workspace tab count (N=100 vs 10N=1,000),
// while real tab, group, and host changes (including legacy unstamped tabs) still update.

import { describe, expect, it } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { Tab, TabGroup } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { useAppStore } from '@/store'
import { createNativeChatSurfaceEntriesSelector } from './NativeChatSurfaceHost'
import { resolveNativeChatMarkdownCacheScopeKey } from '../../markdown/NativeChatMarkdown'
import {
  MAX_RELEASED_OWNER_RETAINED_BYTES,
  estimateJournalRenderItemBytes,
  trimRetainedItems
} from '../../../../../../shared/agent-session/view/structured-agent-session-item-retention'
import type { AgentJournalRenderItem } from '../../../../../../shared/agent-session/journal/agent-session-journal-types'

type AppStoreState = ReturnType<typeof useAppStore.getState>

function makeChatTab(
  id: string,
  worktreeId: string,
  groupId: string,
  executionHostId?: ExecutionHostId
): Tab {
  return {
    id,
    entityId: `session-${id}`,
    worktreeId,
    groupId,
    label: id,
    customLabel: null,
    color: null,
    sortOrder: 0,
    contentType: 'agent-session',
    agentSessionAgent: 'codex',
    ...(executionHostId ? { executionHostId } : {}),
    createdAt: 1
  }
}

function createCountingTabs(tabs: Tab[]): { tabs: Tab[]; visits: () => number; reset: () => void } {
  let count = 0
  const proxy = new Proxy(tabs, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        count += 1
        return target[Number(prop)]
      }
      if (prop === 'length') {
        return target.length
      }
      if (prop === Symbol.iterator) {
        return function* () {
          for (let index = 0; index < target.length; index += 1) {
            count += 1
            yield target[index]!
          }
        }
      }
      return undefined
    }
  })
  return {
    tabs: proxy,
    visits: () => count,
    reset: () => {
      count = 0
    }
  }
}

function makeState(
  worktreeId: string,
  tabs: Tab[],
  groups: TabGroup[],
  activeGroupId: string,
  activeWorkspaceExecutionHostId: ExecutionHostId | null = LOCAL_EXECUTION_HOST_ID
): AppStoreState {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow store state for selector perf contract.
  return {
    unifiedTabsByWorktree: { [worktreeId]: tabs },
    groupsByWorktree: { [worktreeId]: groups },
    activeGroupIdByWorktree: { [worktreeId]: activeGroupId },
    activePendingCreationId: null,
    pendingWorktreeCreations: {},
    repos: [],
    worktreesByRepo: {},
    detectedWorktreesByRepo: {},
    folderWorkspaces: [],
    projectGroups: [],
    runtimeEnvironments: [],
    runtimeEnvironmentCatalogHydrated: true,
    settings: {},
    restoredRuntimeHostIdByWorkspaceSessionKey: {},
    removedRuntimeEnvironmentIds: [],
    activeWorktreeId: worktreeId,
    activeWorkspaceExecutionHostId
  } as unknown as AppStoreState
}

describe('NativeChatSurfaceHost selector perf contract', () => {
  it.each([100, 1000])(
    'performs zero tab traversal on 200 unrelated store publications with %i workspace tabs',
    (tabCount) => {
      const worktreeId = 'wt-1'
      const groupId = 'group-1'
      const rawTabs = Array.from({ length: tabCount }, (_, index) =>
        makeChatTab(`tab-${index}`, worktreeId, groupId, LOCAL_EXECUTION_HOST_ID)
      )
      const tracked = createCountingTabs(rawTabs)
      const groups: TabGroup[] = [
        { id: groupId, worktreeId, activeTabId: `tab-${tabCount - 1}`, tabOrder: [] }
      ]
      const select = createNativeChatSurfaceEntriesSelector()

      const baseState = makeState(worktreeId, tracked.tabs, groups, groupId)
      const first = select(baseState, worktreeId, true)
      expect(first).toHaveLength(1)
      expect(first[0]?.tab.id).toBe(`tab-${tabCount - 1}`)

      tracked.reset()
      for (let i = 0; i < 200; i += 1) {
        const nextState = { ...baseState }
        const same = select(nextState, worktreeId, true)
        expect(same).toBe(first)
      }
      expect(tracked.visits()).toBe(0)

      // Control: a real active-tab change updates the selected entry.
      const nextGroups: TabGroup[] = [
        { id: groupId, worktreeId, activeTabId: 'tab-0', tabOrder: [] }
      ]
      const updated = select(
        makeState(worktreeId, tracked.tabs, nextGroups, groupId),
        worktreeId,
        true
      )
      expect(updated[0]?.tab.id).toBe('tab-0')
    }
  )

  it('recomputes legacy unstamped tab owner when activeWorkspaceExecutionHostId changes', () => {
    const worktreeId = 'wt-legacy'
    const groupId = 'group-1'
    const legacyTabs = [makeChatTab('tab-legacy', worktreeId, groupId)]
    const groups: TabGroup[] = [
      { id: groupId, worktreeId, activeTabId: 'tab-legacy', tabOrder: [] }
    ]
    const select = createNativeChatSurfaceEntriesSelector()

    const localState = makeState(worktreeId, legacyTabs, groups, groupId, LOCAL_EXECUTION_HOST_ID)
    const first = select(localState, worktreeId, true)
    expect(first[0]?.owner).toBe(LOCAL_EXECUTION_HOST_ID)

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: synthetic remote host id for test.
    const remoteHost = 'runtime:env-1' as ExecutionHostId
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow store state for test.
    const remoteState = {
      ...localState,
      activeWorkspaceExecutionHostId: remoteHost,
      runtimeEnvironments: [
        { id: 'env-1', name: 'remote', status: 'connected', authorityKey: 'runtime:env-1' }
      ],
      worktreesByRepo: {
        repo1: [{ id: worktreeId, path: '/remote/wt', executionHostId: remoteHost }]
      }
    } as unknown as AppStoreState
    const second = select(remoteState, worktreeId, true)
    expect(second).not.toBe(first)

    // Hiding the terminal view clears cached entries and returns empty.
    expect(select(remoteState, worktreeId, false)).toEqual([])
  })

  it('skips marker scans while content is growing and caches settled non-directive replies', () => {
    let markerReads = 0
    const markers = new Proxy([':::orca-visual'], {
      get(target, prop) {
        if (prop === 'some') {
          return (predicate: (marker: string) => boolean) => {
            markerReads += 1
            return target.some(predicate)
          }
        }
        return undefined
      }
    })
    const largeReply = 'word '.repeat(65_536)

    for (let i = 0; i < 1_000; i += 1) {
      expect(
        resolveNativeChatMarkdownCacheScopeKey({
          content: largeReply,
          contentGrowing: true,
          extraFlowSyntaxMarkers: markers,
          variant: 'compact',
          worktreeId: 'wt-1',
          linkifyFilePaths: false,
          everyone: false,
          slackMentions: false,
          mentionNames: null,
          slackPeople: null
        })
      ).toBeNull()
    }
    expect(markerReads).toBe(0)

    const settledKey = resolveNativeChatMarkdownCacheScopeKey({
      content: 'settled reply without directive',
      contentGrowing: false,
      extraFlowSyntaxMarkers: markers,
      variant: 'compact',
      worktreeId: 'wt-1',
      linkifyFilePaths: false,
      everyone: false,
      slackMentions: false,
      mentionNames: null,
      slackPeople: null
    })
    expect(settledKey).toBeTruthy()
    expect(markerReads).toBe(1)

    // Per-mount file-link watcher closures bypass the shared cache so they never insert non-reusable entries.
    const fileLinkKey = resolveNativeChatMarkdownCacheScopeKey({
      content: 'settled reply without directive',
      contentGrowing: false,
      extraFlowSyntaxMarkers: markers,
      variant: 'compact',
      worktreeId: 'wt-1',
      linkifyFilePaths: true,
      fileLinkExists: () => true,
      everyone: false,
      slackMentions: false,
      mentionNames: null,
      slackPeople: null
    })
    expect(fileLinkKey).toBeNull()

    const directiveKey = resolveNativeChatMarkdownCacheScopeKey({
      content: ':::orca-visual\nid: v1\n:::',
      contentGrowing: false,
      extraFlowSyntaxMarkers: markers,
      variant: 'compact',
      worktreeId: 'wt-1',
      linkifyFilePaths: false,
      everyone: false,
      slackMentions: false,
      mentionNames: null,
      slackPeople: null
    })
    expect(directiveKey).toBeNull()
  })

  it('preserves surface entry identity when a sibling tab updates in the same workspace', () => {
    const worktreeId = 'wt-sibling'
    const groupId = 'group-1'
    const activeTab = makeChatTab('tab-0', worktreeId, groupId, LOCAL_EXECUTION_HOST_ID)
    const siblingTab = makeChatTab('tab-1', worktreeId, groupId, LOCAL_EXECUTION_HOST_ID)
    const groups: TabGroup[] = [
      { id: groupId, worktreeId, activeTabId: activeTab.id, tabOrder: [] }
    ]
    const select = createNativeChatSurfaceEntriesSelector()

    const state1 = makeState(worktreeId, [activeTab, siblingTab], groups, groupId)
    const first = select(state1, worktreeId, true)
    expect(first).toHaveLength(1)

    // Sibling tab rename creates a new bucket array while preserving the active tab reference.
    const state2 = makeState(
      worktreeId,
      [activeTab, { ...siblingTab, label: 'renamed' }],
      groups,
      groupId
    )
    const second = select(state2, worktreeId, true)
    expect(second).toBe(first)

    // Control: switching to the renamed sibling tab updates the entries.
    const switchedGroups: TabGroup[] = [
      { id: groupId, worktreeId, activeTabId: siblingTab.id, tabOrder: [] }
    ]
    const state3 = makeState(
      worktreeId,
      [activeTab, { ...siblingTab, label: 'renamed' }],
      switchedGroups,
      groupId
    )
    const third = select(state3, worktreeId, true)
    expect(third).not.toBe(first)
    expect(third[0]?.tab.id).toBe(siblingTab.id)
  })

  it('bounds released warm owner history by retained byte budget while keeping whole sequences', () => {
    const payload = 'x'.repeat(64 * 1024)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal journal render items for byte-budget retention test.
    const items = Array.from({ length: 300 }, (_, i) => ({
      itemId: `msg-${i}`,
      sequence: i + 1,
      body: { kind: 'message', role: 'assistant', text: payload }
    })) as unknown as AgentJournalRenderItem[]
    const trimmed = trimRetainedItems(items, 300, 1200, 0, MAX_RELEASED_OWNER_RETAINED_BYTES)
    const retainedBytes = trimmed.reduce(
      (sum, item) => sum + estimateJournalRenderItemBytes(item),
      0
    )
    expect(trimmed.length).toBeGreaterThan(0)
    expect(trimmed.length).toBeLessThan(items.length)
    expect(retainedBytes).toBeLessThanOrEqual(MAX_RELEASED_OWNER_RETAINED_BYTES)
  })
})
