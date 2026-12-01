import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import { isDeleteAgentTranscriptsEnabled } from '../../../../shared/settings/workspace-chat-history-settings'
import type { DeletedWorkspaceTranscriptTarget } from './deleted-workspace-agent-transcripts'

const QUEUE_FILE = 'deleted-workspace-transcript-queue.json'
const MAX_QUEUED_TARGETS = 500
// Coalesce burst/bulk workspace deletions into a single discovery and fork-index pass.
const BATCH_COALESCE_MS = 2_000
const MIN_RETRY_DELAY_MS = 1_000

export type QueuedTranscriptTarget = DeletedWorkspaceTranscriptTarget & {
  /** Earliest wall-clock ms when a deferred recent transcript becomes eligible. */
  retryAfter?: number
}

type DrainBatch = (
  store: RuntimeStore,
  targets: readonly DeletedWorkspaceTranscriptTarget[],
  signal?: AbortSignal
) => Promise<{ deferred: QueuedTranscriptTarget[] }>

type QueueState = {
  store: RuntimeStore
  pending: Map<string, QueuedTranscriptTarget>
  timer: ReturnType<typeof setTimeout> | null
  draining: boolean
  abort: AbortController | null
  loaded: boolean
}

const queuesByStore = new WeakMap<RuntimeStore, QueueState>()

function queueFilePath(store: RuntimeStore): string | null {
  const dir = store.getProfileStorageDirectory?.()
  return dir ? join(dir, QUEUE_FILE) : null
}

function getQueueState(store: RuntimeStore): QueueState {
  let state = queuesByStore.get(store)
  if (!state) {
    state = {
      store,
      pending: new Map(),
      timer: null,
      draining: false,
      abort: null,
      loaded: false
    }
    queuesByStore.set(store, state)
  }
  return state
}

async function persistQueue(state: QueueState): Promise<void> {
  const path = queueFilePath(state.store)
  if (!path) {
    return
  }
  try {
    if (state.pending.size === 0) {
      await rm(path, { force: true })
      return
    }
    const entries = [...state.pending.values()].slice(-MAX_QUEUED_TARGETS)
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(entries), 'utf8')
    await rename(tmp, path)
  } catch (error) {
    console.warn('[workspace-cleanup] Could not save pending transcript cleanup queue', error)
  }
}

async function loadPersistedQueue(state: QueueState): Promise<void> {
  if (state.loaded) {
    return
  }
  state.loaded = true
  const path = queueFilePath(state.store)
  if (!path) {
    return
  }
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return
    }
    for (const item of parsed) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof item.worktreeId === 'string' &&
        Array.isArray(item.cwds) &&
        typeof item.workspaceCreatedAt === 'number' &&
        Number.isFinite(item.workspaceCreatedAt) &&
        typeof item.workspaceDeletedAt === 'number' &&
        Number.isFinite(item.workspaceDeletedAt)
      ) {
        const cwds = item.cwds.filter((cwd: unknown): cwd is string => typeof cwd === 'string')
        if (cwds.length > 0 && !state.pending.has(item.worktreeId)) {
          state.pending.set(item.worktreeId, {
            worktreeId: item.worktreeId,
            cwds,
            workspaceCreatedAt: item.workspaceCreatedAt,
            workspaceDeletedAt: item.workspaceDeletedAt,
            ...(typeof item.retryAfter === 'number' && Number.isFinite(item.retryAfter)
              ? { retryAfter: item.retryAfter }
              : {})
          })
        }
      }
    }
  } catch {
    // Missing or unreadable queue file means nothing to resume.
  }
}

function clearTimer(state: QueueState): void {
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = null
  }
}

function scheduleNextDrain(state: QueueState, drainBatch: DrainBatch, immediate = false): void {
  if (state.draining || state.pending.size === 0) {
    return
  }
  if (!isDeleteAgentTranscriptsEnabled(state.store.getSettings())) {
    state.pending.clear()
    clearTimer(state)
    void persistQueue(state)
    return
  }
  const now = Date.now()
  let earliest = Number.POSITIVE_INFINITY
  for (const target of state.pending.values()) {
    const dueAt = target.retryAfter ?? (immediate ? now : now + BATCH_COALESCE_MS)
    if (dueAt < earliest) {
      earliest = dueAt
    }
  }
  if (!Number.isFinite(earliest)) {
    return
  }
  clearTimer(state)
  const delay = Math.max(earliest <= now ? 0 : MIN_RETRY_DELAY_MS, earliest - now)
  state.timer = setTimeout(() => {
    state.timer = null
    void runDrain(state, drainBatch)
  }, delay)
  state.timer.unref?.()
}

async function runDrain(state: QueueState, drainBatch: DrainBatch): Promise<void> {
  if (state.draining) {
    return
  }
  if (!isDeleteAgentTranscriptsEnabled(state.store.getSettings())) {
    state.pending.clear()
    clearTimer(state)
    await persistQueue(state)
    return
  }
  const now = Date.now()
  const due: QueuedTranscriptTarget[] = []
  for (const [id, target] of state.pending) {
    if ((target.retryAfter ?? 0) <= now) {
      due.push(target)
      state.pending.delete(id)
    }
  }
  if (due.length === 0) {
    scheduleNextDrain(state, drainBatch)
    return
  }
  state.draining = true
  const controller = new AbortController()
  state.abort = controller
  try {
    const { deferred } = await drainBatch(state.store, due, controller.signal)
    if (!controller.signal.aborted && isDeleteAgentTranscriptsEnabled(state.store.getSettings())) {
      for (const target of deferred) {
        state.pending.set(target.worktreeId, target)
      }
    }
  } catch (error) {
    console.warn('[workspace-cleanup] Deleted workspace transcript cleanup failed', error)
  } finally {
    state.draining = false
    if (state.abort === controller) {
      state.abort = null
    }
    await persistQueue(state)
    if (!controller.signal.aborted) {
      scheduleNextDrain(state, drainBatch)
    }
  }
}

/** Enqueues one deleted workspace for coalesced transcript cleanup and persists across quit. */
export function enqueueDeletedWorkspaceTranscriptTarget(
  store: RuntimeStore,
  target: DeletedWorkspaceTranscriptTarget,
  drainBatch: DrainBatch
): void {
  if (!isDeleteAgentTranscriptsEnabled(store.getSettings())) {
    return
  }
  const state = getQueueState(store)
  state.pending.set(target.worktreeId, target)
  while (state.pending.size > MAX_QUEUED_TARGETS) {
    const oldest = state.pending.keys().next().value
    if (oldest === undefined) {
      break
    }
    state.pending.delete(oldest)
  }
  void persistQueue(state)
  scheduleNextDrain(state, drainBatch)
}

/** Resumes any pending deleted-workspace transcript cleanups saved before quit. */
export function resumeDeletedWorkspaceTranscriptQueue(
  store: RuntimeStore,
  drainBatch: DrainBatch
): void {
  const state = getQueueState(store)
  void loadPersistedQueue(state).then(() => {
    scheduleNextDrain(state, drainBatch, true)
  })
}

/** Stops timers and aborts any in-flight deleted-workspace transcript cleanup on shutdown. */
export function stopDeletedWorkspaceTranscriptQueue(store: RuntimeStore): void {
  const state = queuesByStore.get(store)
  if (!state) {
    return
  }
  clearTimer(state)
  state.abort?.abort()
}
