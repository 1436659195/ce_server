import type { Database } from 'bun:sqlite'

export interface GroupPendingTodo {
  kind: 'join_invite' | 'quota_topup'
  roomName?: string
  roomOwnerId?: string
  requestedAt: number
  requestedTokens?: number
  reason?: string
}

export interface GroupRoomGrant {
  botId: string
  roomId: string
  ownerPhoneId: string
  /**
   * Local directory boundary for this group:
   * - `null`: chat-only, no local directory or shell operations allowed.
   * - `string`: scoped absolute directory explicitly granted by the digital person's owner.
   * - `undefined`: inherit bot.directory (backward-compatible default when no grant is configured).
   */
  workspaceDirectory?: string | null
  /** Hard cumulative token budget for this group; undefined means unlimited. */
  tokenLimit?: number
  tokensUsed: number
  state: 'pending_join' | 'active' | 'quota_exceeded' | 'rejected'
  pendingTodo?: GroupPendingTodo
  revision: number
  createdAt: number
  updatedAt: number
}

export interface GroupOwnerNotice {
  id: string
  botId: string
  roomId: string
  ownerPhoneId: string
  kind: 'graph_updated' | 'commander_updated'
  summary: string
  revision: number
  createdAt: number
  readAt?: number
}

export interface GroupPeerApproval {
  id: string
  botId: string
  roomId: string
  ownerPhoneId: string
  fromBotId: string
  fromBotName?: string
  roomName?: string
  permissions: Array<'command' | 'stop' | 'assist'>
  state: 'pending' | 'approved' | 'rejected' | 'revoked'
  reason?: string
  expiresAt?: number
  revision: number
  createdAt: number
  updatedAt: number
}

export interface GroupDirectoryDecision {
  allowed: boolean
  directory?: string
  reason?: string
}

const key = (botId: string, roomId: string) => `${botId}\0${roomId}`
const peerKey = (botId: string, roomId: string, fromBotId: string) => `${botId}\0${roomId}\0${fromBotId}`

/**
 * Owner-controlled hard guardrails ("handcuffs") per (digital person, group room):
 * 1. Join approval todo card before a digital person enters another human's group.
 * 2. Hard workspace directory boundary (defaulting to chat-only or an isolated group folder).
 * 3. Hard token quota with automatic pause + owner top-up approval todo on exhaustion.
 */
export class GroupGovernanceStore {
  constructor(private readonly db: Database, private readonly purged: (botId: string) => boolean) {
    db.exec('CREATE TABLE IF NOT EXISTS group_room_grants(id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, room_id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)))')
    db.exec('CREATE TABLE IF NOT EXISTS group_owner_notices(id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, room_id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)))')
    db.exec('CREATE TABLE IF NOT EXISTS group_peer_approvals(id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, room_id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)))')
  }

  recordNotice(input: Omit<GroupOwnerNotice, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): GroupOwnerNotice {
    if (this.purged(input.botId)) throw new Error('数字人已注销')
    const notice: GroupOwnerNotice = {
      id: input.id ?? `notice_${input.botId}_${input.roomId}_${input.kind}_${input.revision}`,
      botId: input.botId,
      roomId: input.roomId,
      ownerPhoneId: input.ownerPhoneId,
      kind: input.kind,
      summary: input.summary,
      revision: input.revision,
      createdAt: input.createdAt ?? Date.now(),
    }
    this.db.query('INSERT INTO group_owner_notices(id,bot_id,room_id,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(notice.id, notice.botId, notice.roomId, JSON.stringify(notice))
    return notice
  }

  notices(botId: string, roomId?: string): GroupOwnerNotice[] {
    const rows = roomId
      ? this.db.query('SELECT body FROM group_owner_notices WHERE bot_id=? AND room_id=? ORDER BY rowid').all(botId, roomId)
      : this.db.query('SELECT body FROM group_owner_notices WHERE bot_id=? ORDER BY rowid').all(botId)
    return (rows as { body: string }[]).map(row => JSON.parse(row.body) as GroupOwnerNotice)
  }

  get(botId: string, roomId: string): GroupRoomGrant | undefined {
    const row = this.db.query('SELECT body FROM group_room_grants WHERE id=?').get(key(botId, roomId)) as { body: string } | null
    return row ? JSON.parse(row.body) as GroupRoomGrant : undefined
  }

  list(botId: string): GroupRoomGrant[] {
    return (this.db.query('SELECT body FROM group_room_grants WHERE bot_id=? ORDER BY rowid').all(botId) as { body: string }[])
      .map(row => JSON.parse(row.body) as GroupRoomGrant)
  }

  pendingTodos(botId: string): GroupRoomGrant[] {
    return this.list(botId).filter(grant => Boolean(grant.pendingTodo))
  }

  private save(grant: GroupRoomGrant): GroupRoomGrant {
    if (this.purged(grant.botId)) throw new Error('数字人已注销')
    this.db.query('INSERT INTO group_room_grants(id,bot_id,room_id,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(key(grant.botId, grant.roomId), grant.botId, grant.roomId, JSON.stringify(grant))
    return grant
  }

  /** Queue an owner todo card when invited into a group; the bot does not join until approved. */
  requestJoin(input: { botId: string; roomId: string; ownerPhoneId: string; roomName?: string; roomOwnerId?: string; now?: number }): GroupRoomGrant {
    return this.db.transaction(() => {
      const existing = this.get(input.botId, input.roomId)
      if (existing && existing.state !== 'pending_join') return existing
      const now = input.now ?? Date.now()
      return this.save({
        botId: input.botId,
        roomId: input.roomId,
        ownerPhoneId: input.ownerPhoneId,
        workspaceDirectory: existing?.workspaceDirectory ?? null,
        tokenLimit: existing?.tokenLimit,
        tokensUsed: existing?.tokensUsed ?? 0,
        state: 'pending_join',
        pendingTodo: {
          kind: 'join_invite',
          roomName: input.roomName,
          roomOwnerId: input.roomOwnerId,
          requestedAt: now,
          reason: '收到入群邀请，请主人确认加入并设置本群 Token 额度与本地目录边界',
        },
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      })
    }).immediate()
  }

  /** Owner approves a pending join (or creates/updates a room grant) with explicit directory and token limits. */
  configureGrant(
    botId: string,
    actorPhoneId: string,
    roomId: string,
    patch: { workspaceDirectory?: string | null; tokenLimit?: number | null; now?: number },
  ): GroupRoomGrant {
    return this.db.transaction(() => {
      const existing = this.get(botId, roomId)
      if (existing && existing.ownerPhoneId !== actorPhoneId) throw new Error('只有数字人自己的主人可以设置本群红线')
      if (patch.tokenLimit !== undefined && patch.tokenLimit !== null && (!Number.isSafeInteger(patch.tokenLimit) || patch.tokenLimit < 1)) {
        throw new Error('本群 Token 额度必须为正整数')
      }
      if (typeof patch.workspaceDirectory === 'string' && !patch.workspaceDirectory.trim()) {
        throw new Error('群专属目录路径不能为空')
      }
      const now = patch.now ?? Date.now()
      const tokensUsed = existing?.tokensUsed ?? 0
      const tokenLimit = patch.tokenLimit === null ? undefined : patch.tokenLimit ?? existing?.tokenLimit
      const workspaceDirectory = patch.workspaceDirectory !== undefined ? patch.workspaceDirectory : existing?.workspaceDirectory
      const exceeded = tokenLimit !== undefined && tokensUsed >= tokenLimit
      const next: GroupRoomGrant = {
        botId,
        roomId,
        ownerPhoneId: actorPhoneId,
        ...(workspaceDirectory !== undefined ? { workspaceDirectory } : {}),
        ...(tokenLimit !== undefined ? { tokenLimit } : {}),
        tokensUsed,
        state: exceeded ? 'quota_exceeded' : 'active',
        ...(exceeded ? {
          pendingTodo: {
            kind: 'quota_topup' as const,
            requestedAt: now,
            reason: `本群 Token 已用 ${tokensUsed} / 上限 ${tokenLimit}，请主人审批扩容`,
          },
        } : {}),
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      return this.save(next)
    }).immediate()
  }

  /** Owner approves an additional token budget (either total newLimit or delta increase). */
  approveQuota(botId: string, actorPhoneId: string, roomId: string, options: { newTokenLimit?: number; addTokens?: number; now?: number }): GroupRoomGrant {
    return this.db.transaction(() => {
      const existing = this.get(botId, roomId)
      if (!existing || existing.ownerPhoneId !== actorPhoneId) throw new Error('只有数字人自己的主人可以审批本群额度')
      const targetLimit = options.newTokenLimit ?? ((existing.tokenLimit ?? existing.tokensUsed) + (options.addTokens ?? 0))
      if (!Number.isSafeInteger(targetLimit) || targetLimit <= existing.tokensUsed) {
        throw new Error('新 Token 额度必须大于当前已消耗额度')
      }
      const now = options.now ?? Date.now()
      return this.save({
        ...existing,
        tokenLimit: targetLimit,
        state: 'active',
        pendingTodo: undefined,
        revision: existing.revision + 1,
        updatedAt: now,
      })
    }).immediate()
  }

  /** Owner rejects a pending join invitation or quota top-up todo. */
  rejectTodo(botId: string, actorPhoneId: string, roomId: string, now = Date.now()): GroupRoomGrant {
    return this.db.transaction(() => {
      const existing = this.get(botId, roomId)
      if (!existing || existing.ownerPhoneId !== actorPhoneId) throw new Error('只有数字人自己的主人可以处理本群审批')
      return this.save({
        ...existing,
        state: existing.state === 'pending_join' ? 'rejected' : existing.state,
        pendingTodo: undefined,
        revision: existing.revision + 1,
        updatedAt: now,
      })
    }).immediate()
  }

  /** Record tokens spent by Router or Worker in a group; automatically pauses and emits an owner todo when exhausted. */
  recordTokens(botId: string, roomId: string, tokens: number, now = Date.now()): GroupRoomGrant | undefined {
    if (!Number.isFinite(tokens) || tokens <= 0) return this.get(botId, roomId)
    return this.db.transaction(() => {
      const existing = this.get(botId, roomId)
      if (!existing) return undefined
      const tokensUsed = existing.tokensUsed + Math.round(tokens)
      const exceeded = existing.tokenLimit !== undefined && tokensUsed >= existing.tokenLimit
      return this.save({
        ...existing,
        tokensUsed,
        state: existing.state === 'pending_join' ? 'pending_join' : exceeded ? 'quota_exceeded' : 'active',
        ...(exceeded ? {
          pendingTodo: {
            kind: 'quota_topup' as const,
            requestedAt: existing.pendingTodo?.kind === 'quota_topup' ? existing.pendingTodo.requestedAt : now,
            reason: `本群 Token 额度已用尽（${tokensUsed}/${existing.tokenLimit}），已暂停执行并等待主人审批扩容`,
          },
        } : {}),
        revision: existing.revision + 1,
        updatedAt: now,
      })
    }).immediate()
  }

  assertCanRun(botId: string, roomId: string): void {
    const grant = this.get(botId, roomId)
    if (!grant) return
    if (grant.state === 'pending_join') throw new Error('数字人尚未获得主人批准加入该群，已发出入群待办等待确认')
    if (grant.state === 'rejected') throw new Error('主人已拒绝数字人加入该群，停止在本群执行')
    if (grant.state === 'quota_exceeded') throw new Error(`本群 Token 额度已用尽（${grant.tokensUsed}/${grant.tokenLimit}），已通知主人审批扩容`)
  }

  resolveDirectory(botId: string, roomId: string, fallbackDirectory: string): GroupDirectoryDecision {
    const grant = this.get(botId, roomId)
    if (!grant || grant.workspaceDirectory === undefined) return { allowed: true, directory: fallbackDirectory }
    if (grant.workspaceDirectory === null) {
      return { allowed: false, reason: '主人在本群入群红线中未开放本地电脑目录权限，仅支持纯聊天与群附件分析' }
    }
    return { allowed: true, directory: grant.workspaceDirectory }
  }

  getPeerApproval(botId: string, roomId: string, fromBotId: string): GroupPeerApproval | undefined {
    const row = this.db.query('SELECT body FROM group_peer_approvals WHERE id=?').get(peerKey(botId, roomId, fromBotId)) as { body: string } | null
    return row ? JSON.parse(row.body) as GroupPeerApproval : undefined
  }

  peerApprovals(botId: string, roomId?: string): GroupPeerApproval[] {
    const rows = roomId
      ? this.db.query('SELECT body FROM group_peer_approvals WHERE bot_id=? AND room_id=? ORDER BY rowid').all(botId, roomId)
      : this.db.query('SELECT body FROM group_peer_approvals WHERE bot_id=? ORDER BY rowid').all(botId)
    return (rows as { body: string }[]).map(row => JSON.parse(row.body) as GroupPeerApproval)
  }

  private savePeerApproval(record: GroupPeerApproval): GroupPeerApproval {
    if (this.purged(record.botId)) throw new Error('数字人已注销')
    this.db.query('INSERT INTO group_peer_approvals(id,bot_id,room_id,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(record.id, record.botId, record.roomId, JSON.stringify(record))
    return record
  }

  /**
   * Automatically create (or refresh after expiry) a one-time approval card when peer bot `fromBotId`
   * attempts its first collaboration command on `botId` in `roomId`.
   */
  requestPeerApproval(input: {
    botId: string
    roomId: string
    ownerPhoneId: string
    fromBotId: string
    fromBotName?: string
    roomName?: string
    permissions?: Array<'command' | 'stop' | 'assist'>
    reason?: string
    now?: number
  }): GroupPeerApproval {
    return this.db.transaction(() => {
      const now = input.now ?? Date.now()
      const existing = this.getPeerApproval(input.botId, input.roomId, input.fromBotId)
      const requestedPerms = input.permissions?.length ? [...new Set(input.permissions)] : (['command'] as Array<'command' | 'stop' | 'assist'>)
      // If an active non-expired approval already covers all requested permissions, keep it as-is.
      if (
        existing &&
        existing.state === 'approved' &&
        (!existing.expiresAt || existing.expiresAt > now) &&
        requestedPerms.every(p => existing.permissions.includes(p))
      ) {
        return existing
      }
      const mergedPerms = existing && existing.state === 'approved' && (!existing.expiresAt || existing.expiresAt > now)
        ? [...new Set([...existing.permissions, ...requestedPerms])]
        : requestedPerms
      const next: GroupPeerApproval = {
        id: peerKey(input.botId, input.roomId, input.fromBotId),
        botId: input.botId,
        roomId: input.roomId,
        ownerPhoneId: input.ownerPhoneId,
        fromBotId: input.fromBotId,
        ...(input.fromBotName ?? existing?.fromBotName ? { fromBotName: input.fromBotName ?? existing?.fromBotName } : {}),
        ...(input.roomName ?? existing?.roomName ? { roomName: input.roomName ?? existing?.roomName } : {}),
        permissions: mergedPerms,
        state: 'pending',
        ...(input.reason ? { reason: input.reason.slice(0, 400) } : existing?.reason ? { reason: existing.reason } : {}),
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      return this.savePeerApproval(next)
    }).immediate()
  }

  /** Admin/owner approves (once, optionally with TTL), rejects, or revokes a peer cooperation edge. */
  decidePeerApproval(
    botId: string,
    actorPhoneId: string,
    roomId: string,
    fromBotId: string,
    decision: {
      action: 'approve' | 'reject' | 'revoke'
      permissions?: Array<'command' | 'stop' | 'assist'>
      ttlMs?: number | null
      now?: number
    },
  ): GroupPeerApproval {
    return this.db.transaction(() => {
      const now = decision.now ?? Date.now()
      const existing = this.getPeerApproval(botId, roomId, fromBotId)
      if (existing && existing.ownerPhoneId !== actorPhoneId) throw new Error('只有数字人自己的主人可以审批配合授权')
      if (!existing && decision.action !== 'approve') throw new Error('未找到对应的数字人配合申请')
      const basePermissions = decision.permissions?.length
        ? [...new Set(decision.permissions)]
        : existing?.permissions.length
          ? existing.permissions
          : (['command'] as Array<'command' | 'stop' | 'assist'>)
      let expiresAt: number | undefined
      if (decision.action === 'approve') {
        if (decision.ttlMs === null) {
          expiresAt = undefined
        } else if (decision.ttlMs !== undefined) {
          if (!Number.isSafeInteger(decision.ttlMs) || decision.ttlMs < 60_000) throw new Error('授权有效期至少为 1 分钟')
          expiresAt = now + decision.ttlMs
        } else {
          expiresAt = existing?.expiresAt && existing.expiresAt > now ? existing.expiresAt : undefined
        }
      }
      const next: GroupPeerApproval = {
        id: peerKey(botId, roomId, fromBotId),
        botId,
        roomId,
        ownerPhoneId: actorPhoneId,
        fromBotId,
        ...(existing?.fromBotName ? { fromBotName: existing.fromBotName } : {}),
        ...(existing?.roomName ? { roomName: existing.roomName } : {}),
        permissions: basePermissions,
        state: decision.action === 'approve' ? 'approved' : decision.action === 'reject' ? 'rejected' : 'revoked',
        ...(existing?.reason ? { reason: existing.reason } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      return this.savePeerApproval(next)
    }).immediate()
  }

  /** Returns active approved peer cooperation edges for auto-building the live collaboration graph. */
  activePeerGraphEdges(botId: string, roomId: string, now = Date.now()): Array<{ fromBotId: string; toBotId: string; permissions: Array<'command' | 'stop' | 'assist'>; note?: string; expiresAt?: number }> {
    return this.peerApprovals(botId, roomId)
      .filter(p => p.state === 'approved' && (!p.expiresAt || p.expiresAt > now))
      .map(p => ({
        fromBotId: p.fromBotId,
        toBotId: p.botId,
        permissions: p.permissions,
        ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
        ...(p.reason ? { note: p.reason } : {}),
      }))
  }

  purge(botId: string): void {
    this.db.query('DELETE FROM group_room_grants WHERE bot_id=?').run(botId)
    this.db.query('DELETE FROM group_owner_notices WHERE bot_id=?').run(botId)
    this.db.query('DELETE FROM group_peer_approvals WHERE bot_id=?').run(botId)
  }
}
