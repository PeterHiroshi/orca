import { Activity } from 'react'
import type { AgentType } from '../../../../../../shared/agent-status/contracts/agent-status-types'
import type { RuntimeClientTarget } from '../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { ActivityPortalContainer } from '@/components/ui/activity-portal-container'
import { NativeChatComposerEditorOwner } from '../../composer/editor/native-chat-composer-editor-owner'
import NativeChatView from '../../NativeChatView'

/** Lazy slot body so terminal-only workbenches never load TipTap/ProseMirror before a chat opens. */
export default function NativeChatSurfaceSlotContent({
  tabId,
  groupId,
  sessionId,
  agent,
  isActive,
  isFocusedGroup,
  effectsConnected,
  target
}: {
  tabId: string
  groupId: string
  sessionId: string
  agent: AgentType
  isActive: boolean
  isFocusedGroup: boolean
  effectsConnected: boolean
  target: RuntimeClientTarget
}): React.JSX.Element {
  return (
    <NativeChatComposerEditorOwner>
      <ActivityPortalContainer visible={isActive}>
        <Activity mode={effectsConnected ? 'visible' : 'hidden'}>
          <NativeChatView
            mode="structured"
            tabId={tabId}
            groupId={groupId}
            sessionId={sessionId}
            agent={agent}
            isVisible={isActive}
            isFocusedGroup={isFocusedGroup}
            target={target}
          />
        </Activity>
      </ActivityPortalContainer>
    </NativeChatComposerEditorOwner>
  )
}
