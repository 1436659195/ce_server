import { createHash } from 'node:crypto'
import type { RpcRequest, RpcResponse } from './bridge'
import type { ChatHub } from './chat'
import type { HostMetricsSampler } from './host-metrics'
import type { BotPermissions } from './bot-permissions'
import type { RuntimeControl } from './bot-runtime/service'
import type {
  RuntimeAttachment,
  RuntimeAutomationControl,
  RuntimeMemoryControl,
  RuntimeSettings,
  RuntimeUploadRequest,
} from './bot-runtime/types'
import type { RemoteApproval } from './bot-runtime/remote-approval'
import { engineCatalog } from './bot-runtime/engine-catalog'

export interface RpcDispatchContext {
  srcPhone: string
}

export type RpcHandler = (req: RpcRequest, ctx: RpcDispatchContext) => Promise<RpcResponse> | RpcResponse

export interface DomainRpcDeps {
  chatHub: ChatHub
  hostMetrics?: HostMetricsSampler
  claudeExecutable?: string
}

export async function sampleHostMetrics(metrics: HostMetricsSampler): Promise<RpcResponse> {
  try {
    return { ok: true, data: await metrics.sample() }
  } catch (error) {
    return { ok: false, error: `宿主机硬件指标采集失败: ${(error as Error).message}` }
  }
}

/**
 * Modular owner-only RPC router for `host.*` and `chat.*` domain operations.
 * Returns `null` when `req.op` is not handled here so callers can fall through cleanly
 * to legacy handlers / Jupyter bridge (preserving the exact `'未知操作: <op>'` contract).
 */
export function createDomainRpcRouter(deps: DomainRpcDeps): (req: RpcRequest, ctx: RpcDispatchContext) => Promise<RpcResponse | null> {
  const { chatHub, hostMetrics } = deps
  const engines = engineCatalog({ claude: deps.claudeExecutable })

  const table: Record<string, RpcHandler> = {
    'chat.invite': (req) => {
      const q = req as { sid?: string; code?: string; name?: string; groupName?: string }
      const ok = chatHub.deliverInvite(q.sid ?? '', q.code ?? '', q.name ?? '', q.groupName ?? '')
      return ok ? { ok: true } : { ok: false, error: '会话不在 ce 管辖(纯终端请手动粘贴命令)' }
    },

    'chat.roster': async () => ({ ok: true, data: await chatHub.roster() }),

    'chat.botEngines': async (_, { srcPhone }) => srcPhone ? { ok: true, data: await engines() } : { ok: false, error: '请先连接设备' },

    'chat.hireSetup': async (req, { srcPhone }) => {
      const q = req as Partial<Parameters<ChatHub['hireSetup']>[0]>
      return chatHub.hireSetup({ ...q, code: q.code ?? '', name: q.name ?? '' }, srcPhone)
    },

    'chat.hireStatus': () => chatHub.hireStatus(),

    'chat.hireClose': (req) => {
      const q = req as { groupId?: string }
      return chatHub.hireClose({ groupId: q.groupId ?? '' })
    },

    'chat.addAgent': async (req, { srcPhone }) => {
      const q = req as Partial<Parameters<ChatHub['addAgent']>[0]>
      return chatHub.addAgent({ ...q, code: q.code ?? '', name: q.name ?? '' }, srcPhone)
    },

    'chat.botMigrate': (req, { srcPhone }) => chatHub.botMigrate(req as unknown as Parameters<ChatHub['botMigrate']>[0], srcPhone),
    'chat.botRuntime': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; conversationId?: string; ifNoneMatch?: string }
      const result = await chatHub.botRuntime(q.botId ?? q.name ?? '', srcPhone, q.conversationId)
      if (typeof q.ifNoneMatch !== 'string' || !result.ok || !result.data) return result
      const { updatedAt, ...view } = result.data
      const etag = createHash('sha256').update(JSON.stringify(view)).digest('hex')
      return { ok: true, data: q.ifNoneMatch === etag ? { etag, updatedAt } : { etag, ...result.data } }
    },

    'chat.botOnboardingRetry': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; code?: string }
      return chatHub.botOnboardingRetry(q.botId ?? q.name ?? '', srcPhone, q.code)
    },

    'chat.botWork': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; conversationId?: string }
      return chatHub.botRuntime(q.botId ?? q.name ?? '', srcPhone, q.conversationId)
    },

    'chat.botRuntimeUpdate': async (req, { srcPhone }) => {
      const q = req as {
        name?: string
        botId?: string
        expectedRevision?: number
        patch?: Partial<Pick<RuntimeSettings, 'mode' | 'profile' | 'model'>> & Record<string, unknown>
      }
      return chatHub.botRuntimeUpdate(q.botId ?? q.name ?? '', srcPhone, q.expectedRevision ?? -1, q.patch ?? {})
    },

    'chat.botWorkControl': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; conversationId?: string; control?: RuntimeControl }
      return q.control
        ? chatHub.botWorkControl(q.botId ?? q.name ?? '', srcPhone, q.control, q.conversationId)
        : { ok: false, error: '缺少任务控制参数' }
    },

    'chat.botSessions': async (req, { srcPhone }) => {
      const q = req as { botId?: string; action?: string; id?: string }
      return chatHub.botSessions(q.botId ?? '', srcPhone, q.action, q.id)
    },
    'chat.botOntology': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; action?: string; args?: unknown }
      return chatHub.botOntology(q.botId ?? q.name ?? '', srcPhone, q.action ?? '', q.args ?? {})
    },

    'chat.botMemoryControl': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; control?: RuntimeMemoryControl }
      return q.control
        ? chatHub.botMemoryControl(q.botId ?? q.name ?? '', srcPhone, q.control)
        : { ok: false, error: '缺少记忆管理参数' }
    },

    'chat.botAutomationControl': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; control?: RuntimeAutomationControl }
      return q.control
        ? chatHub.botAutomationControl(q.botId ?? q.name ?? '', srcPhone, q.control)
        : { ok: false, error: '缺少自动化管理参数' }
    },

    'chat.botUpload': (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; request?: RuntimeUploadRequest }
      return q.request
        ? chatHub.botUpload(q.botId ?? q.name ?? '', srcPhone, q.request)
        : { ok: false, error: '缺少附件上传参数' }
    },

    'chat.botAttachment': (req, { srcPhone }) => {
      const q = req as {
        name?: string
        botId?: string
        conversationId?: string
        sharingFragmentId?: string
        attachment?: Pick<RuntimeAttachment, 'id' | 'kind'>
        offset?: number
        length?: number
      }
      return q.attachment
        ? chatHub.botAttachment(
            q.botId ?? q.name ?? '',
            srcPhone,
            q.attachment,
            q.offset ?? 0,
            q.length ?? 262144,
            q.conversationId,
            q.sharingFragmentId,
          )
        : { ok: false, error: '缺少附件引用' }
    },

    'chat.botArtifact': (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; conversationId?: string; artifactId?: string }
      return chatHub.botArtifact(q.botId ?? q.name ?? '', srcPhone, q.artifactId ?? '', q.conversationId)
    },

    'chat.botPolicy': async (req, { srcPhone }) => {
      const q = req as { name?: string; permissions?: BotPermissions }
      return chatHub.botPolicy(q.name ?? '', srcPhone, q.permissions)
    },

    'chat.botDirectory': async (req, { srcPhone }) => {
      const q = req as { name?: string; expectedRevision?: number; directory?: unknown }
      return chatHub.botDirectory(q.name ?? '', srcPhone, q.expectedRevision ?? -1, q.directory)
    },

    'chat.botDelete': async (req, { srcPhone }) => {
      const { name, botId } = req as { name?: string; botId?: string }
      if (!name || !botId) return { ok: false, error: '缺少数字人身份' }
      return chatHub.botRetire(name, srcPhone, true, botId)
    },

    'chat.botRetire': async (req, { srcPhone }) => {
      const q = req as { name?: string; purge?: boolean }
      return chatHub.botRetire(q.name ?? '', srcPhone, q.purge === true)
    },

    'chat.botApprove': async (req, { srcPhone }) => {
      const q = req as { name?: string; approvalId?: string; allow?: boolean }
      return chatHub.botApprove(q.name ?? '', srcPhone, q.approvalId ?? '', q.allow === true)
    },

    'chat.botComputers': (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string }
      return chatHub.botComputers(q.botId ?? q.name ?? '', srcPhone)
    },

    'chat.botComputerAdd': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; computer?: unknown }
      return chatHub.botComputerAdd(q.botId ?? q.name ?? '', srcPhone, q.computer)
    },

    'chat.botComputerRemove': async (req, { srcPhone }) => {
      const q = req as { name?: string; botId?: string; computerId?: unknown }
      return chatHub.botComputerRemove(q.botId ?? q.name ?? '', srcPhone, q.computerId)
    },

    'chat.machineIdentity': (_req, { srcPhone }) => chatHub.machineIdentity(srcPhone),

    'chat.botCollaborationContext': (req, { srcPhone }) => {
      const q = req as { botId?: string; name?: string; proposalId?: string; expectedRevision?: number }
      return chatHub.botCollaborationContext(q.botId ?? q.name ?? '', srcPhone, q.proposalId ?? '', q.expectedRevision)
    },

    'chat.botCollaborationRegister': async (req, { srcPhone }) => {
      const q = req as unknown as { botId?: string; name?: string; ticket?: unknown; approval?: RemoteApproval }
      return q.approval
        ? chatHub.botCollaborationRegister(q.botId ?? q.name ?? '', srcPhone, q.ticket, q.approval)
        : { ok: false, error: '缺少根宿主真实批准挑战' }
    },

    'chat.botCollaborationControl': async (req, { srcPhone }) => {
      const q = req as unknown as {
        name?: string
        botId?: string
        requestId?: string
        expectedRevision?: number
        action?: 'approve' | 'reject' | 'revoke'
        control?: { requestId: string; expectedRevision: number; action: 'approve' | 'reject' | 'revoke' }
        ticket?: unknown
        conversationId?: string
      }
      return chatHub.botCollaborationControl(
        q.botId ?? q.name ?? '',
        srcPhone,
        q.control ?? { requestId: q.requestId ?? '', expectedRevision: q.expectedRevision ?? -1, action: q.action! },
        q.ticket,
        q.conversationId,
      )
    },

    'chat.botSharingControl': async (req, { srcPhone }) => {
      const q = req as unknown as {
        name?: string
        botId?: string
        conversationId?: string
        id?: string
        expectedRevision?: number
        action?: 'approve' | 'reject' | 'revoke'
        control?: { id: string; expectedRevision: number; action: 'approve' | 'reject' | 'revoke' }
      }
      return chatHub.botSharingControl(
        q.botId ?? q.name ?? '',
        srcPhone,
        q.control ?? { id: q.id ?? '', expectedRevision: q.expectedRevision ?? -1, action: q.action! },
        q.conversationId,
      )
    },

    'chat.botGroupGovernanceControl': async (req, { srcPhone }) => {
      const q = req as unknown as {
        name?: string
        botId?: string
        conversationId?: string
        control?: import('./bot-runtime/types').RuntimeGroupGovernanceControl
      }
      return q.control
        ? chatHub.botGroupGovernanceControl(q.botId ?? q.name ?? '', srcPhone, q.control, q.conversationId)
        : { ok: false, error: '缺少群聊治理审批参数' }
    },
  }

  return async (req, ctx) => {
    if (req.op === 'host.metrics' && hostMetrics) return sampleHostMetrics(hostMetrics)
    if (req.op.startsWith('vault.')) return chatHub.vaultApi.execute(ctx.srcPhone, { ...req, op: req.op.slice(6) })
    if (req.op.startsWith('msg.')) return chatHub.messageOperation({ ...req, op: req.op.slice(4) }, ctx.srcPhone)
    const handler = Object.prototype.hasOwnProperty.call(table, req.op) ? table[req.op] : undefined
    if (!handler) return null
    return handler(req, ctx)
  }
}
