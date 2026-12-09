import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AccountContext, AckCoverage, MessagingAction, ReadQuery, SearchQuery, SendMessage } from '../../shared/messaging'
import type { CredentialGrant } from './accounts'
import { MessengerEngine } from './engine'

export const messagingActions: MessagingAction[] = ['inbox', 'read', 'search', 'send', 'files', 'ack', 'watch', 'rooms', 'manage']
export function actionForOperation(op: string): MessagingAction { return op === 'revoke' ? 'send' : ['inbox', 'read', 'search', 'send', 'ack', 'watch'].includes(op) ? op as MessagingAction : ['rooms', 'members'].includes(op) ? 'rooms' : 'manage' }
export async function executeMessagingOperation(engine: MessengerEngine, ctx: AccountContext, body: Record<string, unknown>): Promise<unknown> {
  const op = String(body.op), roomId = String(body.roomId ?? body.groupId ?? '')
  switch (op) {
    case 'accountClose': return engine.closeAccount(ctx)
    case 'inbox': return engine.inbox(ctx, body)
    case 'read': return engine.read(ctx, roomId, body as ReadQuery)
    case 'search': return engine.search(ctx, body as unknown as SearchQuery)
    case 'send': return engine.send(ctx, { ...body, roomId } as unknown as SendMessage)
    case 'revoke': await engine.revoke(ctx, { roomId, messageRef: String(body.messageRef ?? ''), opKey: String(body.opKey ?? '') }); return { revoked: true }
    case 'ack': return engine.ack(ctx, { ...body, roomId, coverageToken: body.coverageToken ?? body.coverage } as AckCoverage)
    case 'rooms': engine.authority.assert(ctx, 'rooms'); return engine.store.rooms(ctx.accountId).filter(room => !engine.authority.scope(ctx).roomIds || engine.authority.scope(ctx).roomIds!.includes(room.id))
    case 'members': engine.authority.assert(ctx, 'rooms', roomId); return engine.identity(ctx.accountId).groups[roomId]?.members ?? []
    case 'join': return engine.join(ctx, { code: String(body.code ?? ''), roomId: roomId || undefined, reclaim: body.reclaim === true })
    case 'leave': return engine.leave(ctx, roomId)
    default: throw new Error(`unsupported_operation: ${op}`)
  }
}
interface Options { tokenPath: string }
type SavedCredential = { token: string; grant: CredentialGrant }
export function revokeExecutorCredentials(engine: MessengerEngine, executorId: string): void {
  engine.authority.revokeExecutor(executorId)
  const saved = engine.store.setting<SavedCredential[]>('local-credentials') ?? []
  engine.store.saveSetting('local-credentials', saved.filter(item => item.grant.executorId !== executorId))
}
/** Local HTTP is authenticated even on loopback; delegated credentials are account/action/room scoped. */
export class MessagingLocalApi {
  private readonly adminToken: string
  constructor(private readonly engine: MessengerEngine, options: Options) {
    mkdirSync(dirname(options.tokenPath), { recursive: true, mode: 0o700 })
    if (!existsSync(options.tokenPath)) writeFileSync(options.tokenPath, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 })
    chmodSync(options.tokenPath, 0o600)
    this.adminToken = readFileSync(options.tokenPath, 'utf8').trim()
    if (this.adminToken.length < 32) throw new Error('invalid_admin_credential')
    for (const saved of engine.store.setting<SavedCredential[]>('local-credentials') ?? []) {
      if (saved.grant.executorId && engine.store.setting(`executor-detached:${saved.grant.executorId}`)) continue
      if (!engine.authority.hasCredential(saved.token)) engine.authority.register(saved.token, saved.grant)
    }
  }
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url), op = decodeURIComponent(url.pathname.replace(/^\/msg\/v1\//, ''))
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    const admin = token.length === this.adminToken.length && timingSafeEqual(Buffer.from(token), Buffer.from(this.adminToken))
    if (!admin && !this.engine.authority.hasCredential(token)) return this.json({ ok: false, error: 'not_authenticated' }, 401)
    if (request.method !== 'POST' && !(request.method === 'GET' && ['watch', 'accounts'].includes(op))) return this.json({ ok: false, error: 'method_not_allowed' }, 405)
    let ephemeral: string | undefined
    try {
      const parsed: unknown = request.method === 'GET' ? Object.fromEntries(url.searchParams) : await request.json()
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_request')
      const body = parsed as Record<string, unknown>
      if (op === 'accounts') {
        if (!admin) throw new Error('not_authorized')
        return this.json({ ok: true, data: this.engine.store.accounts().map(account => ({ ...account, assistantDetached: this.engine.store.setting(`executor-detached:${account.id}`) === true })) })
      }
      if (op === 'accountCreate') {
        if (!admin) throw new Error('not_authorized')
        return this.json({ ok: true, data: this.engine.createAccount({ id: typeof body.id === 'string' ? body.id : undefined, name: String(body.name ?? ''), ownerId: typeof body.ownerId === 'string' ? body.ownerId : undefined }) })
      }
      if (op === 'credential') {
        if (!admin) throw new Error('not_authorized')
        const grant = body as unknown as CredentialGrant
        if (grant.executorId && this.engine.store.setting(`executor-detached:${grant.executorId}`)) throw new Error('not_authorized')
        if (!Array.isArray(grant.accountIds) || !grant.accountIds.every(id => this.engine.store.account(id) && !this.engine.store.account(id)!.disabled) || !Array.isArray(grant.actions) || !grant.actions.every(action => messagingActions.includes(action))) throw new Error('invalid_credential')
        if (grant.accountIds.some(id => this.engine.store.setting(`account-closing:${id}`))) throw new Error('not_authorized')
        const delegated = this.engine.authority.issue(grant), saved = this.engine.store.setting<Array<{ token: string; grant: CredentialGrant }>>('local-credentials') ?? []
        this.engine.store.saveSetting('local-credentials', [...saved, { token: delegated, grant }])
        return this.json({ ok: true, data: { token: delegated } })
      }
      if (op === 'revokeCredential') {
        if (!admin) throw new Error('not_authorized')
        this.engine.authority.revoke(String(body.token))
        const saved = this.engine.store.setting<Array<{ token: string; grant: CredentialGrant }>>('local-credentials') ?? []
        this.engine.store.saveSetting('local-credentials', saved.filter(item => item.token !== body.token))
        return this.json({ ok: true })
      }
      const accountId = String(body.accountId ?? body.account ?? '')
      if (!accountId) throw new Error('account_required')
      if (admin) ephemeral = this.engine.authority.issue({ accountIds: [accountId], actions: messagingActions })
      const ctx = this.engine.authority.resolve(ephemeral ?? token, accountId, actionForOperation(op), typeof body.roomId === 'string' ? body.roomId : undefined)
      if (op === 'watch') {
        const iterator = this.engine.watch(ctx, String(body.after ?? request.headers.get('last-event-id') ?? '') || undefined)[Symbol.asyncIterator]()
        const authority = this.engine.authority, credential = ephemeral
        ephemeral = undefined
        let stopped = false
        const close = async () => { if (stopped) return; stopped = true; if (credential) authority.revoke(credential); await iterator.return?.() }
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) { if (request.signal.aborted) { await close(); controller.close(); return }; try { const item = await iterator.next(); if (item.done) { await close(); controller.close() } else controller.enqueue(new TextEncoder().encode(JSON.stringify(item.value) + '\n')) } catch (error) { await close(); controller.error(error) } },
          cancel: close,
        })
        request.signal.addEventListener('abort', () => { void close() }, { once: true })
        return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
      }
      return this.json({ ok: true, data: await executeMessagingOperation(this.engine, ctx, { ...body, op }) })
    } catch (error) {
      const message = (error as Error).message
      return this.json({ ok: false, error: message }, message.includes('not_authorized') ? 403 : 400)
    } finally { if (ephemeral) this.engine.authority.revoke(ephemeral) }
  }
  private json(value: unknown, status = 200): Response { return Response.json(value, { status, headers: { 'cache-control': 'no-store' } }) }
}
