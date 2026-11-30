import type { StateCreator } from 'zustand'
import type { AppState } from '../../types'
import type { RemoteServerUpdaterSnapshot } from '../../../../../shared/remote-runtime/host-catalog/remote-server-update'
import {
  isListedRemoteServer,
  type PublicKnownRuntimeEnvironment
} from '../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeRpcResponse } from '../../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeStatus } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { UpdateCheckOptions } from '../../../../../shared/updater/update-status-types'
import { unwrapRuntimeRpcResult } from '@/runtime/rpc/calls/runtime-rpc-result'
import {
  checkingRemoteServerUpdateEntry,
  inspectRemoteServerUpdate,
  runRemoteServerUpdate,
  type RemoteServerUpdateEntry,
  type RemoteServerUpdateTransport
} from '../../../../../shared/remote-runtime/host-updates/remote-server-update-coordinator'
import { remoteServerUpdateErrorMessage } from '@/runtime/hosts/updates/remote-server-update-errors'
import { runRemoteServerUpdateBatch } from '@/runtime/hosts/updates/remote-server-update-batch'
import {
  isRemoteServerUpdateActionable,
  isRemoteServerUpdateWithdrawn
} from './remote-server-update-eligibility'
import { reconcileObservedRemoteServerUpdate } from './remote-server-update-reconcile'
import {
  createRemoteServerUpdateRefreshQueue,
  type RemoteServerUpdateRefreshMode
} from './remote-server-update-refresh-queue'

const MAX_CONCURRENT_REMOTE_SERVER_UPDATES = 2

const UPDATE_RUNNING_PHASES: ReadonlySet<RemoteServerUpdateEntry['phase']> = new Set([
  'queued',
  'checking-update',
  'downloading',
  'restarting'
])

function callRemoteUpdater<TResult>(
  environmentId: string,
  method: string,
  params?: unknown,
  timeoutMs = 15_000
): Promise<TResult> {
  return window.api.runtimeEnvironments
    .call({ selector: environmentId, method, params, timeoutMs })
    .then((response) => unwrapRuntimeRpcResult(response as RuntimeRpcResponse<TResult>))
}

const transport: RemoteServerUpdateTransport = {
  getRuntimeStatus: (environmentId, timeoutMs, options) =>
    window.api.runtimeEnvironments
      .getStatus({ selector: environmentId, timeoutMs, ...options })
      .then((response) => unwrapRuntimeRpcResult<RuntimeStatus>(response)),
  getUpdaterStatus: (environmentId, timeoutMs) =>
    callRemoteUpdater<RemoteServerUpdaterSnapshot>(
      environmentId,
      'updater.getStatus',
      undefined,
      timeoutMs
    ),
  check: (environmentId, options) =>
    callRemoteUpdater<RemoteServerUpdaterSnapshot>(environmentId, 'updater.check', options),
  download: (environmentId) =>
    callRemoteUpdater<RemoteServerUpdaterSnapshot>(environmentId, 'updater.download'),
  install: (environmentId) => callRemoteUpdater(environmentId, 'updater.install'),
  wait: (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds)),
  describeError: remoteServerUpdateErrorMessage
}

export type RemoteServerUpdatesSlice = {
  remoteServerUpdates: Map<string, RemoteServerUpdateEntry>
  remoteServerUpdateCheckOptions: UpdateCheckOptions | null
  remoteServerUpdatesChecking: boolean
  remoteServerUpdatesRunning: boolean
  remoteServerUpdateDialogOpen: boolean
  remoteServerUpdatesLastCheckedAt: number | null
  setRemoteServerUpdateDialogOpen: (open: boolean) => void
  refreshRemoteServerUpdates: (
    options?: UpdateCheckOptions,
    mode?: RemoteServerUpdateRefreshMode
  ) => Promise<void>
  startRemoteServerUpdates: (environmentIds?: readonly string[]) => Promise<void>
}

export const createRemoteServerUpdatesSlice: StateCreator<
  AppState,
  [],
  [],
  RemoteServerUpdatesSlice
> = (set, get) => {
  const runRefreshPass = async (
    checkOptions: UpdateCheckOptions | undefined,
    environmentIds: ReadonlySet<string> | null
  ): Promise<readonly string[]> => {
    set({
      remoteServerUpdatesChecking: true,
      ...(checkOptions ? { remoteServerUpdateCheckOptions: checkOptions } : {})
    })
    get().setRuntimeEnvironments(await window.api.runtimeEnvironments.list())
    const environments = get().runtimeEnvironments.filter(isListedRemoteServer)
    const previous = get().remoteServerUpdates
    const batchRunning = get().remoteServerUpdatesRunning
    const targetedEnvironments: PublicKnownRuntimeEnvironment[] = []
    const skippedExplicitIds: string[] = []
    const initial = new Map<string, RemoteServerUpdateEntry>()
    let changed = environmentIds === null
    for (const environment of environments) {
      const existing = previous.get(environment.id)
      const targeted = environmentIds === null || environmentIds.has(environment.id)
      if (targeted && (!existing || !UPDATE_RUNNING_PHASES.has(existing.phase))) {
        targetedEnvironments.push(environment)
      } else if (targeted && checkOptions && batchRunning) {
        skippedExplicitIds.push(environment.id)
      }
      if (existing) {
        const kept =
          existing.name === environment.name ? existing : { ...existing, name: environment.name }
        if (kept !== existing) {
          changed = true
        }
        initial.set(environment.id, kept)
      } else if (targeted) {
        changed = true
        initial.set(environment.id, checkingRemoteServerUpdateEntry(environment))
      }
    }
    if (changed || initial.size !== previous.size) {
      set({ remoteServerUpdates: initial })
    }
    if (targetedEnvironments.length > 0) {
      const clientVersion = await window.api.updater.getVersion()
      await Promise.allSettled(
        targetedEnvironments.map(async (environment) => {
          const observed = await inspectRemoteServerUpdate(
            environment,
            clientVersion,
            transport,
            checkOptions
          )
          let deferred = false
          set((state) => {
            const existing = state.remoteServerUpdates.get(environment.id)
            if (existing && UPDATE_RUNNING_PHASES.has(existing.phase)) {
              deferred = Boolean(checkOptions && state.remoteServerUpdatesRunning)
              return state
            }
            const entry = reconcileObservedRemoteServerUpdate(existing, observed, checkOptions)
            if (entry === existing) {
              return state
            }
            const next = new Map(state.remoteServerUpdates)
            next.set(environment.id, entry)
            return { remoteServerUpdates: next }
          })
          if (deferred) {
            skippedExplicitIds.push(environment.id)
          }
        })
      )
    }
    if (targetedEnvironments.length > 0 || skippedExplicitIds.length === 0) {
      set({ remoteServerUpdatesLastCheckedAt: Date.now() })
    }
    return skippedExplicitIds
  }

  const refreshQueue = createRemoteServerUpdateRefreshQueue({
    isBatchRunning: () => get().remoteServerUpdatesRunning,
    isChecking: () => get().remoteServerUpdatesChecking,
    runPass: runRefreshPass,
    onIdle: () => set({ remoteServerUpdatesChecking: false })
  })

  return {
    remoteServerUpdates: new Map(),
    remoteServerUpdateCheckOptions: null,
    remoteServerUpdatesChecking: false,
    remoteServerUpdatesRunning: false,
    remoteServerUpdateDialogOpen: false,
    remoteServerUpdatesLastCheckedAt: null,

    setRemoteServerUpdateDialogOpen: (open) =>
      set({
        remoteServerUpdateDialogOpen: open,
        ...(open ? {} : { remoteServerUpdateCheckOptions: null })
      }),

    refreshRemoteServerUpdates: (options, mode) => refreshQueue.request(options, mode),

    startRemoteServerUpdates: async (environmentIds) => {
      if (get().remoteServerUpdatesRunning) {
        return
      }
      const selected = new Set(environmentIds ?? [])
      const state = get()
      const checkOptions = state.remoteServerUpdateCheckOptions
      const entries = [...state.remoteServerUpdates.values()].filter(
        (entry) =>
          isRemoteServerUpdateActionable(
            entry,
            state.runtimeStatusByEnvironmentId.get(entry.environmentId)
          ) &&
          (selected.size === 0 || selected.has(entry.environmentId))
      )
      if (entries.length === 0) {
        return
      }
      set((current) => {
        const next = new Map(current.remoteServerUpdates)
        for (const entry of entries) {
          next.set(entry.environmentId, { ...entry, phase: 'queued', error: null })
        }
        return { remoteServerUpdates: next, remoteServerUpdatesRunning: true }
      })
      try {
        await runRemoteServerUpdateBatch(
          entries,
          MAX_CONCURRENT_REMOTE_SERVER_UPDATES,
          async (entry) => {
            const current = get()
            if (
              isRemoteServerUpdateWithdrawn(
                current.runtimeStatusByEnvironmentId.get(entry.environmentId)
              )
            ) {
              set((latest) => {
                const next = new Map(latest.remoteServerUpdates)
                next.set(entry.environmentId, entry)
                return { remoteServerUpdates: next }
              })
              return
            }
            await runRemoteServerUpdate(
              entry,
              transport,
              (progress) => {
                set((latest) => {
                  const next = new Map(latest.remoteServerUpdates)
                  next.set(entry.environmentId, progress)
                  return { remoteServerUpdates: next }
                })
              },
              checkOptions ? { checkOptions } : undefined
            )
          }
        )
      } finally {
        set({ remoteServerUpdatesRunning: false, remoteServerUpdatesLastCheckedAt: Date.now() })
        refreshQueue.drainAfterBatch()
      }
    }
  }
}
