import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import { AI_VAULT_SCOPE_PATHS_MAX_COUNT } from '../../../../shared/ai-vault/contracts/ai-vault-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { parseWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { isDeleteAgentTranscriptsEnabled } from '../../../../shared/settings/workspace-chat-history-settings'
import { WORKSPACE_CLEANUP_RULE_GRACE_MS } from '../../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { splitWorktreeId } from '../../../../shared/worktree/id'
import type { WorktreeMeta } from '../../../../shared/worktree/meta-types'
import { createCodexRolloutHistoryReferencesClient } from '../../../codex/history/cleanup/codex-rollout-history-references-client'
import {
  goneFolderKey,
  goneFolderOf,
  readListedFolders,
  readWorkspaceParents,
  type GoneFolder
} from './deleted-workspace-folders'
import {
  sweepGoneWorkspaceFolderGroups,
  type ChatHistorySweepResult
} from './gone-workspace-folder-groups'
import {
  createHostTranscriptSweepDeps,
  deleteTranscriptTargets,
  isSweepableAgentSession,
  listInScope,
  type ChatHistorySweepDeps,
  type ChatHistoryTarget,
  type SweptSession
} from './deleted-workspace-chat-history'
import {
  enqueueDeletedWorkspaceTranscriptTarget,
  resumeDeletedWorkspaceTranscriptQueue,
  stopDeletedWorkspaceTranscriptQueue,
  type QueuedTranscriptTarget
} from './deleted-workspace-transcript-queue'

/** Identity and paths of one workspace that was just deleted, captured before its row was dropped. */
export type DeletedWorkspaceTranscriptTarget = {
  worktreeId: string
  cwds: readonly string[]
  /** When this workspace instance was created; transcripts older than this belong to an earlier occupant. */
  workspaceCreatedAt?: number
  /** When this workspace instance was deleted; transcripts written after this belong to a later occupant. */
  workspaceDeletedAt?: number
}

export type DeletedWorkspaceBatchSweepResult = ChatHistorySweepResult & {
  /** Targets with recent transcripts still inside the 1-hour grace window, carrying their next due time. */
  deferred: QueuedTranscriptTarget[]
}

function belongsToWorkspaceInstance(
  session: SweptSession,
  target: DeletedWorkspaceTranscriptTarget
): boolean {
  if (
    typeof target.workspaceCreatedAt !== 'number' ||
    !Number.isFinite(target.workspaceCreatedAt) ||
    typeof target.workspaceDeletedAt !== 'number' ||
    !Number.isFinite(target.workspaceDeletedAt) ||
    target.workspaceDeletedAt < target.workspaceCreatedAt
  ) {
    return false
  }
  if (session.structuredSession && session.structuredSession.workspaceId !== target.worktreeId) {
    return false
  }
  const modifiedAt = Date.parse(session.modifiedAt)
  if (
    !Number.isFinite(modifiedAt) ||
    modifiedAt < target.workspaceCreatedAt ||
    modifiedAt > target.workspaceDeletedAt
  ) {
    return false
  }
  if (session.createdAt != null) {
    const createdAt = Date.parse(session.createdAt)
    if (
      !Number.isFinite(createdAt) ||
      createdAt < target.workspaceCreatedAt ||
      createdAt > target.workspaceDeletedAt
    ) {
      return false
    }
  }
  return true
}

/** Deletes transcripts for a batch of deleted workspaces in one shared catalog, listing, and fork-index pass. */
export async function sweepDeletedWorkspaceAgentTranscriptsBatch(
  deps: ChatHistorySweepDeps,
  targets: readonly DeletedWorkspaceTranscriptTarget[]
): Promise<DeletedWorkspaceBatchSweepResult> {
  const empty: DeletedWorkspaceBatchSweepResult = {
    deleted: 0,
    failed: 0,
    freedBytes: 0,
    deferred: []
  }
  if (!deps.isEnabled() || deps.signal?.aborted || targets.length === 0) {
    return empty
  }
  const listed = await readListedFolders(deps.store)
  if (!listed.complete) {
    return empty
  }
  const parents = await readWorkspaceParents(deps.store, listed)
  if (parents.ids.size === 0) {
    return empty
  }
  const goneByPath = new Map<string, Promise<GoneFolder | null>>()
  const cachedGoneFolderOf = (path: string): Promise<GoneFolder | null> => {
    let pending = goneByPath.get(path)
    if (!pending) {
      pending = goneFolderOf(path)
      goneByPath.set(path, pending)
    }
    return pending
  }
  const targetsByFolderKey = new Map<string, DeletedWorkspaceTranscriptTarget[]>()
  const scopePaths = new Set<string>()
  const parentScopePaths = new Set<string>()
  for (const target of targets) {
    if (
      typeof target.workspaceCreatedAt !== 'number' ||
      !Number.isFinite(target.workspaceCreatedAt) ||
      typeof target.workspaceDeletedAt !== 'number' ||
      !Number.isFinite(target.workspaceDeletedAt) ||
      target.workspaceDeletedAt < target.workspaceCreatedAt
    ) {
      continue
    }
    for (const cwd of target.cwds) {
      if (!cwd || parseWslUncPath(cwd)) {
        continue
      }
      const folder = await cachedGoneFolderOf(cwd)
      if (!folder || !parents.ids.has(folder.ancestorId)) {
        continue
      }
      const key = goneFolderKey(folder)
      if (listed.claims.has(key)) {
        continue
      }
      const group = targetsByFolderKey.get(key) ?? []
      group.push(target)
      targetsByFolderKey.set(key, group)
      scopePaths.add(cwd)
      parentScopePaths.add(folder.ancestor)
      // Scope both spellings: agents record the physical cwd, worktree IDs hold the configured one.
      const realAncestor = await realpath(folder.ancestor).catch(() => null)
      if (realAncestor && realAncestor !== folder.ancestor) {
        scopePaths.add(join(realAncestor, folder.name))
        parentScopePaths.add(realAncestor)
      }
    }
  }
  if (targetsByFolderKey.size === 0) {
    return empty
  }
  // When a large batch exceeds the per-call scope cap, scope by workspace parents instead of chunking into multiple full-history inventories.
  const listingScopePaths =
    scopePaths.size > AI_VAULT_SCOPE_PATHS_MAX_COUNT && parentScopePaths.size < scopePaths.size
      ? [...parentScopePaths]
      : [...scopePaths]
  const sessions = await listInScope(deps, listingScopePaths)
  const matched: { path: string; chat: ChatHistoryTarget }[] = []
  const deferredById = new Map<string, QueuedTranscriptTarget>()
  for (const session of sessions) {
    if (!session.cwd || !isSweepableAgentSession(session)) {
      continue
    }
    const folder = await cachedGoneFolderOf(session.cwd)
    if (!folder) {
      continue
    }
    const key = goneFolderKey(folder)
    const folderTargets = targetsByFolderKey.get(key)
    if (!folderTargets) {
      continue
    }
    const owner = folderTargets.find((candidate) => belongsToWorkspaceInstance(session, candidate))
    if (!owner) {
      continue
    }
    const modifiedAt = Date.parse(session.modifiedAt)
    if (deps.now - modifiedAt >= WORKSPACE_CLEANUP_RULE_GRACE_MS) {
      matched.push({
        path: session.cwd,
        chat: { agent: session.agent, filePath: session.filePath }
      })
    } else {
      const retryAfter = modifiedAt + WORKSPACE_CLEANUP_RULE_GRACE_MS
      const existing = deferredById.get(owner.worktreeId)
      if (!existing || (existing.retryAfter ?? Number.POSITIVE_INFINITY) > retryAfter) {
        deferredById.set(owner.worktreeId, { ...owner, retryAfter })
      }
    }
  }
  const swept =
    matched.length > 0
      ? await sweepGoneWorkspaceFolderGroups(
          { ...deps, listed, parentIds: parents.ids },
          matched,
          (key, group, stillGone) => deleteTranscriptTargets(deps, key, group, stillGone)
        )
      : { deleted: 0, failed: 0, freedBytes: 0 }
  return { ...swept, deferred: [...deferredById.values()] }
}

/** Deletes only the transcripts belonging to one workspace that was just deleted. */
export function sweepDeletedWorkspaceAgentTranscripts(
  deps: ChatHistorySweepDeps,
  target: DeletedWorkspaceTranscriptTarget
): Promise<DeletedWorkspaceBatchSweepResult> {
  return sweepDeletedWorkspaceAgentTranscriptsBatch(deps, [target])
}

/** Deletes Claude Code and Codex transcripts for a batch of deleted workspaces sharing one fork-index worker. */
export function deleteAgentTranscriptsForDeletedWorkspaces(
  store: RuntimeStore,
  targets: readonly DeletedWorkspaceTranscriptTarget[],
  signal?: AbortSignal
): Promise<DeletedWorkspaceBatchSweepResult> {
  if (!isDeleteAgentTranscriptsEnabled(store.getSettings()) || targets.length === 0) {
    return Promise.resolve({ deleted: 0, failed: 0, freedBytes: 0, deferred: [] })
  }
  let references: ReturnType<typeof createCodexRolloutHistoryReferencesClient> | null = null
  const getReferences = (): ReturnType<typeof createCodexRolloutHistoryReferencesClient> => {
    references ??= createCodexRolloutHistoryReferencesClient(signal ?? new AbortController().signal)
    return references
  }
  return sweepDeletedWorkspaceAgentTranscriptsBatch(
    createHostTranscriptSweepDeps(store, signal, getReferences, () =>
      isDeleteAgentTranscriptsEnabled(store.getSettings())
    ),
    targets
  ).finally(async () => {
    if (references) {
      await references.save()
      await references.close()
    }
  })
}

/** Extracts a deleted local workspace's recorded cwds and creation time before its row is dropped. */
export function buildDeletedWorkspaceTranscriptTarget(
  worktreeId: string,
  meta: Pick<WorktreeMeta, 'priorWorktreeIds' | 'orcaCreatedAt' | 'createdAt'> | undefined,
  hostId?: ExecutionHostId
): DeletedWorkspaceTranscriptTarget | null {
  if (hostId && normalizeExecutionHostId(hostId) !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  const cwds = [worktreeId, ...(meta?.priorWorktreeIds ?? [])]
    .map((id) => splitWorktreeId(id)?.worktreePath)
    .filter((path): path is string => Boolean(path && !parseWslUncPath(path)))
  if (cwds.length === 0) {
    return null
  }
  const workspaceCreatedAt = meta?.orcaCreatedAt ?? meta?.createdAt
  const workspaceDeletedAt = Date.now()
  return {
    worktreeId,
    cwds,
    workspaceDeletedAt,
    ...(typeof workspaceCreatedAt === 'number' && Number.isFinite(workspaceCreatedAt)
      ? { workspaceCreatedAt }
      : {})
  }
}

/** Runs after a local workspace checkout is deleted; coalesces bulk deletes and persists across quit. */
export function scheduleDeletedWorkspaceAgentTranscriptsDeletion(
  store: RuntimeStore,
  target: DeletedWorkspaceTranscriptTarget | null
): void {
  if (!target || !isDeleteAgentTranscriptsEnabled(store.getSettings())) {
    return
  }
  enqueueDeletedWorkspaceTranscriptTarget(store, target, deleteAgentTranscriptsForDeletedWorkspaces)
}

export function startDeletedWorkspaceTranscriptCleanup(store: RuntimeStore): void {
  resumeDeletedWorkspaceTranscriptQueue(store, deleteAgentTranscriptsForDeletedWorkspaces)
}

export function stopDeletedWorkspaceTranscriptCleanup(store: RuntimeStore): void {
  stopDeletedWorkspaceTranscriptQueue(store)
}
