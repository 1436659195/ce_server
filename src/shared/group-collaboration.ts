/** Application contract only. The IM layer transports this as opaque encrypted data. */
export const GROUP_COLLABORATION_NAMESPACE = 'ce.group.collaboration'
export const GROUP_COLLABORATION_VERSION = 1
export type GroupCapability = 'read' | 'write' | 'execute'
export type GroupFeasibility = 'pending' | 'feasible' | 'partial' | 'needs_spike' | 'infeasible'
export type GroupCardState = 'evaluating' | 'awaiting_confirmation' | 'running' | 'blocked' | 'completed' | 'cancelled' | 'archived'
export interface GroupActor {
  memberId: string; ownerId: string; human: boolean; botId?: string; machineId?: string; guest?: boolean
}
export interface GroupRoomContext {
  roomId: string; ownerId: string; membershipEpoch: number; active: boolean; members: GroupActor[]
}
export interface GroupSource {
  messageRef: string; memberId: string; ownerId: string; createdAt: number; text: string
}
export interface GroupExperienceTag { tag: string; verifiedUses: number }
export interface LiveAgentCard {
  botId: string; memberId: string; platform: string; machineLabel: string; role: string; description: string
  capabilities: GroupCapability[]; workspaceTags: string[]; reach: 'online' | 'wake' | 'offline'; activeTasks: number
  experienceTags: GroupExperienceTag[]; revision: number; observedAt: number; expiresAt: number
  collaborationVersion: 1
}
export interface GroupFact {
  id: string; revision: number; text: string; sourceRef: string; authorMemberId: string; observedAt: number; kind: 'verified' | 'hypothesis'
}
export interface GroupBlocker {
  id: string; revision: number; text: string; kind: 'missing_capability' | 'veto' | 'approval' | 'unknown_execution' | 'offline' | 'other'
  authorMemberId: string; resolved: boolean; itemId?: string; approvalRef?: string
}
export interface GroupWorkProposal {
  id: string; title: string; goal: string; requiredCapabilities: GroupCapability[]; workspaceTags: string[]
  dependsOn: string[]; readOnly: boolean
}
export interface GroupAssessment {
  memberId: string; botId: string; round: number; decision: 'can_do' | 'need_probe' | 'veto' | 'out_of_scope'
  reason: string; itemIds: string[]; factIds: string[]; at: number
  /** Assigned by the host; a failed judgment is not evidence about business feasibility. */
  outcome?: 'assessed' | 'unavailable'; errorCode?: string; attemptId?: string
}
export interface GroupArtifactRef {
  id: string; accountId: string; name: string; mime: string; size: number; hash: string; messageRef?: string
}
export interface GroupWorkResult {
  summary: string; checks: string[]; limitations: string[]; artifacts: GroupArtifactRef[]; factIds: string[]
  accepted?: boolean
  review?: { decision: 'passed' | 'failed'; reason: string }
}
export interface GroupWorkItem extends GroupWorkProposal {
  revision: number; state: 'unclaimed' | 'claimed' | 'queued' | 'running' | 'waiting_dependency' | 'completed' | 'blocked' | 'stopping' | 'stopped'
  assigneeBotId?: string; assigneeMemberId?: string; reviewerBotId?: string; claimEpoch: number
  claimReason?: string; leaseUntil?: number; taskId?: string; result?: GroupWorkResult
  reviewState?: 'pending' | 'running' | 'passed' | 'failed'; reviewTaskId?: string; reviewResult?: GroupWorkResult
  executionExited?: boolean; unknownExecution?: boolean; reassignments: number
}
export interface GroupConfirmation {
  branch: 'all' | 'partial' | 'probe'; source: GroupSource; at: number
}
export interface GroupAmendment {
  opId: string; kind: 'append' | 'steer'; source: GroupSource; goalEpoch: number; itemId?: string
}
export interface GroupPlanningState {
  attemptId: string; goalEpoch: number; status: 'pending' | 'running' | 'failed' | 'succeeded'
  errorCode?: string; error?: string; retryable?: boolean
}
export interface GroupCollaborationCard {
  id: string; roomId: string; ownerId: string; membershipEpoch: number; coordinatorBotId: string; coordinatorMemberId: string
  revision: number; goalEpoch: number; goal: string; acceptance: string[]; constraints: string[]; source: GroupSource
  state: GroupCardState; feasibility: GroupFeasibility; conclusion: string; summaryMemberId: string
  facts: GroupFact[]; items: GroupWorkItem[]; blockers: GroupBlocker[]; assessments: GroupAssessment[]
  round: number; stallRounds: number; progressDigest?: string; confirmation?: GroupConfirmation
  amendments?: GroupAmendment[]; probePlan?: GroupWorkProposal[]; planning?: GroupPlanningState; assessmentAttempts?: Record<string,string>
  createdAt: number; updatedAt: number; evaluationDeadline: number
}
export interface GroupWorkBinding {
  roomId: string; cardId: string; itemId: string; goalEpoch: number; claimEpoch: number
  coordinatorBotId: string; coordinatorMemberId: string; membershipEpoch: number; readOnly: boolean
  /** Omitted means the primary executor; reviewers have a separate readonly claim. */
  phase?: 'review'
}
interface CommandBase {
  type: 'command'; opId: string; roomId: string; cardId: string; membershipEpoch: number
  expectedRevision: number; goalEpoch: number
}
export type GroupCollaborationCommand = CommandBase & (
  | { action: 'create'; goal: string; acceptance: string[]; constraints?: string[]; coordinatorBotId: string; coordinatorMemberId: string; items?: GroupWorkProposal[]; source?: GroupSource; retryOf?: string }
  | { action: 'confirm'; branch: 'all' | 'partial' | 'probe' }
  | { action: 'append'; text: string; itemId?: string }
  | { action: 'steer'; goal: string; acceptance: string[]; constraints?: string[] }
  | { action: 'retry_plan'; retryOf: string }
  | { action: 'retry_assessment' }
  | { action: 'cancel' | 'archive' | 'sync' | 'next_round' }
  | { action: 'assess'; assessment: GroupAssessment }
  | { action: 'fact'; fact: GroupFact; expectedItemRevision?: number }
  | { action: 'blocker'; blocker: GroupBlocker; expectedItemRevision?: number }
  | { action: 'heartbeat'; itemId: string; claimEpoch: number; taskId: string; phase?: 'review' }
  | { action: 'started'; itemId: string; claimEpoch: number; taskId: string; phase?: 'review' }
  | { action: 'result'; itemId: string; claimEpoch: number; taskId: string; result: GroupWorkResult; phase?: 'review' }
  | { action: 'stopped'; itemId: string; claimEpoch: number; taskId: string; exited: boolean; unknown: boolean; completed?: boolean; phase?: 'review' }
)
export interface GroupCollaborationSnapshot { type: 'snapshot'; card: GroupCollaborationCard; opId?: string }
export interface GroupCollaborationReceipt {
  type: 'receipt'; roomId: string; cardId: string; opId: string; accepted: boolean; revision: number
  coordinatorMemberId: string; error?: string
}
export interface GroupAgentCardEvent { type: 'agent_card'; roomId: string; membershipEpoch: number; card: LiveAgentCard }
export type GroupCollaborationPayload = GroupCollaborationCommand | GroupCollaborationSnapshot | GroupCollaborationReceipt | GroupAgentCardEvent
export interface GroupCollaborationApplication {
  namespace: typeof GROUP_COLLABORATION_NAMESPACE; version: 1; payload: GroupCollaborationPayload
}
/** Identity is supplied by verified IM metadata, never by application JSON. */
export interface GroupCollaborationDelivery {
  roomId: string; messageRef: string; actor: GroupActor; membershipEpoch: number; createdAt: number
  /** Verified plaintext of a normal human message; empty for opaque application commands. */
  messageText?: string
}
