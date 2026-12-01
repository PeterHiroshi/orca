// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../shared/bot-types'
import type { BotGroup } from '../../../../shared/bots/bot-group'
import type { BotGroupTranscript } from '../../../../shared/bots/bot-group-transcript'

const BOT: Bot = {
  id: 'bot-a',
  name: 'Alpha',
  hostId: 'local',
  folder: 'alpha',
  folderWorkspaceId: 'w-alpha',
  agent: 'claude',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: 'home-a',
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

const GROUP: BotGroup = {
  id: 'group-1',
  name: 'Crew',
  hostId: 'local',
  revision: 1,
  createdAt: 1,
  folder: 'crew',
  folderWorkspaceId: 'w-crew',
  replyMode: { kind: 'mentions' },
  members: [{ botId: 'bot-a', sessionId: 'bot-group-member-main-a' }],
  threads: [
    {
      id: 'thread-1',
      title: 'Release thread',
      createdAt: 2,
      members: [{ botId: 'bot-a', sessionId: 'bot-group-member-thread-a' }]
    }
  ]
}

const BOTS: readonly Bot[] = [BOT]
const GROUPS: readonly BotGroup[] = [GROUP]

let sessionReads = 0
let resolveTranscript: ((page: BotGroupTranscript) => void) | null = null

vi.mock('@/lib/bot-catalog', () => ({ useBots: () => BOTS }))
vi.mock('@/lib/bot-group-list', () => ({ useBotGroups: () => GROUPS }))
vi.mock('@/lib/bot-group-rpc', () => ({
  // Keep the transcript read pending until the test resolves it, matching a real reload.
  callBotGroupRpc: () =>
    new Promise<BotGroupTranscript>((resolve) => {
      resolveTranscript = resolve
    })
}))
vi.mock('../native-chat/session/structured/use-structured-agent-session', () => ({
  useStructuredAgentSession: () => {
    sessionReads += 1
    if (sessionReads > 100) {
      throw new Error(`Infinite render loop detected (${sessionReads} session reads)`)
    }
    // Mirrors the real hook returning a fresh object literal on every render.
    return {
      journalItems: [],
      submissions: [],
      readCurrent: false,
      hasOlder: false,
      loadingOlder: false,
      loadOlder: async () => {},
      isWorking: false,
      prompts: [],
      optionSnapshot: [],
      optionSurface: {
        getSnapshot: () => [],
        subscribe: () => () => {},
        setOption: async () => ({ snapshot: [] }),
        invokeAction: async () => ({ snapshot: [] })
      },
      capturePresentation: () => () => true,
      queuedMessages: { holds: () => false },
      cancel: async () => {},
      respond: async () => {}
    }
  }
}))
vi.mock('../native-chat/composer/NativeChatComposer', () => ({
  NativeChatComposer: () => null
}))
vi.mock('../native-chat/use-native-chat-surface', () => ({
  useNativeChatSurface: () => ({
    rootRef: { current: null },
    rootProps: {},
    appearance: {},
    find: { open: () => {}, onKeyDownCapture: () => {} },
    onLinkClick: undefined,
    requestLinkActions: () => {},
    linkActionRequest: null,
    closeLinkActions: () => {},
    menu: null,
    sessionHistory: 'workspace'
  })
}))
vi.mock('../native-chat/NativeChatSurface', () => ({
  NativeChatSurface: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  NativeChatSurfaceFindBar: () => null
}))
vi.mock('../native-chat/attachments/intake/NativeChatPaneFileDropSurface', () => ({
  NativeChatPaneFileDropSurface: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  )
}))
vi.mock('../native-chat/NativeChatTranscriptViewport', () => ({
  NativeChatTranscriptViewport: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  )
}))
vi.mock('../native-chat/messages/rows/NativeChatMessageRow', () => ({
  MessageRow: () => null
}))
vi.mock('./BotGroupTurn', () => ({ BotGroupTurn: () => null }))
vi.mock('./BotGroupApprovalDock', () => ({ BotGroupApprovalDock: () => null }))
vi.mock('./BotGroupRemoteAsk', () => ({ BotGroupRemoteAsk: () => null }))
vi.mock('./BotGroupPeerRequestLine', () => ({ BotGroupPeerRequestLine: () => null }))
vi.mock('./BotGroupTranscriptOwner', () => ({
  BotGroupTranscriptOwner: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useBotGroupFileContexts: () => new Map()
}))
vi.mock('./use-bot-group-composer-room', () => ({
  useBotGroupComposerRoom: () => ({ room: undefined, mentionNames: [], recipientId: null })
}))
vi.mock('./use-bot-group-composer-transport', () => ({
  useBotGroupComposerTransport: () => ({})
}))
vi.mock('./use-bot-transcript-follow', () => ({
  useBotTranscriptFollow: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    scrollerProps: {},
    toolRunScroll: null,
    forwardedGesture: () => {},
    showJump: false,
    jumpToLatest: () => {},
    transcriptRef: { current: null },
    scrollMessageToTop: () => {}
  })
}))
vi.mock('./use-bot-group-room-read', () => ({ useBotGroupRoomRead: () => {} }))

import { BotGroupChat } from './BotGroupChat'

afterEach(() => {
  cleanup()
  sessionReads = 0
  resolveTranscript = null
})

describe('BotGroupChat', () => {
  it('does not enter an infinite render loop when mounting a group thread before transcript data loads', async () => {
    const errors: unknown[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      const message = args.join(' ')
      errors.push(message)
      if (message.includes('Maximum update depth exceeded')) {
        throw new Error(message)
      }
    })
    try {
      render(<BotGroupChat roomId="thread-1" tabId="tab-thread-1" isVisible isFocusedGroup />)
      expect(sessionReads).toBe(1)
      await act(async () => {
        resolveTranscript?.({
          group: { ...GROUP, members: GROUP.threads![0]!.members },
          messages: [],
          hasEarlier: false
        })
      })
      expect(sessionReads).toBe(2)
      expect(errors.some((msg) => String(msg).includes('Maximum update depth exceeded'))).toBe(
        false
      )
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('does not loop when a group thread stays mounted while hidden', () => {
    const errors: unknown[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      const message = args.join(' ')
      errors.push(message)
      if (message.includes('Maximum update depth exceeded')) {
        throw new Error(message)
      }
    })
    try {
      render(
        <BotGroupChat
          roomId="thread-1"
          tabId="tab-thread-1"
          isVisible={false}
          isFocusedGroup={false}
        />
      )
      expect(sessionReads).toBe(1)
      expect(errors.some((msg) => String(msg).includes('Maximum update depth exceeded'))).toBe(
        false
      )
    } finally {
      errorSpy.mockRestore()
    }
  })
})
