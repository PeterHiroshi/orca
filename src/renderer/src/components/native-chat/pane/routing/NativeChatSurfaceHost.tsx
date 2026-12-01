import { memo, Suspense, useCallback, useMemo, useState } from 'react'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import type { Tab, TabGroup } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import { useAppStore } from '@/store'
import { useWindowBackdropActive } from '@/app-shell/appearance/window-backdrop'
import {
  matchesStructuredAgentSessionOwnerInputs,
  snapshotStructuredAgentSessionOwnerInputs,
  structuredAgentSessionOwnerForTab,
  structuredAgentSessionTargetForHost,
  type StructuredAgentSessionOwnerInputsSnapshot
} from '@/runtime/native-chat/session-ownership/structured-agent-session-owner'
import { RetainedPaneHost } from '../../../tab-group/retained-pane/RetainedPaneHost'
import { NativeChatHostOutageOwner } from '../../host-access/native-chat-host-outage-owner'
import { NativeChatPaneLifetime } from '../ownership/native-chat-pane-lifetime'
import { isStructuredTab } from '../../../../../../shared/agent-session/view/structured-agent-session-tab'
import { NativeChatViewTabContext } from '../ownership/native-chat-view-memory'
import {
  assignNativeChatSurfaceSlots,
  EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE,
  type NativeChatSurfaceSlotState,
  type ShownNativeChatSurfaceEntry,
  type StructuredAgentSessionTab
} from './native-chat-surface-slots'

const NativeChatSurfaceSlotContent = lazy(() => import('./NativeChatSurfaceSlotContent'))

const EMPTY_UNIFIED_TABS: readonly Tab[] = []
const EMPTY_GROUPS: readonly TabGroup[] = []

function isStructuredAgentSessionTab(tab: Tab): tab is StructuredAgentSessionTab {
  return isStructuredTab(tab) && tab.agentSessionAgent !== undefined
}

function resolveShownEntries(
  state: ReturnType<typeof useAppStore.getState>,
  worktreeId: string,
  unifiedTabs: readonly Tab[],
  groups: readonly TabGroup[],
  activeGroupId: string | undefined,
  options: { isActive: boolean; preparingHandoff: boolean; handoffId: string | null }
): { entries: ShownNativeChatSurfaceEntry[]; needsOwnerInputs: boolean } {
  if (unifiedTabs.length === 0 || groups.length === 0) {
    return { entries: [], needsOwnerInputs: false }
  }
  const wantedTabIds = new Set<string>()
  for (const group of groups) {
    if (group.activeTabId) {
      wantedTabIds.add(group.activeTabId)
    }
  }
  if (wantedTabIds.size === 0) {
    return { entries: [], needsOwnerInputs: false }
  }
  const tabById = new Map<string, StructuredAgentSessionTab>()
  let remaining = wantedTabIds.size
  for (const tab of unifiedTabs) {
    if (!wantedTabIds.has(tab.id)) {
      continue
    }
    if (isStructuredAgentSessionTab(tab)) {
      tabById.set(tab.id, tab)
    }
    remaining -= 1
    if (remaining === 0) {
      break
    }
  }
  if (tabById.size === 0) {
    return { entries: [], needsOwnerInputs: false }
  }
  const entries: ShownNativeChatSurfaceEntry[] = []
  const hasSplitGroups = groups.length > 1
  let needsOwnerInputs = false
  for (const group of groups) {
    if (!group.activeTabId) {
      continue
    }
    const tab = tabById.get(group.activeTabId)
    if (!tab) {
      continue
    }
    if (!tab.executionHostId) {
      needsOwnerInputs = true
    }
    const owner = structuredAgentSessionOwnerForTab(state, tab)
    if (!owner) {
      continue
    }
    entries.push({
      worktreeId,
      tab,
      groupId: group.id,
      owner,
      isActive: options.isActive,
      isFocusedGroup: options.isActive && group.id === activeGroupId,
      preparingHandoff: options.preparingHandoff,
      hasSplitGroups,
      handoffId: options.handoffId
    })
  }
  return { entries, needsOwnerInputs }
}

const NativeChatSurfaceSlot = memo(function NativeChatSurfaceSlot({
  entry
}: {
  entry: ShownNativeChatSurfaceEntry
}): React.JSX.Element | null {
  const { tab, groupId, owner, worktreeId, isActive, isFocusedGroup, preparingHandoff } = entry
  const focusGroup = useAppStore((state) => state.focusGroup)
  const focusOwningGroup = useCallback(
    (targetGroupId: string) => focusGroup(worktreeId, targetGroupId),
    [focusGroup, worktreeId]
  )
  const target = useMemo(() => structuredAgentSessionTargetForHost(owner), [owner])
  const effectsConnected = isActive || preparingHandoff
  const conversationKey = `${owner}:${tab.entityId}`
  const viewTab = useMemo(
    () => ({ tabId: tab.id, worktreeId: tab.worktreeId, conversation: conversationKey }),
    [tab.id, tab.worktreeId, conversationKey]
  )
  const backdropActive = useWindowBackdropActive()
  if (!target) {
    return null
  }
  return (
    <RetainedPaneHost
      groupId={groupId}
      isVisible={isActive}
      // Why not over a backdrop: dimming the translucent chat also dims its text.
      dimmed={entry.hasSplitGroups && !isFocusedGroup && !backdropActive}
      data-structured-agent-session-overlay-tab-id={tab.id}
      onFocusOwningGroup={focusOwningGroup}
    >
      <NativeChatViewTabContext value={viewTab}>
        <NativeChatPaneLifetime isVisible={effectsConnected} conversationKey={conversationKey}>
          <NativeChatHostOutageOwner target={target}>
            <Suspense fallback={null}>
              <NativeChatSurfaceSlotContent
                tabId={tab.id}
                groupId={groupId}
                sessionId={tab.entityId}
                agent={tab.agentSessionAgent}
                isActive={isActive}
                isFocusedGroup={isFocusedGroup}
                effectsConnected={effectsConnected}
                target={target}
              />
            </Suspense>
          </NativeChatHostOutageOwner>
        </NativeChatPaneLifetime>
      </NativeChatViewTabContext>
    </RetainedPaneHost>
  )
})

function sameEntry(a: ShownNativeChatSurfaceEntry, b: ShownNativeChatSurfaceEntry): boolean {
  return (
    a.worktreeId === b.worktreeId &&
    a.tab === b.tab &&
    a.groupId === b.groupId &&
    a.owner === b.owner &&
    a.isActive === b.isActive &&
    a.isFocusedGroup === b.isFocusedGroup &&
    a.preparingHandoff === b.preparingHandoff &&
    a.hasSplitGroups === b.hasSplitGroups &&
    a.handoffId === b.handoffId
  )
}

function sameEntries(
  a: readonly ShownNativeChatSurfaceEntry[],
  b: readonly ShownNativeChatSurfaceEntry[]
): boolean {
  return a.length === b.length && a.every((entry, index) => sameEntry(entry, b[index]!))
}

const EMPTY_ENTRIES: readonly ShownNativeChatSurfaceEntry[] = []

/**
 * Memoized O(1) store selector for visible structured chat surfaces.
 * Short-circuits on keyed slice references with zero tab traversal on unrelated store writes,
 * and checks all legacy workspace-owner inputs whenever any shown tab lacks an executionHostId.
 */
export function createNativeChatSurfaceEntriesSelector(): (
  state: ReturnType<typeof useAppStore.getState>,
  activeWorktreeId: string | null,
  isTerminalViewActive: boolean
) => readonly ShownNativeChatSurfaceEntry[] {
  let cached: {
    activeWorktreeId: string | null
    activeTabs: readonly Tab[]
    activeGroups: readonly TabGroup[]
    activeGroupId: string | undefined
    pendingId: string | null
    handoffWorktreeId: string | null
    handoffTabs: readonly Tab[]
    handoffGroups: readonly TabGroup[]
    handoffActiveGroupId: string | undefined
    needsOwnerInputs: boolean
    ownerInputs: StructuredAgentSessionOwnerInputsSnapshot | null
    entries: readonly ShownNativeChatSurfaceEntry[]
  } | null = null

  return (state, activeWorktreeId, isTerminalViewActive) => {
    if (!isTerminalViewActive) {
      cached = null
      return EMPTY_ENTRIES
    }
    const activeTabs = activeWorktreeId
      ? (state.unifiedTabsByWorktree[activeWorktreeId] ?? EMPTY_UNIFIED_TABS)
      : EMPTY_UNIFIED_TABS
    const activeGroups = activeWorktreeId
      ? (state.groupsByWorktree[activeWorktreeId] ?? EMPTY_GROUPS)
      : EMPTY_GROUPS
    const activeGroupId = activeWorktreeId
      ? state.activeGroupIdByWorktree[activeWorktreeId]
      : undefined
    const pendingId = state.activePendingCreationId ?? null
    const pending = pendingId ? state.pendingWorktreeCreations[pendingId] : undefined
    const handoffWorktreeId =
      pending?.chatInputHandedOff && pending.worktreeId ? pending.worktreeId : null
    const hasDistinctHandoff = Boolean(handoffWorktreeId && handoffWorktreeId !== activeWorktreeId)
    const handoffTabs = hasDistinctHandoff
      ? (state.unifiedTabsByWorktree[handoffWorktreeId!] ?? EMPTY_UNIFIED_TABS)
      : EMPTY_UNIFIED_TABS
    const handoffGroups = hasDistinctHandoff
      ? (state.groupsByWorktree[handoffWorktreeId!] ?? EMPTY_GROUPS)
      : EMPTY_GROUPS
    const handoffActiveGroupId = hasDistinctHandoff
      ? state.activeGroupIdByWorktree[handoffWorktreeId!]
      : undefined

    if (
      cached &&
      cached.activeWorktreeId === activeWorktreeId &&
      cached.activeTabs === activeTabs &&
      cached.activeGroups === activeGroups &&
      cached.activeGroupId === activeGroupId &&
      cached.pendingId === pendingId &&
      cached.handoffWorktreeId === handoffWorktreeId &&
      cached.handoffTabs === handoffTabs &&
      cached.handoffGroups === handoffGroups &&
      cached.handoffActiveGroupId === handoffActiveGroupId &&
      (!cached.needsOwnerInputs ||
        (cached.ownerInputs !== null &&
          matchesStructuredAgentSessionOwnerInputs(cached.ownerInputs, state)))
    ) {
      return cached.entries
    }

    const nextEntries: ShownNativeChatSurfaceEntry[] = []
    let needsOwnerInputs = false
    if (activeWorktreeId) {
      const isHandoffActive = handoffWorktreeId === activeWorktreeId
      const resolved = resolveShownEntries(
        state,
        activeWorktreeId,
        activeTabs,
        activeGroups,
        activeGroupId,
        {
          isActive: true,
          preparingHandoff: isHandoffActive,
          handoffId: isHandoffActive ? pendingId : null
        }
      )
      nextEntries.push(...resolved.entries)
      needsOwnerInputs ||= resolved.needsOwnerInputs
    }
    if (hasDistinctHandoff && handoffWorktreeId) {
      const resolved = resolveShownEntries(
        state,
        handoffWorktreeId,
        handoffTabs,
        handoffGroups,
        handoffActiveGroupId,
        {
          isActive: false,
          preparingHandoff: true,
          handoffId: pendingId
        }
      )
      nextEntries.push(...resolved.entries)
      needsOwnerInputs ||= resolved.needsOwnerInputs
    }

    const entries =
      cached && sameEntries(cached.entries, nextEntries) ? cached.entries : nextEntries
    cached = {
      activeWorktreeId,
      activeTabs,
      activeGroups,
      activeGroupId,
      pendingId,
      handoffWorktreeId,
      handoffTabs,
      handoffGroups,
      handoffActiveGroupId,
      needsOwnerInputs,
      ownerInputs: needsOwnerInputs ? snapshotStructuredAgentSessionOwnerInputs(state) : null,
      entries
    }
    return entries
  }
}

/**
 * Window-level owner of visible structured chat surfaces.
 * Keeps one mounted chat surface per visible chat pane slot and swaps props across switches
 * (including cross-workspace and bot-to-bot switches), while hidden chats render nothing.
 */
export const NativeChatSurfaceHost = memo(function NativeChatSurfaceHost({
  activeWorktreeId,
  isTerminalViewActive
}: {
  activeWorktreeId: string | null
  isTerminalViewActive: boolean
}): React.JSX.Element {
  const selectEntries = useMemo(() => createNativeChatSurfaceEntriesSelector(), [])
  const shownEntries = useAppStore((state) =>
    selectEntries(state, activeWorktreeId, isTerminalViewActive)
  )

  const [heldSlots, setHeldSlots] = useState<{
    entries: readonly ShownNativeChatSurfaceEntry[]
    slotState: NativeChatSurfaceSlotState
  }>(() => ({
    entries: shownEntries,
    slotState: assignNativeChatSurfaceSlots(EMPTY_NATIVE_CHAT_SURFACE_SLOT_STATE, shownEntries)
  }))
  const unchanged =
    heldSlots.entries.length === shownEntries.length &&
    heldSlots.entries.every((entry, index) => sameEntry(entry, shownEntries[index]!))
  let slotState = heldSlots.slotState
  if (!unchanged) {
    slotState = assignNativeChatSurfaceSlots(heldSlots.slotState, shownEntries)
    setHeldSlots({ entries: shownEntries, slotState })
  }

  return (
    <>
      {slotState.slots.map((slot) => (
        <NativeChatSurfaceSlot key={slot.slotId} entry={slot.entry} />
      ))}
    </>
  )
})
