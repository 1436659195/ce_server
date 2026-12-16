import type { ContactPatch, ContactView } from './proactive'
import type { BotOperation, BotPermissions } from '../bot-permissions'

/** 聊天中仅传引用；路径和操作者身份由本机账本保存。 */
export interface RuntimeAttachment {
  id: string; kind: 'upload' | 'artifact'; botId: string; name: string; mime: string; size: number; hash: string
  mirrors?: Array<{ botId: string; id: string }>
}
export interface RuntimeUpload {
  id: string; botId: string; groupId: string; ownerPhoneId: string; requestId: string
  name: string; mime: string; size: number; hash?: string; path: string; offset: number
  state: 'uploading' | 'ready' | 'cancelled'; createdAt: number; claimed?: boolean; sharedBlob?: boolean
}
export type RuntimeUploadRequest =
  | { action: 'begin'; requestId: string; name: string; mime: string; size: number; hash?: string; groupId?: string }
  | { action: 'inline'; requestId: string; name: string; mime: string; size: number; hash: string; data: string; groupId?: string }
  | { action: 'chunk'; uploadId: string; offset: number; data: string }
  | { action: 'finish'; uploadId: string; hash: string }
  | { action: 'cancel'; uploadId: string }

export type RuntimeEngine = 'claude' | 'codex'
export type Effort = 'auto' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent'
export interface EngineTarget { engine: RuntimeEngine; model: string; effort: Effort }
export interface WorkerProfile extends EngineTarget { id: string; primary: boolean; description: string }
export type WorkerEngine = RuntimeEngine | 'auto' | 'prefer-claude' | 'prefer-codex'
export interface RuntimeSettings {
  soul?: string
  routerEngine?: RuntimeEngine
  routerEffort?: Effort
  workerProfiles?: WorkerProfile[]
  workerEngine?: WorkerEngine
  workerModel?: string
  communicationMode?: 'open' | 'scoped'
  assistantDetached?: boolean
  botId: string
  mode: 'disabled' | 'router-worker'
  revision: number
  profile: string
  model: string
  avatarId?: string
  scope?: string
  exclusions?: string
  error?: string
  /** 有主人消息的前台轮次累计数；不决定记忆有效期。 */
  rounds?: number
}
export type RuntimeSettingsPatch = Partial<
  Pick<RuntimeSettings, 'soul' | 'routerEngine' | 'routerEffort' | 'workerProfiles' | 'workerEngine' | 'workerModel' | 'mode' | 'profile' | 'model' | 'avatarId' | 'scope' | 'exclusions' | 'communicationMode'>
> & { proactive?: ContactPatch }
/** Reusable content is separate from the delivery report and belongs to one Bot. */
export interface ExperienceScope { project?: string; service?: string; os?: string; versionRange?: string | null; version?: string }
export interface ExperienceRef { experienceId: string; version: number }
export interface ExperienceContent {
  title: string; object: string; goal: string; applicability: string; scope?: ExperienceScope
  pitfalls: string[]; steps: string[]; verification: string[]; detail?: string; artifactIds?: string[]
}
export interface ExperienceSaveCommand {
  requestId: string; id?: string; expectedVersion?: number; content: ExperienceContent; changeSummary: string
}
export interface ExperienceSource { taskId?: string; inboxId?: string; replyId?: string; ownerControl?: { actorId: string; requestId: string } }
export interface ExperienceUsageReport extends ExperienceRef {
  status: 'applied' | 'adapted' | 'skipped' | 'failed'; appliedSteps: string[]; result: string
}
export interface ExperienceStats { displays: number; reads: number; adopted: number; succeeded: number; legacyExposures: number }
export interface ExperienceMaterial { artifactId: string; hash: string; revision: number; name: string; mime: string }
export interface RuntimeExperience {
  id: string; botId: string; state: 'active' | 'needs_review' | 'disabled' | 'retired'
  object: string; goal: string; approach: string; detail: string; checks: string[]; verified: boolean
  sourceTaskId: string; sourceCaseId: string
  /** Compatibility alias for actual adoption only; historical impressions live in stats.legacyExposures. */
  uses: number; lastUsedAt?: number
  platform: string; toolFingerprint: string; migrated?: true; createdAt: number; updatedAt: number
  format?: 2; kind?: 'lesson' | 'report'; version?: number; title?: string; applicability?: string; scope?: ExperienceScope
  pitfalls?: string[]; steps?: string[]; verification?: string[]; materials?: ExperienceMaterial[]; stats?: ExperienceStats
  changeSummary?: string; source?: ExperienceSource
}
/** 主人的偏好或规矩。按渠道（groupId）和对话角色（senderId）分开存。 */
export type MemoryTier = 'mid' | 'long'
export type MemoryStatus = 'active' | 'superseded' | 'suppressed' | 'revoked' | 'expired'
export interface MemoryScope { project?: string; caseId?: string; taskId?: string }
export interface RuntimeMemory {
  id: string; botId: string
  channel: string; senderId: string
  tier: MemoryTier; status: MemoryStatus
  format?: 2; version?: number; topic?: string; kind?: 'preference' | 'fact' | 'agreement'
  core?: boolean; scope?: MemoryScope; startsAt?: number
  end?: { kind: 'task' | 'case'; id: string }
  overrides?: string[]; recalls?: number; uses?: number; lastUsedAt?: number
  /** 规矩本身，一句话。 */
  prompt: string
  /** 什么时候适用；不写表示对每轮都适用。 */
  appliesTo?: string
  /** 原话：哪条消息、引文、上下文。该消息被撤回 → 本条作废。 */
  source: { inboxId: string; quote: string; context: string; sentAt: number }
  extraSources?: Array<{ inboxId: string; quote: string }>
  triggers: { count: number; lastTriggeredAt?: number }
  /** 仅按 expiresAt / end 到期；bornRound、promotedAt 是旧版历史字段。 */
  bornRound?: number; expiresAt?: number
  promotedAt?: number
  supersedes?: string; supersededBy?: string; suppressedBy?: string; revokedReason?: string
  /** 长期 30 天没被触发：进「待你看一眼」，只提示不删。 */
  needsReview?: boolean
  /** 自动复核只更新审核时间，不延长记忆有效期。 */
  lastReviewedAt?: number; nextReviewAt?: number
  createdAt: number; updatedAt: number
}
export type MemoryLogAction = 'create' | 'duplicate' | 'supersede' | 'promote' | 'expire' | 'suppress' | 'unsuppress' | 'revoke' | 'review' | 'update' | 'override' | 'purge'
/** 记忆的变更流水，只增不改。 */
export interface RuntimeMemoryLog {
  id: string; botId: string; memoryId: string; action: MemoryLogAction
  actor: 'memory' | 'router' | 'owner' | 'host'
  before?: Partial<RuntimeMemory>; after?: Partial<RuntimeMemory>; note?: string; at: number
}
export interface MemoryJob { state: 'queued' | 'running' | 'done' | 'failed'; scheduledAt: number; finishedAt?: number; error?: string }
/** 主人对一条记忆或经验的管理动作；只有 owner 能用。 */
export interface RuntimeMemoryControl {
  requestId: string
  action: 'suppress' | 'unsuppress' | 'revoke' | 'purge' | 'add' | 'confirm_review' | 'enable' | 'disable'
  id?: string
  text?: string
  note?: string
  target?: 'memory' | 'experience'
}

export interface RuntimeAutomationItem {
  id: string
  kind: 'cron' | 'metric'
  name: string
  payload: string
  schedule: import('./automation/schedule').AutomationSchedule
  condition?: import('./automation/conditions').MetricCondition
  status: 'enabled' | 'paused' | 'completed'
  revision: number
  checks: number
  successes: number
  failures: number
  nextCheckAt?: number
  lastRunAt?: number
  error?: string
  createdAt: number
  updatedAt: number
}

export type RuntimeAutomationControl =
  | {
      requestId: string
      action: 'create'
      name: string
      payload: string
      schedule: import('./automation/schedule').AutomationSchedule
      condition?: import('./automation/conditions').MetricCondition
    }
  | {
      requestId: string
      action: 'toggle'
      id: string
      expectedRevision: number
      enabled: boolean
    }
  | {
      requestId: string
      action: 'delete'
      id: string
      expectedRevision: number
    }
/** 身份、目录与权限均由 ChatHub 生成，不接受模型或手机声称的 owner。 */
export interface RuntimeBot {
  botId: string
  name: string
  groupId: string
  ownerPhoneId: string
  sourceCwd: string
  directory: string
  permissions: BotPermissions
  policyRevision: number
  commandSandbox: boolean
  /** 新版宿主默认提供全权限 Worker；缺省兼容旧的受控工具运行方式。 */
  workerAccessMode?: 'full-access'
  platform: string
  /** 其他电脑连接:这台数字人被授权操作的另外几台电脑(不带任何密钥)。 */
  computers?: RuntimeComputer[]
}
/** 一台「其他电脑」:数字人可用的远程终端。密钥留在宿主,不进运行时。 */
export interface RuntimeComputer {
  id: string
  label: string
  /** 授权目录的逻辑路径(相对对端文件根目录,以 / 开头)。 */
  directory: string
  directoryAbs: string
  platform?: string
}
/** 一条远程命令的审计记录。 */
export interface RuntimeRemoteOp {
  id: string
  botId: string
  taskId: string
  runId: string
  computerId: string
  computerLabel: string
  directory: string
  command: string
  state: 'running' | 'done' | 'failed' | 'unknown'
  exitCode?: number
  /** 清理后输出的开头一段(给人看)。 */
  outputHead: string
  /** 清理后输出总字数。 */
  outputChars: number
  error?: string
  createdAt: number
  finishedAt?: number
}
/** Resolved from authenticated IM addressing, never from delivery routes or model text. */
export interface RuntimeGroupAddressing {
  botIds: string[]
  all: boolean
  quote?: { messageRef: string; authorBotId: string; taskId?: string; questionId?: string }
}
export interface RuntimeInbox {
  /** Authoritative IM event reference when seq is only a local Runtime compatibility alias. */
  sourceMessageRef?:string
  /** Peer messages are Bot facts, never fabricated owner instructions. */
  author?: 'human' | 'bot'; peerRequestId?: string; rootSourceId?: string; sourceSeq?: number
  id: string; botId: string; groupId: string; seq: number; senderId: string; memberId: string
  text: string; createdAt: number; state: 'pending' | 'routed' | 'failed'; error?: string; decision?: unknown
  /** 本机持久化接收时间，收消息等待不信任客户端时钟。 */
  receivedAt?: number
  conversationEpoch?: number; mentioned?: boolean; executionBotId?:string
  groupAddressing?: RuntimeGroupAddressing
  relevance?: { decision: 'relevant' | 'irrelevant' | 'uncertain'; checkedAt: number }
  targetTaskId?: string; questionId?: string
  attachments?: RuntimeAttachment[]
  /** 主人撤回了这条消息：本地原文清空，以它为来源的规矩作废。 */
  revokedAt?: number
  /** 慢路记忆整理挂在锚点消息上：同一批只整理一次。 */
  memoryJob?: MemoryJob
}
/** 工作档案：累计范围、进展、成果归属。不持有会话身份 —— 会话属于工单，卷宗只提供上下文。 */
export interface RuntimeCase {
  id: string; botId: string; title: string; object: string; goal: string; summary: string
  /** goal 是累计工作范围，summary 是最近进展；改名不改变身份。 */
  aliases?: string[]; revision?: number; createdAt: number; updatedAt: number
}
export interface RuntimeCaseUpdate { expectedRevision: number; title?: string; goal?: string }
export interface RuntimeCaseDecision { kind: 'new' | 'existing'; reason: string; relation?: 'follow_up' | 'revision' | 'next_step' }
export interface RuntimeMandate {
  ownerPhoneId: string; policyRevision: number; directory: string
  allowedOps: BotOperation[]; exclusions: string[]; mode: 'execute' | 'assess'
  executionMode?: 'full-access'
  directoryIsolation?: 'soft'
  safetyInstructions?: string
}
export interface RuntimeTokenUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
  totalTokens: number
  contextUsedPct: number
  contextEstimated?: boolean
  estCostUsd?: number
  model: string
  elapsedSec: number
}
export interface RuntimeTaskStep {
  id: string
  time: string
  kind: 'plan' | 'tool' | 'command' | 'check' | 'wait' | 'done' | 'error'
  text: string
  detail?: string
}
export interface RuntimeUsageSummary {
  monthlyTokens: {
    used: number
    inputTokens: number
    outputTokens: number
    cachedTokens: number
    tasksCompleted: number
    estCostUsd: number
  }
}
export type RuntimeTaskState = 'queued' | 'running' | 'waiting_user' | 'completed' | 'stopping' | 'stopped' | 'recovering' | 'failed'
export interface ResultDelivery {
  state: 'pending' | 'accepted' | 'blocked'
  reason?: string
  retryable: boolean
}
export interface RuntimeTask {
  workerEngine?: RuntimeEngine
  workerProfileId?: string
  suggestedWorkerEngine?: RuntimeEngine
  executionEngine?: RuntimeEngine
  /** Computed from durable result replies, independent of execution state. */
  resultDelivery?: ResultDelivery
  /** The immutable real human message which explicitly addressed this Bot for the original work. */
  /** Host-issued group assignment, never supplied by the model. */
  groupWork?: import('../../shared/group-collaboration').GroupWorkBinding
  publicSummary?:string
  publicResult?:{text:string;artifactIds:string[];sourceIds:string[];revision:number}
  peerWait?: { requestId: string; runId: string }
  peer?: { external?:boolean; requestId: string; rootId: string; rootTaskId: string; rootBotId: string; rootSourceId: string; parentRequestId?: string }
  /** A scheduled task references its actual source message and a separately persisted trigger. */
  automationOccurrenceId?: string
  id: string; botId: string; caseId: string; originInputId: string; groupId: string; requesterMemberId: string
  /** 简短任务标题（前端列表/进度条展示）；缺省时前端回退 goal 摘要。 */
  title?: string
  goal: string; acceptance: string[]; mandate: RuntimeMandate; state: RuntimeTaskState; revision: number
  summary: string; createdAt: number; updatedAt: number; queuedAt?: number; latestRunId?: string; error?: string
  executionGuidance?: string
  experienceRefs?: ExperienceRef[]
  review?: { state: 'pending' | 'approved' | 'changes_requested'; rounds: number; feedback?: string }
  caseDecision?: RuntimeCaseDecision
  sessionOrigin?: 'inherited' | 'new'; sessionReason?: string
  resumeSessionFrom?: string
  /** owner 明确继续后更新目录授权；旧工单内容保留，首次执行必须新建 Session。 */
  directoryContinuation?: {
    fromDirectory: string; toDirectory: string; previousPolicyRevision: number; policyRevision: number
    actor: string; requestId: string; confirmedAt: number; confirmationText: string
    previousQuestion?: RuntimeTask['question']; sessionRunId?: string
  }
  /** 摘要本身的记录时间；普通状态/需求变更不刷新它。旧账本可能没有。 */
  summaryUpdatedAt?: number
  question?: { id: string; text: string; options: string[]; createdAt: number; directoryChange?: { fromDirectory: string; toDirectory: string; policyRevision: number } }
  /** Worker 不阻塞的提问：问题已发出，任务继续；没人答时按跟进规则最多再提一次。 */
  followup?: { questionId: string; text: string; askedAt: number; askCount: number }
  /** Router 选定的前序附件消息；宿主校验同一 owner、Bot 和私聊。 */
  attachmentInputIds?: string[]
  /** 同一轮接单的所有原始气泡；旧工单使用 originInputId。 */
  originInputIds?: string[]
  /** 旧工单可缺省；新文件交付任务必须附成果才能完成。 */
  delivery?: 'chat' | 'files'
  /** 「继续」来的时候任务还在停止过程中：记下意图，真正停下后由宿主自动恢复。 */
  resumeIntent?: { requestId: string; actor: string; requestedAt: number; expiresAt: number; expired?: true; inputIds?: string[]; executionGuidance?: string }
  /** 实时执行进度估算 (0-100)、当前步骤说明、Token 遥测与结构化步骤时间线。 */
  pct?: number
  currentStep?: string
  tokens?: RuntimeTokenUsage
  steps?: RuntimeTaskStep[]
}
export interface RuntimeTaskInput {
  author?: 'human' | 'bot'; peerRequestId?: string; rootSourceId?: string; sourceSeq?: number
  id: string; botId: string; taskId: string; inboxId: string; kind: 'append' | 'ask_worker' | 'answer' | 'correction'
  text: string; revision: number; delivery: 'pending' | 'accepted' | 'unknown'; consumedAt?: number
  resolution?: string; createdAt: number
  inboxIds?: string[]
  executionGuidance?: string
  experienceRefs?: ExperienceRef[]
  attachments?: RuntimeAttachment[]
}
export interface RuntimeRun {
  context?: { pct: number; estimated: boolean }
  handoff?: SessionHandoff
  engine?: RuntimeEngine
  effort?: Effort
  workerProfileId?: string
  model?: string
  inputRevision?:number
  sourceRefs?:Array<{id:string;version:number}>
  conversationId?:string
  id: string; botId: string; taskId: string; threadId?: string; turnId?: string
  fingerprint?: string
  /** Remote grant identities, no credentials; retained while exit is unknown. */
  remoteClaims?: Array<{ key: string; computerId: string }>
  clientExited?: true
  /** Advisory write scope, held until explicitly released or confirmed run exit. */
  changeClaims?: string[]
  state: 'starting' | 'running' | 'draining' | 'exited' | 'unknown'; createdAt: number; updatedAt: number
  reconciliation?: { actor: string; at: number; note: string; confirmedStopped: true }
}
export interface SessionHandoff {
  reason: 'capacity' | 'quality' | 'restart' | 'configuration'
  fromTaskId: string
  goal: string
  progress?: string
  corrections?: string[]
  verified?: string
  next: string
  artifacts: string[]
}
export interface SessionState {
  archived?: boolean
  successor?: string
  correction?: { inputId: string; quote: string; repeated?: boolean }
  restart?: boolean
  brief?: { verified?: string; next: string }
  choice?: { taskId: string; mode: 'resume' | 'restart' }
}
export interface RuntimeOperation {
  id: string; botId: string; taskId: string; runId: string; callId: string; tool: string
  arguments: Record<string, unknown>; operation: BotOperation; policyRevision: number
  state: 'pending_approval' | 'approved' | 'running' | 'completed' | 'failed' | 'unknown' | 'reconciled'
  createdAt: number; expiresAt?: number; result?: string; error?: string
  reconciliation?: { actor: string; at: number; note: string; confirmedStopped: true }
}
export interface RuntimeReply {
  openCommunication?: true
  directedMessage?: {instructionId: string; requestText: string}
  /** Host-created public synthesis; never accepted from model or application JSON. */
  groupSummary?: {cardId:string;goalEpoch:number;membershipEpoch:number;resultDigest:string;attachments:RuntimeAttachment[]}
  /** Exact host-approved fragment delivery; never accepted from model output. */
  sharingFragmentId?: string
  conversationEpoch?:number
  sourceRefs?:Array<{id:string;version:number}>
  lesson?: Omit<ExperienceSaveCommand, 'requestId'>
  /** Final Worker assessment alternative to a lesson; absent on historical results. */
  noLessonReason?: string
  experienceUsage?: ExperienceUsageReport[]
  automationOccurrenceId?: string
  id: string; key: string; botId: string; groupId: string; inputId?: string; taskId?: string; runId?: string
  author: 'router' | 'worker'; purpose: 'chat' | 'ack' | 'answer' | 'question' | 'result' | 'unable'
  text: string; format?: 'plain' | 'markdown'; artifactIds?: string[]; artifactSummaries?: RuntimeArtifactSummary[]; checks?: string[]; policyRevision: number; state: 'pending' | 'routed' | 'sent' | 'cancelled'; createdAt: number
  taskRevision?: number; questionId?: string
  /** 发送已开始但没有成功回执时，保留同一 ID 重试，不假定从未发出。 */
  attemptedAt?: number; sentAt?: number; sentOrder?: number
  /** A Runtime-only tool send needs a live authorized turn before entering the IM outbox. */
  messagingTurnRequired?: true
  deliveryBlocked?: true
  deliveryError?: string
  cancelReason?: string; supersededBy?: string
  /** 一次模型回复的气泡分组，发送间隔从上一泡实际送达起算。 */
  replyGroupId?: string; bubbleIndex?: number
  /** Worker原文是内部消息；只有关联它的Router表达可以对外发送。 */
  sourceReplyId?: string
  routingAttempts?: number; nextRoutingAt?: number; routingError?: string
  routingBasis?: string
  /** 仅v1升级迁移标记：旧版本已经开始发送的消息，保持原ID/正文完成传输重试。 */
  legacyDeliveryRecovery?: true
  /** 不阻塞提问的再次提醒：前台可以决定不再提（0 个气泡并写依据）。 */
  proactiveRunId?: string
  followupReminder?: true
}
export interface RuntimeArtifactSummaryInput {
  artifactId: string; summary: string; requirements: string[]; checks: string[]; limitations: string[]
}
/** 摘要关联宿主保存的不可变文件版本，不能使用模型自报的 hash。 */
export interface RuntimeArtifactSummary extends RuntimeArtifactSummaryInput { hash: string; revision: number }
export interface RuntimeArtifact {
  id: string; botId: string; caseId: string; taskId: string; title: string; mime: string
  path: string; size: number; hash: string; revision: number; createdAt: number
  name?: string
}
export type RuntimeGroupGovernanceControl =
  | {
      action: 'approve_join' | 'configure_grant'
      roomId: string
      tokenLimit?: number | null
      directoryMode?: 'isolated' | 'chat_only' | 'custom'
      workspaceDirectory?: string | null
    }
  | {
      action: 'approve_quota'
      roomId: string
      addTokens?: number
      newTokenLimit?: number
    }
  | {
      action: 'reject'
      roomId: string
    }
  | {
      action: 'approve_peer' | 'reject_peer' | 'revoke_peer'
      roomId: string
      fromBotId: string
      permissions?: Array<'command' | 'stop' | 'assist'>
      ttlMs?: number | null
    }

export interface RuntimeView {
  assistantDetached?: boolean
  /** Owner-only initialization state and original guidance, independent of model readiness. */
  onboarding?: Pick<import('../bot-onboarding').DigitalPersonState, 'status' | 'error' | 'guidance' | 'identity'>
  sharings?:Array<Pick<import('./sharing').SharingProposal,'id'|'revision'|'state'|'sourceId'|'sourceVersion'|'targetId'|'targetEpoch'|'text'|'attachments'|'recipientIds'|'fragmentId'>>
  conversationId?: string
  collaborations?: Array<{id:string;revision:number;state:'pending'|'approved'|'rejected'|'revoked'|'expired';initiator:{botId:string;name:string};helper:{botId:string;name:string};beneficiary:{botId:string;name:string};taskId:string;goal:string;machineId:string;directory:string;operations:Array<'read'|'create'|'edit'|'delete'|'execute'>;expiresAt:number;error?:string}>
  groupGrants?: import('./group-governance').GroupRoomGrant[]
  groupNotices?: import('./group-governance').GroupOwnerNotice[]
  peerApprovals?: import('./group-governance').GroupPeerApproval[]
  roles?: import('./conversations').ConversationRole[]
  protocol: 1; settings: RuntimeSettings; capabilities: { ontologyProtocol?: 1; ontologyGroups?: 1; ontologyHistory?: 1; engines?: 1; engineProfiles?: 1; soul?: 1; groupConversations?: 1; groupRoles?: 1; collaborationApproval?: 1; activeInput: boolean; runtime: string; limitations: string[]; executionMode?: 'full-access'; directoryIsolation?: 'soft'; directoryApproval?: boolean; proactiveContact?: 1; proactiveContactHours?: 1; proactiveContactFrequency?: 1; automations?: 1; memoryManage?: 1; experienceToggle?: 1; tokenTelemetry?: 1 }
  proactive?: ContactView
  automations?: RuntimeAutomationItem[]
  cases: RuntimeCase[]; tasks: RuntimeTask[]; inputs: RuntimeTaskInput[]; artifacts: Array<Omit<RuntimeArtifact, 'path'>>
  operations: Array<{ id: string; taskId: string; tool: string; state: RuntimeOperation['state']; summary: string; error?: string; canReconcile: boolean }>
  recoveries: Array<{ taskId: string; runIds: string[]; canReconcile: boolean }>
  failedInputs: Array<{ id: string; text: string; error?: string; createdAt: number }>
  memory: { active: RuntimeMemory[]; suppressed?: RuntimeMemory[]; review: RuntimeMemory[]; failedJobs: Array<{ id: string; text: string; error?: string }>; log: RuntimeMemoryLog[] }
  experiences: RuntimeExperience[]
  updatedAt: number
  /** 助手月度 Token 消耗与完成任务汇总。 */
  usageSummary?: RuntimeUsageSummary
  /** 最近的远程命令审计(其他电脑连接)。 */
  remoteOps?: RuntimeRemoteOp[]
}
