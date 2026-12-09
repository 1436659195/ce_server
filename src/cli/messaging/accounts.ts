import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AccountContext, MessagingAccount, MessagingAction } from '../../shared/messaging'
export function createMessagingAccount(input: Omit<MessagingAccount, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): MessagingAccount {
  const id = input.id ?? input.legacyBotId ?? randomUUID()
  if (!id.trim() || !input.name.trim()) throw new Error('invalid_account')
  return { ...input, id, createdAt: input.createdAt ?? Date.now() }
}
export interface CredentialGrant { accountIds: string[]; actions: MessagingAction[]; roomIds?: string[]; expiresAt?: number; executorId?: string }
type Credential = CredentialGrant & { id: string; token: string; revoked: boolean }
/** Context identity is checked by object identity; accountId supplied by a model is never authorization. */
export class AccountAuthority {
  private credentials = new Map<string, Credential>()
  private contexts = new WeakMap<AccountContext, Credential>()
  constructor(private readonly now: () => number = Date.now) {}
  issue(grant: CredentialGrant): string { const token = randomBytes(32).toString('base64url'); this.register(token, grant); return token }
  register(token: string, grant: CredentialGrant): void {
    if (token.length < 32 || !grant.accountIds.length || !grant.actions.length || this.credentials.has(token) || grant.executorId !== undefined && (typeof grant.executorId !== 'string' || !grant.executorId.trim() || grant.executorId.length > 300)) throw new Error('invalid_credential')
    this.credentials.set(token, { ...structuredClone(grant), id: randomUUID(), token, revoked: false })
  }
  revoke(token: string): void { const credential = this.credentials.get(token); if (credential) credential.revoked = true }
  /** Remove one account from multi-account credentials without disabling their other accounts. */
  revokeAccount(accountId: string): void {
    for (const credential of this.credentials.values()) {
      credential.accountIds = credential.accountIds.filter(id => id !== accountId)
      if (!credential.accountIds.length) credential.revoked = true
    }
  }
  revokeExecutor(executorId: string): void { for (const credential of this.credentials.values()) if (credential.executorId === executorId) credential.revoked = true }
  hasCredential(token: string): boolean { const grant = this.credentials.get(token); return !!grant && !grant.revoked && (grant.expiresAt === undefined || grant.expiresAt > this.now()) }
  resolve(token: string, accountId: string, action: MessagingAction, roomId?: string): AccountContext {
    const credential = this.credentials.get(token)
    if (!credential || !timingSafeEqual(Buffer.from(credential.token), Buffer.from(token))) throw new Error('not_authorized')
    const ctx = Object.freeze({ accountId, credentialId: credential.id })
    this.contexts.set(ctx, credential); this.assert(ctx, action, roomId); return ctx
  }
  scope(ctx: AccountContext): CredentialGrant {
    const grant = this.contexts.get(ctx)
    if (!grant || grant.revoked || grant.expiresAt !== undefined && grant.expiresAt <= this.now()) throw new Error('not_authorized')
    const { accountIds, actions, roomIds, expiresAt, executorId } = grant
    return structuredClone({ accountIds, actions, roomIds, expiresAt, executorId })
  }
  assert(ctx: AccountContext, action: MessagingAction, roomId?: string): void {
    const grant = this.contexts.get(ctx)
    if (!grant || grant.revoked || grant.expiresAt !== undefined && grant.expiresAt <= this.now() || !grant.accountIds.includes(ctx.accountId) || !grant.actions.includes(action) || grant.roomIds && roomId !== undefined && !grant.roomIds.includes(roomId)) throw new Error('not_authorized')
    // A room-scoped credential may list its own rooms, but cannot use an unscoped manage action.
    if (action === 'manage' && grant.roomIds && roomId === undefined) throw new Error('not_authorized')
  }
}
