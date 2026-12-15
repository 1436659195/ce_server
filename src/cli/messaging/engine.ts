import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { GroupEnvelope, GroupJoinReq, GroupMember, GroupMeta, GroupMetaEvent, GroupOp, GroupPlaintext, GroupResult, GroupSnapshot, GroupStoredMsg } from '../../shared/group'
import { GROUP_LIMITS, parseMessageQuote, type GroupMessageQuote } from '../../shared/group'
import type { AccountContext, AckCoverage, InboxQuery, MessagingAccount, MessagingMessage, MessengerEvent, ReadQuery, SearchQuery, SendMessage, SendReceipt, TransportOutbox } from '../../shared/messaging'
import { isMessagingApplication } from '../../shared/messaging'
import { extractGroupTextMentions } from '../bot-runtime/group-rhythm'
import { AccountAuthority, createMessagingAccount, type CredentialGrant } from './accounts'
import { EpochKeySlotProvider, type GroupCryptoProvider } from './crypto-provider'
import type { MessengerPort } from './port'
import { MessengerStore } from './store'
import nacl from 'tweetnacl'
import { verifyDeviceAuthorization,verifyMessagingEvent,verifyMessagingRequest,signMessagingEvent,signMessagingRequest,messagingEventDigest,type DeviceAuthorization,type DeviceTrust,type SignedMessagingEvent,type SignedMessagingRevocation,type MessagingEventProof } from '../../shared/messaging-event'
import { mergeMessagingSyncResults,type MessagingRelayPool } from './relay-pool'
import {createKeyPackage,acceptOfflineInvite,type OfflineInvite,type KeyPackageLite} from '../../shared/key-packages'

export interface MessagingRoomBinding { memberId: string; groupName: string; meta?: GroupMeta; members?: GroupMember[]; syncSeq?: number; baseSeq?: number; messengerApiVersion?: number; active?: boolean;signedOnly?:boolean }
export interface MessagingIdentity { account: MessagingAccount; groups: Record<string, MessagingRoomBinding> }
export interface MessengerEngineOptions {
  cid: string; privateKey: Uint8Array; publicKey: Uint8Array; directory: string
  sendEnvelope(envelope: GroupEnvelope): void
  store?: MessengerStore; authority?: AccountAuthority; crypto?: GroupCryptoProvider; requestTimeoutMs?: number
  prepareFiles?(accountId: string, roomId: string, paths: string[], draftId:string): Promise<NonNullable<SendMessage['attachments']>>
  prepareAttachments?(accountId: string, roomId: string, message: MessagingMessage): Promise<MessagingMessage>
  onControlMessage?(roomId:string,payload:unknown,event:SignedMessagingEvent):void|Promise<void>
  onMessageAccepted?(accountId:string,roomId:string,attachments:NonNullable<SendMessage['attachments']>,messageRef:string):void|Promise<void>
  signedHistory?(roomId:string):SignedMessagingEvent[]|Promise<SignedMessagingEvent[]>
  relayPool?:MessagingRelayPool
}
interface SignedRoomState {roomId:string;ownerId:string;version:number;membershipEpoch:number;keyEpoch:number;members:string[];keyRotationRequired?:boolean;memberOwners?:Record<string,string>;memberProfiles?:Record<string,{accountId?:string;name?:string;deviceId?:string;signingDeviceId?:string;human?:boolean;roleCt?:string;roleRevision?:number;roleKeyEpoch?:number}>}
interface DeviceSecrets {deviceId:string;serial:number;signingSecretKey:string;signingPublicKey:string;encryptionPrivateKey:string;encryptionPublicKey:string}
interface SignedLeaveIntent { opId: string; expectedVersion: number; memberId: string }
interface JoinIntent { id: string; roomId?: string; payload: GroupJoinReq }
interface ResolvedMembership { roomId: string; member: GroupMember; meta: GroupMeta; signedOnly?: boolean }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const messageReference = (roomId: string, message: Pick<GroupStoredMsg, 'opKey' | 'seq' | 'from'>) => message.opKey ? `msg_${hash([roomId, message.from.memberId, message.opKey])}` : `${roomId}:${message.seq}`
const reference = messageReference
/** IM owns transport, keys, history and receipts. Runtime is an optional subscriber. */
export class MessengerEngine implements MessengerPort {
  readonly store: MessengerStore
  readonly authority: AccountAuthority
  readonly crypto: GroupCryptoProvider
  private readonly pending = new Map<string, { resolve(result: GroupResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private readonly listeners = new Set<(event: MessengerEvent) => void>()
  private readonly sending = new Map<string, Promise<SendReceipt>>()
  private readonly syncing = new Map<string, Promise<void>>()
  private readonly announcedCapabilities = new Set<string>()
  private readonly readFlushing = new Map<string, Promise<void>>()
  private readonly controlIntents=new WeakMap<SendMessage,{payload:unknown;routes?:string[]}>()
  private readonly permitGuards = new Map<string, () => void>()
  private closed = false
  private readonly membershipChanges = new Map<string, Set<Promise<unknown>>>()
  private readonly closingAccounts = new Map<string, Promise<{ accountId: string; closed: true }>>()
  constructor(readonly options: MessengerEngineOptions) {
    mkdirSync(options.directory, { recursive: true, mode: 0o700 })
    this.store = options.store ?? new MessengerStore({ path: join(options.directory, 'messaging.sqlite') })
    this.authority = options.authority ?? new AccountAuthority()
    this.crypto = options.crypto ?? new EpochKeySlotProvider()
  }
  createAccount(input: Omit<MessagingAccount, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): MessagingAccount {
    const account = createMessagingAccount(input), previous = this.store.account(account.id)
    if (this.store.setting(`account-closed:${account.id}`)) throw new Error('account_closed')
    if (previous?.ownerId && account.ownerId && previous.ownerId !== account.ownerId) throw new Error('account_conflict')
    if (previous && (previous.legacyBotId ?? previous.id) !== (account.legacyBotId ?? account.id) && this.store.setting<JoinIntent[]>(`join-intents:${account.id}`)?.length) throw new Error('account_identity_pending')
    return this.store.upsertAccount(previous ? { ...previous, ...account, ownerId: account.ownerId ?? previous.ownerId, createdAt: previous.createdAt } : account)
  }
  identity(accountId: string): MessagingIdentity {
    const account = this.store.account(accountId)
    if (!account || account.disabled) throw new Error('account_unavailable')
    return { account, groups: this.store.setting<Record<string, MessagingRoomBinding>>(`bindings:${accountId}`) ?? {} }
  }
  deviceKeys(accountId:string,roomId?:string){
    const identity=this.identity(accountId),key=`device-keys:${accountId}`
    let saved=this.store.setting<DeviceSecrets>(key)
    if(!saved){const signing=nacl.sign.keyPair(),encryption=nacl.box.keyPair();saved={deviceId:`device_${randomBytes(16).toString('hex')}`,serial:Number.parseInt(randomBytes(6).toString('hex'),16)+1,signingSecretKey:Buffer.from(signing.secretKey).toString('base64'),signingPublicKey:Buffer.from(signing.publicKey).toString('base64'),encryptionPrivateKey:Buffer.from(encryption.secretKey).toString('base64'),encryptionPublicKey:Buffer.from(encryption.publicKey).toString('base64')};this.store.saveSetting(key,saved)}
    return{accountId,ownerId:identity.account.ownerId,hostDeviceId:this.options.cid,deviceId:saved.deviceId,serial:saved.serial,signingPublicKey:saved.signingPublicKey,encryptionPublicKey:saved.encryptionPublicKey,memberships:Object.entries(identity.groups).filter(([,b])=>b.active!==false).map(([id,b])=>({roomId:id,memberId:b.memberId})),keyPackages:Object.keys(identity.groups).flatMap(id=>{const keyPackage=this.store.setting<KeyPackageLite>(`key-package:${accountId}:${id}`);return keyPackage?[{roomId:id,keyPackage}]:[]}),...(roomId?{roomId,memberId:this.binding(accountId,roomId).memberId}:{})}
  }
  deviceAuthorize(input:{accountId:string;roomId:string;certificate:DeviceAuthorization;ownerSigningPublicKey:string},authenticatedOwnerId:string):{authorized:true;keyPackage:KeyPackageLite} {
    const keys=this.deviceKeys(input.accountId,input.roomId),certificate=input.certificate
    if(keys.ownerId!==authenticatedOwnerId||certificate.ownerId!==authenticatedOwnerId||certificate.accountId!==keys.memberId||certificate.deviceId!==keys.deviceId||certificate.serial!==keys.serial||certificate.signingPublicKey!==keys.signingPublicKey||certificate.encryptionPublicKey!==keys.encryptionPublicKey||!verifyDeviceAuthorization(certificate,{ownerSigningPublicKey:input.ownerSigningPublicKey,now:Date.now()}))throw new Error('invalid_device_authorization')
    const pinned=this.store.setting<string>(`owner-pin:${authenticatedOwnerId}`)
    if(pinned&&pinned!==input.ownerSigningPublicKey)throw new Error('owner_pin_conflict')
    const previous=this.store.setting<KeyPackageLite>(`key-package:${input.accountId}:${input.roomId}`),secrets=this.store.setting<DeviceSecrets>(`device-keys:${input.accountId}`)!
    const keyPackage=previous?.certificate.signature===certificate.signature?previous:createKeyPackage({version:1,packageVersion:(previous?.packageVersion??0)+1,issuedAt:Date.now(),expiresAt:certificate.expiresAt,certificate},Buffer.from(secrets.signingSecretKey,'base64'))
    this.store.transaction(()=>{this.store.saveSetting(`owner-pin:${authenticatedOwnerId}`,input.ownerSigningPublicKey);this.store.saveSetting(`device-authorization:${input.accountId}:${input.roomId}`,certificate);this.store.saveSetting(`key-package:${input.accountId}:${input.roomId}`,keyPackage)})
    void this.options.relayPool?.refreshAuthorization()
    return{authorized:true,keyPackage}
  }
  custodyDeviceKeys(ownerId:string){
    if(!ownerId||ownerId.length>256)throw new Error('invalid_owner')
    const key=`custody-device-keys:${ownerId}`;let saved=this.store.setting<DeviceSecrets>(key)
    if(!saved){const signing=nacl.sign.keyPair(),box=nacl.box.keyPair();saved={deviceId:this.options.cid,serial:Number.parseInt(randomBytes(6).toString('hex'),16)+1,signingSecretKey:Buffer.from(signing.secretKey).toString('base64'),signingPublicKey:Buffer.from(signing.publicKey).toString('base64'),encryptionPrivateKey:Buffer.from(box.secretKey).toString('base64'),encryptionPublicKey:Buffer.from(box.publicKey).toString('base64')};this.store.saveSetting(key,saved)}
    return{ownerId,accountId:`custody:${this.options.cid}`,deviceId:this.options.cid,serial:saved.serial,signingPublicKey:saved.signingPublicKey,encryptionPublicKey:saved.encryptionPublicKey}
  }
  custodyDeviceAuthorize(input:{certificate:DeviceAuthorization;ownerSigningPublicKey:string},authenticatedOwnerId:string):{authorized:true}{const keys=this.custodyDeviceKeys(authenticatedOwnerId),cert=input.certificate,pinned=this.store.setting<string>(`owner-pin:${authenticatedOwnerId}`);if(cert.ownerId!==authenticatedOwnerId||cert.accountId!==keys.accountId||cert.deviceId!==keys.deviceId||cert.serial!==keys.serial||cert.signingPublicKey!==keys.signingPublicKey||cert.encryptionPublicKey!==keys.encryptionPublicKey||pinned&&pinned!==input.ownerSigningPublicKey||!verifyDeviceAuthorization(cert,{ownerSigningPublicKey:input.ownerSigningPublicKey,now:Date.now()}))throw new Error('invalid_device_authorization');this.store.transaction(()=>{this.store.saveSetting(`owner-pin:${authenticatedOwnerId}`,input.ownerSigningPublicKey);this.store.saveSetting(`custody-device-authorization:${authenticatedOwnerId}`,cert);const owners=this.store.setting<string[]>('custody-authorized-owners')??[];this.store.saveSetting('custody-authorized-owners',[...new Set([...owners,authenticatedOwnerId])])});void this.options.relayPool?.refreshAuthorization();return{authorized:true}}
  custodyDeviceHellos(challenge:{challenge:string;deviceId:string;expiresAt:number},capabilities:{custodyReady:boolean;blobReady:boolean}):Array<Record<string,unknown>>{
    if(challenge.deviceId!==this.options.cid||!challenge.challenge||challenge.expiresAt<=Date.now())throw new Error('invalid_custody_challenge')
    const owners=new Set([...this.store.setting<string[]>('custody-authorized-owners')??[],...this.store.accounts().filter(a=>!a.disabled).flatMap(a=>a.ownerId?[a.ownerId]:[])])
    const hellos:Array<Record<string,unknown>>=[]
    for(const ownerId of owners){let certificate=this.store.setting<DeviceAuthorization>(`custody-device-authorization:${ownerId}`),secrets=this.store.setting<DeviceSecrets>(`custody-device-keys:${ownerId}`)
      if(!certificate||!secrets){for(const account of this.store.accounts().filter(a=>!a.disabled&&a.ownerId===ownerId)){for(const roomId of Object.keys(this.identity(account.id).groups)){const candidate=this.store.setting<DeviceAuthorization>(`device-authorization:${account.id}:${roomId}`);if(candidate){certificate=candidate;secrets=this.store.setting<DeviceSecrets>(`device-keys:${account.id}`);break}}if(certificate&&secrets)break}}
      const pin=this.store.setting<string>(`owner-pin:${ownerId}`)
      if(certificate&&secrets&&pin&&verifyDeviceAuthorization(certificate,{ownerSigningPublicKey:pin,now:Date.now()}))hellos.push(signMessagingRequest('custody-device-hello',undefined,{ownerId,deviceId:this.options.cid,challenge:challenge.challenge,custodyReady:capabilities.custodyReady,blobReady:capabilities.blobReady},certificate,Buffer.from(secrets.signingSecretKey,'base64')))
    }
    return hellos
  }
  importIdentity(identity: MessagingIdentity): void {
    this.createAccount(identity.account)
    for (const [roomId, binding] of Object.entries(identity.groups)) this.bind(identity.account.id, roomId, binding)
  }
  private bind(accountId: string, roomId: string, binding: MessagingRoomBinding,controlAuthoritative=false): void {
    const groups = this.identity(accountId).groups, old = groups[roomId]
    if(!controlAuthoritative&&this.store.setting(`signed-room:${roomId}`)&&old?.meta?.membershipEpoch)binding={...binding,meta:old.meta,members:old.members,active:old.active}
    groups[roomId] = { ...old, ...binding, syncSeq: Math.max(old?.syncSeq ?? 0, binding.syncSeq ?? 0) }
    this.store.saveSetting(`bindings:${accountId}`, groups)
    const member = binding.members?.find(m => m.memberId === binding.memberId)
    this.store.setMembership({ accountId, roomId, memberId: binding.memberId, active: binding.active !== false,keyEpoch:binding.meta?.keyEpoch, fromSeq: member?.historyFromSeq ?? 0, windows: member?.membershipWindows?.map(w => ({ fromSeq: w.fromSeq, toSeq: w.toSeq })) })
    this.store.upsertRoom({ ...this.store.room(roomId), id: roomId, name: binding.meta?.name || binding.groupName || this.store.room(roomId)?.name || roomId })
  }
  importBinding(accountId: string, roomId: string, binding: MessagingRoomBinding) {
    if (this.store.setting(`signed-room:${roomId}`)) throw Error('签名会话不支持迁移')
    this.bind(accountId,roomId,binding)
  }
  setKey(roomId: string, key: Uint8Array | string, epoch?: number): void {
    const bytes = typeof key === 'string' ? Buffer.from(key, 'base64') : key
    if (bytes.length !== 32) throw new Error('invalid_group_key')
    const saved = this.store.setting<{ current?: number; keys: Record<string, string> }>(`keys:${roomId}`) ?? { keys: {} }
    saved.keys[String(epoch ?? saved.current ?? 0)] = Buffer.from(bytes).toString('base64')
    if (epoch !== undefined) saved.current = Math.max(saved.current ?? epoch, epoch)
    this.store.saveSetting(`keys:${roomId}`, saved)
  }
  /** Host-side key access for protocol adapters and one-time legacy import. */
  key(roomId: string, epoch?: number): Uint8Array {
    const saved = this.store.setting<{ current?: number; keys: Record<string, string> }>(`keys:${roomId}`)
    const value = saved?.keys[String(epoch ?? saved.current ?? 0)]
    if (!value) throw new Error('key_unavailable')
    return Buffer.from(value, 'base64')
  }
  subscribe(listener: (event: MessengerEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private publish(events: MessengerEvent[]): void { for (const event of events) for (const listener of [...this.listeners]) { try { listener(event) } catch { /* persisted events remain available for replay */ } } }
  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    if(this.options.relayPool?.supportsRequests&&['group-owner-','group-device-','group-key-package-','group-control-','group-event-','group-offline-invite-','custody-','vault-'].some(prefix=>op.startsWith(prefix))){
      let refusal:GroupResult|undefined
      const partial:GroupResult[]=[]
      const accepted=(result:GroupResult)=>{if(!result.ok){refusal??=result;throw new Error(result.error?.code??'relay_error')}if(op==='group-event-sync'&&(result.data as {gaps?:string[]})?.gaps?.length){partial.push(result);throw new Error('incomplete_source')}return result}
      return Promise.any([this.requestPrimary(op,groupId,payload).then(accepted),this.options.relayPool.request(op,groupId,payload).then(accepted)]).catch(()=>{if(partial.length)return mergeMessagingSyncResults(partial);if(refusal)return refusal;throw new Error('relay_pool_unavailable')})
    }
    return this.requestPrimary(op,groupId,payload)
  }
  /** Socket-bound challenge/hello exchanges must stay on the primary transport. */
  requestPrimary(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    if (this.closed) return Promise.reject(new Error('messenger_closed'))
    const reqId = `mq_${randomBytes(12).toString('hex')}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error('relay_timeout')) }, this.options.requestTimeoutMs ?? 10_000)
      this.pending.set(reqId, { resolve, reject, timer })
      try { this.options.sendEnvelope({ op, groupId, reqId, payload }) }
      catch (error) { clearTimeout(timer); this.pending.delete(reqId); reject(error) }
    })
  }
  private result(result: GroupResult): any { if (!result.ok) throw new Error(`${result.error?.code ?? 'relay_error'}: ${result.error?.message ?? ''}`); return result.data }
  private requestAs(accountId:string,op:GroupOp,roomId:string|undefined,payload:Record<string,unknown>,certificate?:DeviceAuthorization):Promise<GroupResult>{const cert=certificate??(roomId?this.store.setting<DeviceAuthorization>(`device-authorization:${accountId}:${roomId}`):undefined),keys=this.store.setting<DeviceSecrets>(`device-keys:${accountId}`);return this.request(op,roomId,cert&&keys?signMessagingRequest(op,roomId,payload,cert,Buffer.from(keys.signingSecretKey,'base64')):payload)}
  acceptInvites(accountId: string): Promise<{ roomIds: string[] }> { return this.membershipChange(accountId, () => this.acceptPendingInvites(accountId)) }
  private async acceptPendingInvites(accountId:string):Promise<{roomIds:string[]}>{
    const identity=this.identity(accountId),secrets=this.store.setting<DeviceSecrets>(`device-keys:${accountId}`),joined:string[]=[]
    if(!secrets)return{roomIds:joined}
    const packages=new Map(Object.keys(identity.groups).flatMap(roomId=>{const p=this.store.setting<KeyPackageLite>(`key-package:${accountId}:${roomId}`);return p?[[p.certificate.accountId,p] as const]:[]}))
    for(const [memberId,keyPackage]of packages){let data:{invites:OfflineInvite[]};try{data=this.result(await this.requestAs(accountId,'group-offline-invite-get',undefined,{ownerId:keyPackage.certificate.ownerId,accountId:memberId,deviceId:secrets.deviceId},keyPackage.certificate))}catch(error){if(String(error).includes('forbidden'))continue;throw error}
      for(const invite of data.invites??[]){const committed=this.result(await this.requestAs(accountId,'group-control-get',invite.roomId,{accountId:memberId},keyPackage.certificate)) as {state:SignedRoomState;controlIndex:number},trust=await this.ownerTrust(committed.state.ownerId),recipientTrust=await this.ownerTrust(keyPackage.certificate.ownerId),key=acceptOfflineInvite(invite,keyPackage,Buffer.from(secrets.encryptionPrivateKey,'base64'),committed.state,trust,recipientTrust)
        this.store.transaction(()=>{this.bind(accountId,invite.roomId,{memberId:invite.accountId,groupName:invite.roomId,active:true,signedOnly:true,messengerApiVersion:1});this.setKey(invite.roomId,key,invite.keyEpoch);this.store.saveSetting(`signed-room:${invite.roomId}`,committed);this.store.saveSetting(`device-authorization:${accountId}:${invite.roomId}`,keyPackage.certificate);this.store.saveSetting(`key-package:${accountId}:${invite.roomId}`,keyPackage)})
        this.result(await this.requestAs(accountId,'group-offline-invite-ack',invite.roomId,{ownerId:keyPackage.certificate.ownerId,accountId:memberId,deviceId:secrets.deviceId,invitationId:invite.invitationId},keyPackage.certificate));joined.push(invite.roomId)
      }
    }
    return{roomIds:joined}
  }
  onEnvelope(env: GroupEnvelope): void {
    if (this.closed) return
    if (env.op === 'group-result') {
      const result = env.payload as GroupResult, id = result?.reqId ?? env.reqId, pending = id && this.pending.get(id)
      if (pending) { clearTimeout(pending.timer); this.pending.delete(id!); pending.resolve(result) }
      return
    }
    if (env.op === 'group-keyslot') {
      const slot = env.payload as { groupId: string; slot: string; keyEpoch?: number }
      const memberships = this.store.accounts().flatMap(account => {
        const membership = this.store.membership(account.id, slot.groupId)
        return membership ? [{ active: membership.active && !account.disabled }] : []
      })
      if (!memberships.some(membership => membership.active) && (memberships.length > 0 || this.store.setting(`legacy-closed-room:${slot.groupId}`))) return
      try { this.setKey(slot.groupId, this.crypto.acceptInvite(slot.slot, this.options.privateKey), slot.keyEpoch) } catch { /* do not replace a valid key with an invalid slot */ }
    }
    if (env.op === 'group-msg' && env.groupId) this.ingest(env.groupId, env.payload as GroupStoredMsg)
    if (env.op === 'group-meta') this.onMeta(env.payload as GroupMetaEvent)
  }
  private onMeta(event: GroupMetaEvent): void {
    if (!event?.groupId) return
    for (const account of this.store.accounts().filter(a => !a.disabled)) {
      const binding = this.identity(account.id).groups[event.groupId]
      if (!binding) continue
      const members = new Map((binding.members ?? []).map(m => [m.memberId, m]))
      if (event.member) event.event === 'member-left' ? members.delete(event.member.memberId) : members.set(event.member.memberId, event.member)
      this.bind(account.id, event.groupId, { ...binding, members: [...members.values()], ...(event.meta ? { meta: event.meta } : {}), ...(event.event === 'dissolved' || event.event === 'member-left' && event.member?.memberId === binding.memberId ? { active: false } : {}) })
      const notification = this.store.appendEvent(account.id, event.event === 'read-updated' ? 'read-updated' : 'membership', event.groupId, undefined, event)
      this.publish([notification])
    }
  }
  ingest(roomId: string, wire: GroupStoredMsg): boolean {
    if (!wire || !Number.isSafeInteger(wire.seq)) return false
    const ref = reference(roomId, wire)
    const revokedKey = `revoked:${roomId}:${wire.seq}`
    if (wire.revokedAt) {
      this.store.saveSetting(revokedKey, { revokedAt: wire.revokedAt })
      const refs = new Set([ref, ...this.store.accounts().flatMap(account => { const alias = this.store.resolveAlias({ sourceSystem: 'relay', accountId: account.id, roomId, legacyId: `${roomId}:${wire.seq}` }); return alias ? [alias] : [] })])
      for (const known of refs) this.publish(this.store.revokeMessage(known, wire.revokedAt))
      return true
    }
    if (this.store.setting(revokedKey)) return true
    let plaintext: GroupPlaintext
    try { plaintext = this.crypto.openPayload(this.key(roomId, wire.keyEpoch), wire.ct) } catch { return false }
    // Host control events have their own consumer and must never become chat text.
    if (!['text', 'system'].includes(plaintext.kind) || typeof plaintext.text !== 'string') return true
    if ('application' in plaintext && plaintext.application !== undefined && !isMessagingApplication(plaintext.application)) return true
    let quote: GroupMessageQuote | undefined
    try { quote = parseMessageQuote(plaintext.kind === 'text' ? plaintext.quote : undefined) } catch { return true }
    const encryptedMentions = 'mentions' in plaintext && Array.isArray(plaintext.mentions) ? plaintext.mentions.filter((id): id is string => typeof id === 'string' && !!id.trim() && id.length <= 400 && !id.includes('\0')).slice(0, 200) : []
    const encryptedReplyTo = 'replyTo' in plaintext && typeof plaintext.replyTo === 'string' && !!plaintext.replyTo.trim() && plaintext.replyTo.length <= 400 && !plaintext.replyTo.includes('\0') ? plaintext.replyTo : undefined
    const accounts = this.store.accounts().filter(a => !a.disabled).filter(account => {
      const binding = this.identity(account.id).groups[roomId], membership = this.store.membership(account.id, roomId)
      if (!binding || !membership || binding.active === false) return false
      if (wire.targetMemberIds?.length && wire.from.memberId !== binding.memberId && !wire.targetMemberIds.includes(binding.memberId)) return false
      return (membership.windows ?? [{ fromSeq: membership.fromSeq ?? 0, toSeq: membership.toSeq }]).some(w => wire.seq >= w.fromSeq && (w.toSeq === undefined || wire.seq <= w.toSeq))
    })
    if (!accounts.length) return true
    const author = this.store.accounts().find(a => !a.disabled && this.identity(a.id).groups[roomId]?.memberId === wire.from.memberId)
    const attachments = 'attachments' in plaintext && Array.isArray(plaintext.attachments) ? plaintext.attachments as import('../../shared/group').GroupAttachment[] : undefined
    const authorMember=accounts.flatMap(account=>this.identity(account.id).groups[roomId]?.members??[]).find(member=>member.memberId===wire.from.memberId)
    const sentAt='sentAt'in plaintext&&typeof plaintext.sentAt==='number'&&Number.isFinite(plaintext.sentAt)?plaintext.sentAt:wire.ts
    const message: MessagingMessage = { ref, roomId, seq: wire.seq, timestamp: sentAt, authorAccountId: author?.id ?? wire.from.botId ?? (wire.from.human?authorMember?.phoneId:undefined) ?? wire.from.memberId, authorMemberId: wire.from.memberId, authorName: wire.from.name, text: plaintext.text, ...(quote ? { quote } : {}), ...('application' in plaintext && isMessagingApplication(plaintext.application) ? { application: plaintext.application } : {}), ...(attachments ? { attachments } : {}), ...(wire.opKey ? { opKey: wire.opKey } : {}), ...(encryptedReplyTo ? {replyTo:encryptedReplyTo} : wire.replyTo ? { replyTo: `${roomId}:${wire.replyTo}` } : {}), ...(encryptedMentions.length ? {mentions:encryptedMentions} : wire.mentions?.length ? { mentions: wire.mentions } : {}), ...(wire.keyEpoch !== undefined ? { keyEpoch: wire.keyEpoch } : {}), transport: wire }
    if (wire.from.human && !authorMember) {
      const prior = this.store.message(ref)
      if (prior?.authorMemberId === wire.from.memberId && (prior.transport as GroupStoredMsg | undefined)?.ct === wire.ct) message.authorAccountId = prior.authorAccountId
    }
    const linked = accounts.find(account => this.store.resolveAlias({ sourceSystem: 'relay', accountId: account.id, roomId, legacyId: `${roomId}:${wire.seq}` })) ?? accounts[0]
    const reconciled = this.store.reconcileLegacyMessage(linked.id, roomId, wire.seq, message, { accountIds: accounts.map(a => a.id), aliases: accounts.flatMap(account => [{ sourceSystem: 'relay', accountId: account.id, roomId, legacyId: `${roomId}:${wire.seq}` }, { sourceSystem: 'app', accountId: account.id, roomId, legacyId: `seq_${wire.seq}` }]) })
    this.publish(reconciled.events)
    return true
  }
  join(ctx: AccountContext, input: { code: string; roomId?: string; reclaim?: boolean }): Promise<{ roomId: string; memberId: string; members: GroupMember[] }> {
    this.authority.assert(ctx, 'manage', input.roomId)
    const code = input.code.trim().replace('：', ':')
    if (!code.includes(':')) return this.membershipChange(ctx.accountId, () => this.joinRoom(ctx, input))
    if (!/^[A-Z0-9-]{1,32}:[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(code)) return Promise.reject(new Error('invalid_member_invite'))
    return this.membershipChange(ctx.accountId, () => this.joinRoom(ctx, { ...input, code: code.toUpperCase() }))
  }
  private async joinRoom(ctx: AccountContext, input: { code: string; roomId?: string; reclaim?: boolean }): Promise<{ roomId: string; memberId: string; members: GroupMember[] }> {
    this.authority.assert(ctx, 'manage', input.roomId)
    const account = this.identity(ctx.accountId).account
    const intent: JoinIntent = { id: randomBytes(16).toString('hex'), roomId: input.roomId, payload: { inviteCode: input.code, reclaim: input.reclaim, member: { name: account.name, ...(account.ownerId ? { protocol: 2, botId: account.legacyBotId ?? account.id, ownerPhoneId: account.ownerId } : {}), machineId: this.options.cid, pubKey: Buffer.from(this.options.publicKey).toString('base64'), platform: account.platform } } }
    const intentKey = `join-intents:${account.id}`
    this.store.saveSetting(intentKey, [...this.store.setting<JoinIntent[]>(intentKey) ?? [], intent])
    const response = await this.request('group-join', undefined, intent.payload)
    if (!response.ok && !['storage_error', 'quota_authority_unavailable', 'authority_unavailable', 'control_unavailable'].includes(response.error?.code ?? '')) this.clearJoinIntent(account.id, intent.id)
    const data = this.result(response) as { groupId: string; snapshot: GroupSnapshot }
    const mine = data.snapshot.members.find(m => !m.human && m.machineId === this.options.cid && (data.snapshot.meta.protocol === 2 ? m.botId === (account.legacyBotId ?? account.id) : m.name === account.name))
    if (!mine) throw new Error('join_identity_missing')
    this.store.transaction(() => {
      this.bind(account.id, data.groupId, { memberId: mine.memberId, groupName: data.snapshot.meta.name, meta: data.snapshot.meta, members: data.snapshot.members, active: true })
      this.clearJoinIntent(account.id, intent.id)
    })
    if (input.roomId && input.roomId !== data.groupId) { await this.leaveRoom(account.id, data.groupId); throw new Error('room_mismatch') }
    if (this.store.setting(`account-closing:${account.id}`)) throw new Error('account_closing')
    for (const message of data.snapshot.msgs ?? []) this.ingest(data.groupId, message)
    await this.sync(ctx, data.groupId)
    return { roomId: data.groupId, memberId: mine.memberId, members: data.snapshot.members }
  }
  private clearJoinIntent(accountId: string, id: string): void {
    const key = `join-intents:${accountId}`
    this.store.saveSetting(key, (this.store.setting<JoinIntent[]>(key) ?? []).filter(intent => intent.id !== id))
  }
  private async resolveMemberships(accountId: string): Promise<ResolvedMembership[]> {
    const account = this.identity(accountId).account, wireAccountId = account.legacyBotId ?? account.id
    if (!account.ownerId) throw new Error('join_reconciliation_required: owner_authority_required')
    const data = this.result(await this.requestPrimary('group-membership-resolve', undefined, { accountId: wireAccountId, ownerId: account.ownerId })) as { rooms?: ResolvedMembership[] }
    if (!Array.isArray(data.rooms) || data.rooms.some(room => !room.roomId || !room.member?.memberId || room.member.botId !== wireAccountId || room.member.ownerPhoneId !== account.ownerId || room.member.machineId !== this.options.cid || !room.meta?.name)) throw new Error('join_reconciliation_required: invalid_membership_resolution')
    return data.rooms
  }
  /** Recover committed membership independently of invitation expiry or a lost join response. */
  async reconcileJoins(accountId: string): Promise<void> {
    const intentKey = `join-intents:${accountId}`, pending = this.store.setting<JoinIntent[]>(intentKey) ?? []
    if (!pending.length) return
    const rooms = await this.resolveMemberships(accountId)
    this.store.transaction(() => {
      for (const room of rooms) this.bind(accountId, room.roomId, { memberId: room.member.memberId, groupName: room.meta.name, meta: room.meta, members: [room.member], active: true, ...(room.signedOnly ? { signedOnly: true } : {}) }, room.signedOnly)
      const resolved = new Set(pending.map(intent => intent.id))
      this.store.saveSetting(intentKey, (this.store.setting<JoinIntent[]>(intentKey) ?? []).filter(intent => !resolved.has(intent.id)))
    })
  }
  async leave(ctx: AccountContext, roomId: string): Promise<void> {
    this.authority.assert(ctx, 'manage', roomId)
    await this.leaveRoom(ctx.accountId, roomId)
  }
  private async leaveRoom(accountId: string, roomId: string): Promise<void> {
    const binding = this.binding(accountId, roomId)
    const retirement = this.store.setting(`account-purge:${accountId}`) ? { retired: true } : {}
    let committed = this.store.setting<{ state: SignedRoomState; controlIndex: number }>(`signed-room:${roomId}`)
    if (binding.signedOnly || committed) {
      const intentKey = `leave-intent:${accountId}:${roomId}`
      let intent = this.store.setting<SignedLeaveIntent>(intentKey)
      if (!intent && committed && !committed.state.members.includes(binding.memberId)) {
        // A different account may have refreshed shared control after an owner removal.
        // Confirm absence remotely: the cached state may itself predate a re-add.
        const present = (await this.resolveMemberships(accountId)).find(room => room.roomId === roomId)
        if (!present) { this.bind(accountId, roomId, { ...binding, active: false }, true); return }
        if (present.member.memberId !== binding.memberId) throw new Error('leave_identity_conflict')
        committed = this.result(await this.requestAs(accountId, 'group-control-get', roomId, { accountId: binding.memberId }))
        if (!committed?.state?.members.includes(binding.memberId)) throw new Error('self_leave_reconciliation_required')
      }
      if (!this.store.setting(`device-authorization:${accountId}:${roomId}`)) throw new Error('device_authorization_required')
      if (!committed) committed = this.result(await this.requestAs(accountId, 'group-control-get', roomId, { accountId: binding.memberId }))
      if (!committed?.state) throw new Error('signed_control_state_missing')
      if (!intent) {
        intent = { opId: `leave_${randomBytes(16).toString('hex')}`, expectedVersion: committed.state.version, memberId: binding.memberId }
        this.store.saveSetting(intentKey, intent)
      }
      if (intent.memberId !== binding.memberId) throw new Error('leave_identity_conflict')
      const leave = (i: SignedLeaveIntent) => this.requestAs(accountId, 'group-control-leave', roomId, { accountId: i.memberId, expectedVersion: i.expectedVersion, opId: i.opId, ...retirement })
      let result = await leave(intent)
      if (!result.ok && result.error?.code === 'control_version_conflict') {
        committed = this.result(await this.requestAs(accountId, 'group-control-get', roomId, { accountId: binding.memberId }))
        if (!committed?.state) throw new Error('signed_control_state_missing')
        if (!committed.state.members.includes(intent.memberId)) throw new Error('self_leave_reconciliation_required')
        if (committed.state.version <= intent.expectedVersion) throw new Error('self_leave_reconciliation_required')
        // A completed leave may have been followed by a new owner-approved membership.
        // The old version can no longer commit; its operation ID must not name this mutation.
        intent = { ...intent, opId: `leave_${randomBytes(16).toString('hex')}`, expectedVersion: committed.state.version }
        this.store.transaction(() => { this.store.saveSetting(`signed-room:${roomId}`, committed); this.store.saveSetting(intentKey, intent) })
        result = await leave(intent)
      }
      const left = this.result(result) as { state: SignedRoomState; controlIndex: number }
      if (!left.state || left.state.members.includes(binding.memberId)) throw new Error('self_leave_unconfirmed')
      this.store.transaction(() => {
        this.store.saveSetting(`signed-room:${roomId}`, left)
        this.bind(accountId, roomId, { ...binding, active: false }, true)
        this.store.saveSetting(intentKey, null)
      })
      return
    }
    const result = await this.request('group-leave', roomId, { memberId: binding.memberId, ...retirement })
    if (!result.ok && !['not_member', 'no_group'].includes(result.error?.code ?? '')) this.result(result)
    this.bind(accountId, roomId, { ...binding, active: false })
  }
  assertAccountOpen(accountId: string): void {
    this.identity(accountId)
    if (this.store.setting(`account-closing:${accountId}`)) throw new Error('account_closing')
  }
  private async membershipChange<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    this.assertAccountOpen(accountId)
    const changes = this.membershipChanges.get(accountId) ?? new Set<Promise<unknown>>()
    const pending = operation()
    changes.add(pending); this.membershipChanges.set(accountId, changes)
    try { return await pending }
    finally { changes.delete(pending); if (!changes.size) this.membershipChanges.delete(accountId) }
  }
  async closeAccount(ctx: AccountContext): Promise<{ accountId: string; closed: true }> {
    this.authority.assert(ctx, 'manage')
    const accountId = ctx.accountId
    if (this.store.setting(`account-closed:${accountId}`)) return { accountId, closed: true }
    const active = this.closingAccounts.get(accountId)
    if (active) return active
    this.identity(accountId)
    const operation = this.finishAccountClose(accountId)
    this.closingAccounts.set(accountId, operation)
    try { return await operation }
    finally { if (this.closingAccounts.get(accountId) === operation) this.closingAccounts.delete(accountId) }
  }
  private async finishAccountClose(accountId: string): Promise<{ accountId: string; closed: true }> {
    this.store.transaction(() => {
      this.store.saveSetting(`account-closing:${accountId}`, true)
      const saved = this.store.setting<Array<{ token: string; grant: CredentialGrant }>>('local-credentials') ?? []
      this.store.saveSetting('local-credentials', saved.map(item => ({ ...item, grant: { ...item.grant, accountIds: item.grant.accountIds.filter(id => id !== accountId) } })).filter(item => item.grant.accountIds.length))
      for (const item of this.store.outbox(accountId)) {
        if (item.permitId) this.revokePermit(item.permitId)
        if (['queued', 'failed'].includes(item.state)) this.store.setOutboxState(item.id, 'cancelled')
      }
    })
    this.authority.revokeAccount(accountId)
    await Promise.allSettled([...(this.membershipChanges.get(accountId) ?? [])])
    const failures: string[] = []
    try { await this.reconcileJoins(accountId) }
    catch (error) { failures.push(`join_reconciliation_required: ${(error as Error).message}`) }
    for (const [roomId, binding] of Object.entries(this.identity(accountId).groups)) if (binding.active !== false) {
      try { await this.leaveRoom(accountId, roomId) }
      catch (error) { failures.push(`${roomId}: ${(error as Error).message}`) }
    }
    if (failures.length) throw new Error(`account_close_pending: ${failures.join('; ')}`)
    this.store.transaction(() => {
      this.store.upsertAccount({ ...this.identity(accountId).account, disabled: true })
      this.store.saveSetting(`account-closed:${accountId}`, true)
    })
    return { accountId, closed: true }
  }
  private binding(accountId: string, roomId: string): MessagingRoomBinding { const binding = this.identity(accountId).groups[roomId]; if (!binding) throw new Error('not_member'); return binding }
  private scoped(ctx: AccountContext, roomId: string): boolean { return !this.authority.scope(ctx).roomIds || this.authority.scope(ctx).roomIds!.includes(roomId) }
  async sync(ctx: AccountContext, roomId: string): Promise<void> {
    this.authority.assert(ctx, 'read', roomId)
    const id = `${ctx.accountId}:${roomId}`, active = this.syncing.get(id)
    if (active) return active
    const promise = this.syncRoom(ctx.accountId, roomId)
    this.syncing.set(id, promise)
    try { await promise } finally { this.syncing.delete(id) }
  }
  private async syncRoom(accountId: string, roomId: string): Promise<void> {
    let binding = this.binding(accountId, roomId)
    if (binding.active === false) return
    if(binding.signedOnly||this.options.relayPool?.supportsRequests&&this.store.setting(`signed-room:${roomId}`)){await this.syncSignedRoom(accountId,roomId);await this.flushReadReceipts(accountId,roomId);return}
    const knownGaps=this.store.room(roomId)?.gaps??[]
    const gaps: Array<{from:number;to?:number}> = []
    let afterSeq = Math.min(binding.syncSeq??0,...knownGaps.map(g=>Math.max(0,g.from-1))), high: number | undefined,eventProtocol=false
    do {
      const data = this.result(await this.request('group-sync', roomId, { groupId: roomId, memberId: binding.memberId, afterSeq, limit: 200, markRead: false, readMode: 'explicit', storageVersion: 1 })) as { msgs: GroupStoredMsg[]; seq: number; baseSeq?: number; historyIncomplete?: boolean; gaps?:Array<{from:number;to?:number}>;meta: GroupMeta; members: GroupMember[]; messengerApiVersion?: number;messagingEventVersion?:number }
      eventProtocol ||= data.messagingEventVersion===1
      const capabilityKey = `${accountId}:${roomId}`
      if (data.messengerApiVersion === 1 && !this.announcedCapabilities.has(capabilityKey)) {
        const capabilities = await this.request('group-storage-capabilities', roomId, { groupId: roomId, memberId: binding.memberId, custody: 1, readCoverage: 1 })
        if (capabilities.ok) this.announcedCapabilities.add(capabilityKey)
      }
      high ??= data.seq
      this.bind(accountId, roomId, { ...binding, meta: data.meta, members: data.members, baseSeq: data.baseSeq, messengerApiVersion: data.messengerApiVersion })
      const oldRoom = this.store.room(roomId)!
      if (data.gaps?.length) gaps.push(...data.gaps)
      else if (data.historyIncomplete && data.baseSeq && data.baseSeq > Math.max(afterSeq + 1, this.store.membership(accountId, roomId)?.fromSeq ?? 1)) gaps.push({ from: afterSeq + 1, to: data.baseSeq - 1 })
      for (const message of data.msgs.filter(m => m.seq <= high!)) {
        if (!this.ingest(roomId, message)) {
          if (!message.keyEpoch || message.keyEpoch >= (data.meta.keyEpoch ?? 0)) {
            this.key(roomId, message.keyEpoch)
            throw new Error('invalid_ciphertext')
          }
          const prior = gaps.at(-1)
          if (prior && prior.to === message.seq - 1) prior.to = message.seq
          else gaps.push({ from: message.seq, to: message.seq })
        }
        afterSeq = Math.max(afterSeq, message.seq)
      }
      if(gaps.length)this.store.upsertRoom({...oldRoom,incomplete:true,gaps})
      else if(!data.historyIncomplete&&afterSeq>=high!)this.store.upsertRoom({...this.store.room(roomId)!,incomplete:false,gaps:[]})
      binding = this.binding(accountId, roomId)
      this.bind(accountId, roomId, { ...binding, syncSeq: afterSeq })
      if (!data.msgs.length || !data.msgs.some(m => m.seq <= high!)) break
    } while (afterSeq < high)
    if(eventProtocol||this.store.setting(`signed-room:${roomId}`))await this.syncSignedRoom(accountId,roomId)
    await this.flushReadReceipts(accountId, roomId)
  }
  private async ownerTrust(ownerId:string):Promise<DeviceTrust>{
    const data=this.result(await this.request('group-owner-trust-get',undefined,{ownerId})) as DeviceTrust
    const pinned=this.store.setting<string>(`owner-pin:${ownerId}`)
    if(pinned&&pinned!==data.ownerSigningPublicKey)throw new Error('owner_pin_conflict')
    this.store.saveSetting(`owner-pin:${ownerId}`,data.ownerSigningPublicKey)
    return{...data,now:Date.now()}
  }
  private async syncSignedRoom(accountId:string,roomId:string):Promise<void>{
    await this.acceptInvites(accountId)
    const binding=this.binding(accountId,roomId),control=this.result(await this.requestAs(accountId,'group-control-get',roomId,{accountId:binding.memberId})) as {state:SignedRoomState|null;controlIndex?:number}
    const previous=this.store.setting<{state:SignedRoomState;controlIndex:number}>(`signed-room:${roomId}`)
    if(!control.state){if(previous)throw new Error('signed_control_state_missing');return}
    if(!Number.isSafeInteger(control.controlIndex)||Number(control.controlIndex)<1)throw new Error('control_proof_required')
    this.store.saveSetting(`signed-room:${roomId}`,control)
    const state=control.state,oldMembers=new Map(binding.members?.map(member=>[member.memberId,member])??[]),members:GroupMember[]=state.members.map(memberId=>{const old=oldMembers.get(memberId),profile=state.memberProfiles?.[memberId],ownerId=state.memberOwners?.[memberId],human=profile?.human??old?.human;return{...old,memberId,name:profile?.name??old?.name??memberId,joinedAt:old?.joinedAt??0,lastSeenAt:old?.lastSeenAt??0,readUpTo:old?.readUpTo??0,historyFromSeq:old?.historyFromSeq??0,protocol:2,...(human?{human:true,phoneId:ownerId??old?.phoneId}:{ownerPhoneId:ownerId??old?.ownerPhoneId,botId:profile?.accountId??old?.botId}),...(profile?.deviceId?{machineId:profile.deviceId}:{}),...(profile?.signingDeviceId?{signingDeviceId:profile.signingDeviceId}:{}),...(profile?.roleCt?{roleCt:profile.roleCt,roleRevision:profile.roleRevision,roleKeyEpoch:profile.roleKeyEpoch}:{}),...(memberId===binding.memberId?{machineId:this.options.cid}:{})}})
    const meta:GroupMeta={...binding.meta,name:binding.meta?.name??binding.groupName,createdAt:binding.meta?.createdAt??0,createdBy:state.ownerId,protocol:2,membershipEpoch:state.membershipEpoch,keyEpoch:state.keyEpoch,keyRotationRequired:state.keyRotationRequired}
    this.bind(accountId,roomId,{...binding,members,meta,active:state.members.includes(binding.memberId),messengerApiVersion:1},true)
    if(previous?.state.version!==state.version||binding.meta?.keyEpoch!==state.keyEpoch||hash(binding.members??[])!==hash(members))this.publish([this.store.appendEvent(accountId,'membership',roomId,undefined,{event:'key-rotated',groupId:roomId,meta,members})])
    if(!state.members.includes(binding.memberId))throw new Error('not_current_member')
    const savedKeys=this.store.setting<{current?:number;keys:Record<string,string>}>(`keys:${roomId}`)
    if(control.state.keyEpoch===1&&savedKeys?.keys['0']&&!savedKeys.keys['1'])this.setKey(roomId,savedKeys.keys['0'],1)
    const gaps:string[]=[]
    const data=this.result(await this.requestAs(accountId,'group-event-sync',roomId,{ownerId:control.state.ownerId,accountId:binding.memberId})) as {events:SignedMessagingEvent[];positions?:Array<{eventId:string;controlIndex:number;acceptedAt:number}>;gaps?:string[];readState?:unknown;revocations?:SignedMessagingRevocation[]};for(const revocation of data.revocations??[])await this.ingestRevocation(revocation);for(const event of data.events){const acceptedAt=data.positions?.find(p=>p.eventId===event.eventId)?.acceptedAt;await this.ingestSigned(event,acceptedAt)}gaps.push(...data.gaps??[]);if(data.readState)this.store.saveSetting(`signed-read-state:${roomId}`,data.readState)
    for(const event of await this.options.signedHistory?.(roomId)??[])await this.ingestSigned(event)
    this.store.saveSetting(`signed-gaps:${roomId}`,gaps)
    if(gaps.length)this.store.upsertRoom({...this.store.room(roomId)!,incomplete:true,signedGaps:gaps})
    else if(!this.store.room(roomId)?.gaps?.length)this.store.upsertRoom({...this.store.room(roomId)!,incomplete:false,signedGaps:[]})
  }
  async publishControl(ctx:AccountContext,roomId:string,payload:unknown,opKey:string,routes?:string[]):Promise<SendReceipt>{this.authority.assert(ctx,'send',roomId);const message:SendMessage={roomId,text:'[control]',opKey};this.controlIntents.set(message,{payload,routes});return this.send(ctx,message)}
  private async eventProof(roomId:string,eventId:string):Promise<MessagingEventProof>{const account=this.store.accounts().filter(a=>!a.disabled).find(a=>this.identity(a.id).groups[roomId]?.active!==false&&!!this.identity(a.id).groups[roomId]);if(!account)throw new Error('not_member');const binding=this.binding(account.id,roomId),data=this.result(await this.requestAs(account.id,'group-event-proof',roomId,{accountId:binding.memberId,eventId})) as {proof?:MessagingEventProof};if(!data.proof)throw new Error('event_not_committed');return data.proof}
  async ingestSigned(event:SignedMessagingEvent,_acceptedAt?:number):Promise<boolean>{
    if(this.store.setting(`signed-revoked:${event.eventId}`))return true
    const digest=messagingEventDigest(event),prior=this.store.setting<string>(`signed-digest:${event.eventId}`)
    if(prior&&prior!==digest)throw new Error('event_conflict')
    if(prior)return true
    const proof=await this.eventProof(event.roomId,event.eventId),state=proof.state
    if(proof.digest!==digest||state.version!==event.controlVersion||state.membershipEpoch!==event.membershipEpoch||state.keyEpoch!==event.keyEpoch||!state.members.includes(event.authorAccountId)||state.memberOwners?.[event.authorAccountId]!==event.certificate.ownerId)throw new Error('invalid_author_control_binding')
    const trust=await this.ownerTrust(event.certificate.ownerId)
    if(!verifyMessagingEvent(event,{...trust,now:proof.acceptedAt,revokedSerials:[]}))throw new Error('invalid_event_signature')
    if(proof.revocation){await this.ingestRevocation(proof.revocation);return true}
    const plaintext=this.crypto.openPayload<GroupPlaintext&{sentAt?:number;replyTo?:string;mentions?:string[]}>(this.key(event.roomId,event.keyEpoch),event.ciphertext)
    const accounts=this.store.accounts().filter(a=>!a.disabled).filter(account=>{const b=this.identity(account.id).groups[event.roomId];return b&&b.active!==false&&(!event.routes.length||event.authorAccountId===b.memberId||event.routes.includes(b.memberId))})
    if(!accounts.length)return true
    if(plaintext.kind!=='text'||typeof plaintext.text!=='string'){if(this.options.onControlMessage){await this.options.onControlMessage(event.roomId,plaintext,event);this.store.saveSetting(`signed-digest:${event.eventId}`,digest)}return true}
    const author=accounts.find(account=>this.identity(account.id).groups[event.roomId]?.memberId===event.authorAccountId),member=accounts.flatMap(a=>this.identity(a.id).groups[event.roomId]?.members??[]).find(m=>m.memberId===event.authorAccountId)
    const attachments='attachments'in plaintext&&Array.isArray(plaintext.attachments)?plaintext.attachments:undefined
    if ('application' in plaintext && plaintext.application !== undefined && !isMessagingApplication(plaintext.application)) return true
    let quote: GroupMessageQuote | undefined
    try { quote = parseMessageQuote(plaintext.quote) } catch { return true }
    const message:MessagingMessage={ref:event.eventId,roomId:event.roomId,timestamp:plaintext.sentAt??event.lamportTs,authorAccountId:author?.id??member?.botId??member?.phoneId??event.authorAccountId,authorMemberId:event.authorAccountId,authorName:member?.name,text:plaintext.text,...(quote?{quote}:{}),...('application' in plaintext && isMessagingApplication(plaintext.application)?{application:plaintext.application}:{}),attachments,opKey:event.opKey,replyTo:plaintext.replyTo,mentions:plaintext.mentions,keyEpoch:event.keyEpoch,membershipEpoch:event.membershipEpoch,lamportTs:event.lamportTs,signedEventDigest:digest,transport:event}
    const notifications=this.store.transaction(()=>{const events=this.store.putMessage(message,{accountIds:accounts.map(a=>a.id)});this.store.saveSetting(`signed-digest:${event.eventId}`,digest);this.store.saveSetting(`lamport:${event.roomId}`,Math.max(this.store.setting<number>(`lamport:${event.roomId}`)??0,event.lamportTs));return events})
    this.publish(notifications)
    return true
  }
  async ingestRevocation(revocation:SignedMessagingRevocation):Promise<void>{const {roomId,eventId,accountId,opKey,requestAuth,revokedAt}=revocation,old=this.store.setting<SignedMessagingRevocation>(`signed-revoked:${eventId}`);if(old&&hash(old)===hash(revocation))return;const proof=await this.eventProof(roomId,eventId),account=this.store.accounts().filter(a=>!a.disabled).find(a=>!!this.identity(a.id).groups[roomId])!,binding=this.binding(account.id,roomId),committed=this.result(await this.requestAs(account.id,'group-control-get',roomId,{accountId:binding.memberId,version:revocation.controlVersion})) as {state:SignedRoomState;controlIndex:number},state=committed.state;if(!proof.revocation||hash(proof.revocation)!==hash(revocation)||committed.controlIndex!==revocation.controlIndex||state.memberOwners?.[accountId]!==requestAuth.certificate.ownerId||!state.members.includes(accountId)||proof.header.authorAccountId!==accountId&&state.ownerId!==requestAuth.certificate.ownerId||!verifyMessagingRequest('group-event-revoke',roomId,{accountId,eventId,opKey,requestAuth},{...await this.ownerTrust(requestAuth.certificate.ownerId),now:revokedAt,revokedSerials:[]}))throw new Error('invalid_revocation_signature');const notifications=this.store.transaction(()=>{this.store.saveSetting(`signed-revoked:${eventId}`,revocation);return this.store.revokeMessage(eventId,revokedAt)});this.publish(notifications)}
  async revoke(ctx:AccountContext,input:{roomId:string;messageRef:string;opKey:string}):Promise<void>{this.authority.assert(ctx,'send',input.roomId);const message=this.store.visibleMessage(ctx.accountId,input.messageRef);if(message&&message.authorAccountId!==ctx.accountId)this.authority.assert(ctx,'manage',input.roomId);const binding=this.binding(ctx.accountId,input.roomId);if(this.store.setting(`signed-room:${input.roomId}`)){if(!this.store.setting(`device-authorization:${ctx.accountId}:${input.roomId}`))throw new Error('device_authorization_required');const result=this.result(await this.requestAs(ctx.accountId,'group-event-revoke',input.roomId,{accountId:binding.memberId,eventId:input.messageRef,opKey:input.opKey})) as {revocation:SignedMessagingRevocation};await this.ingestRevocation(result.revocation)}else{if(message?.seq===undefined)throw new Error('message_not_found');this.result(await this.request('group-revoke',input.roomId,{memberId:binding.memberId,seq:message.seq}))}}
  private async syncReadable(ctx: AccountContext, roomId: string): Promise<void> {
    try { await this.sync(ctx, roomId) } catch (error) {
      if (!/relay_timeout|authority_unavailable|relay_pool_unavailable/.test(String(error))) throw error
      const room = this.store.room(roomId)
      if (room) this.store.upsertRoom({ ...room, incomplete: true, syncError: 'relay_timeout' })
    }
  }
  async read(ctx: AccountContext, roomId: string, query: ReadQuery = {}) {
    this.authority.assert(ctx, 'read', roomId); this.binding(ctx.accountId, roomId)
    await this.syncReadable(ctx, roomId)
    this.authority.assert(ctx, 'read', roomId)
    const page = this.store.read(ctx.accountId, roomId, query)
    if (query.attachments === 'prepare' && this.options.prepareAttachments) page.items = await Promise.all(page.items.map(m => this.options.prepareAttachments!(ctx.accountId, roomId, m)))
    this.authority.assert(ctx, 'read', roomId)
    return page
  }
  async inbox(ctx: AccountContext, query: InboxQuery = {}) {
    this.authority.assert(ctx, 'inbox')
    const page = this.store.inbox(ctx.accountId, query)
    return { ...page, items: page.items.filter(item => this.scoped(ctx, item.roomId)) }
  }
  async search(ctx: AccountContext, query: SearchQuery) {
    const roomId = query.roomId ?? query.room
    this.authority.assert(ctx, 'search', roomId)
    const page = this.store.search(ctx.accountId, query)
    return { ...page, items: page.items.filter(item => this.scoped(ctx, item.roomId)) }
  }
  async ack(ctx: AccountContext, coverage: AckCoverage) {
    this.authority.assert(ctx, 'ack', coverage.roomId)
    const state = this.store.transaction(() => {
      const refs = this.store.coverageReferences(ctx.accountId, coverage)
      const state = this.store.ack(ctx.accountId, coverage)
      const seqs = refs.flatMap(ref => { const seq = this.store.visibleMessage(ctx.accountId, ref)?.seq; return seq === undefined ? [] : [seq] })
      const eventIds=refs.filter(ref=>!!this.store.visibleMessage(ctx.accountId,ref)?.signedEventDigest)
      const key = `read-pending:${ctx.accountId}:${coverage.roomId}`, pending = this.store.setting<Array<{ id: string; seqs: number[];eventIds?:string[]; reason?: string }>>(key) ?? []
      for (let i = 0; i < seqs.length; i += 200) pending.push({ id: randomBytes(12).toString('hex'), seqs: seqs.slice(i, i + 200), reason: coverage.reason })
      for(let i=0;i<eventIds.length;i+=200)pending.push({id:randomBytes(12).toString('hex'),seqs:[],eventIds:eventIds.slice(i,i+200),reason:coverage.reason})
      this.store.saveSetting(key, pending)
      return state
    })
    await this.flushReadReceipts(ctx.accountId, coverage.roomId)
    return state
  }
  private async flushReadReceipts(accountId: string, roomId: string): Promise<void> {
    const key = `read-pending:${accountId}:${roomId}`, active = this.readFlushing.get(key)
    if (active) return active
    const promise = this.drainReadReceipts(accountId, roomId, key).catch(() => {})
    this.readFlushing.set(key, promise)
    try { await promise } finally { this.readFlushing.delete(key) }
  }
  private async drainReadReceipts(accountId: string, roomId: string, key: string): Promise<void> {
    const binding = this.binding(accountId, roomId)
    if (binding.active === false) return
    for (;;) {
      const pending = this.store.setting<Array<{ id?: string; seqs: number[];eventIds?:string[]; reason?: string }>>(key) ?? []
      if (!pending.length) break
      const item = pending.find(p=>p.eventIds?.length||binding.messengerApiVersion===1)
      if(!item)break
      if(item.eventIds?.length)this.result(await this.requestAs(accountId,'group-event-ack',roomId,{accountId:binding.memberId,eventIds:item.eventIds,reason:item.reason??'context_read'}))
      else {
        const first = Math.max(binding.baseSeq ?? 1, this.store.membership(accountId, roomId)?.fromSeq ?? 1)
        const seqs = item.seqs.filter(seq => seq >= first)
        if (seqs.length) this.result(await this.request('group-ack', roomId, { groupId: roomId, memberId: binding.memberId, readMode: 'explicit', upToSeq: 0, seqs, reason: item.reason ?? 'context_read' }))
      }
      this.store.transaction(() => {
        const current = this.store.setting<typeof pending>(key) ?? []
        const index=current.findIndex(p=>p.id===item.id);if(index>=0)current.splice(index,1)
        this.store.saveSetting(key, current)
      })
    }
  }
  async send(ctx: AccountContext, message: SendMessage): Promise<SendReceipt> {
    this.authority.assert(ctx, 'send', message.roomId)
    this.assertAccountOpen(ctx.accountId)
    if(message.files?.length)this.authority.assert(ctx,'files',message.roomId)
    if (message.quote !== undefined) message = { ...message, quote: parseMessageQuote(message.quote) }
    if (message.application !== undefined && !isMessagingApplication(message.application)) throw new Error('invalid_application')
    if (typeof message.text !== 'string' || (!message.text.trim() && !message.application && !message.attachments?.length && !message.files?.length) || message.text.length > GROUP_LIMITS.plaintextMaxChars || !message.opKey || message.opKey.length > 300) throw new Error('invalid_message')
    const id = `out_${hash([ctx.accountId, message.roomId, message.opKey])}`, inputDigest = this.controlIntents.has(message)?hash([message,this.controlIntents.get(message)]):hash(message), existing = this.store.getOutbox(id)
    if (existing && existing.inputDigest !== inputDigest) throw new Error('event_conflict')
    if (existing?.state === 'accepted') {try{await this.options.onMessageAccepted?.(ctx.accountId,message.roomId,existing.message.attachments??[],existing.message.ref)}catch{/* maintenance retries preserve the accepted receipt */}return existing.receipt as SendReceipt}
    const active = this.sending.get(id); if (active) return active
    const promise = this.dispatch(ctx, message, id, inputDigest, existing).catch(error=>{
      const reason=error instanceof Error?error.message:String(error)
      if(!/relay_timeout|control|authority_unavailable|authorization_required|key_unavailable|relay_pool_unavailable|owner_signing_pin_required/.test(reason))throw error
      const item=this.store.getOutbox(id)??this.store.enqueueOutbox({id,accountId:ctx.accountId,roomId:message.roomId,opKey:message.opKey,message:{ref:reference(message.roomId,{from:{memberId:this.binding(ctx.accountId,message.roomId).memberId,name:this.identity(ctx.accountId).account.name},opKey:message.opKey,seq:0}),roomId:message.roomId,timestamp:Date.now(),authorAccountId:ctx.accountId,text:message.text,...(message.quote?{quote:message.quote}:{}),application:message.application,attachments:message.attachments,opKey:message.opKey},state:'queued',createdAt:Date.now(),inputDigest,permitId:message.permitId})
      this.store.setOutboxState(id,item.state==='unknown'?'unknown':'queued',{error:reason})
      return{messageRef:item.message.ref,opKey:message.opKey,state:'local-pending' as const,error:reason}
    })
    this.sending.set(id, promise)
    try { return await promise } finally { this.sending.delete(id) }
  }
  private async dispatch(ctx: AccountContext, message: SendMessage, id: string, inputDigest: string, existing?: TransportOutbox): Promise<SendReceipt> {
    if (existing?.state === 'cancelled') throw new Error('send_cancelled')
    const account = this.identity(ctx.accountId).account
    await this.syncRoom(account.id, message.roomId)
    const binding = this.binding(account.id, message.roomId)
    if (binding.active === false) throw new Error('not_member')
    if (binding.messengerApiVersion !== 1) throw new Error('messenger_protocol_upgrade_required')
    if (binding.meta?.protocol === 2 && binding.meta.keyRotationRequired) throw new Error('key_rotation_required')
    const signedControl=this.store.setting<{state:SignedRoomState;controlIndex:number}>(`signed-room:${message.roomId}`)
    const certificate=signedControl?this.store.setting<DeviceAuthorization>(`device-authorization:${account.id}:${message.roomId}`):undefined
    if(signedControl&&!certificate)throw new Error('device_authorization_required')
    if(signedControl?.state.keyRotationRequired)throw new Error('key_rotation_required')
    let payload = existing?.wirePayload
    let item = existing
    if (!item||!payload) {
      const attachments = [...message.attachments ?? [], ...message.files?.length && this.options.prepareFiles ? await this.options.prepareFiles(account.id, message.roomId, message.files,message.opKey) : []]
      if (message.files?.length && !this.options.prepareFiles) throw new Error('attachments_unavailable')
      const controlIntent=this.controlIntents.get(message)
      const parsedMentions = !message.application && message.text
        ? extractGroupTextMentions(message.text, binding.members ?? [])
        : { memberIds: [], botIds: [], all: false }
      const mergedMentions = [...new Set([
        ...(message.mentions ?? []),
        ...parsedMentions.memberIds,
        ...(parsedMentions.all ? ['*'] : []),
      ])]
      const effectiveMentions = mergedMentions.length ? mergedMentions : undefined
      const ciphertext = this.crypto.sealPayload(this.key(message.roomId, signedControl?.state.keyEpoch??binding.meta?.keyEpoch), controlIntent?.payload??{ kind: 'text', text: message.text,sentAt:Date.now(), ...(message.quote ? { quote: message.quote } : {}), ...(message.application ? { application: message.application } : {}), ...(message.format ? { format: message.format } : {}), ...(attachments.length ? { attachments } : {}),...(message.replyTo?{replyTo:message.replyTo}:{}),...(effectiveMentions?{mentions:effectiveMentions}:{}) })
      let ref = reference(message.roomId, { from: { memberId: binding.memberId, name: account.name }, opKey: message.opKey, seq: 0 })
      payload = { ...(binding.meta?.protocol === 2 ? { protocol: 2, membershipEpoch: binding.meta.membershipEpoch, keyEpoch: binding.meta.keyEpoch, eventKind: 'bot_message' } : {}), memberId: binding.memberId, ...(controlIntent?.routes?.length?{targetMemberIds:controlIntent.routes}:{}),storageVersion: 1, messageClass: attachments.length ? 'attachment' : 'text', ct: ciphertext, opKey: message.opKey, readMode: 'explicit', ...(effectiveMentions ? { mentions: effectiveMentions.map(id => this.store.account(id)?.name ?? id) } : {}), ...(message.replyTo ? { replyTo: this.store.visibleMessage(account.id, message.replyTo)?.seq ?? Number(message.replyTo.split(':').at(-1)) } : {}) }
      this.store.transaction(()=>{
        if(signedControl&&certificate){const keys=this.store.setting<DeviceSecrets>(`device-keys:${account.id}`)!,chain=this.store.setting<{counter:number;digest:string}>(`device-chain:${account.id}`),lamport=(this.store.setting<number>(`lamport:${message.roomId}`)??0)+1,event=signMessagingEvent({version:1,roomId:message.roomId,authorAccountId:binding.memberId,authorDeviceId:keys.deviceId,opKey:message.opKey,membershipEpoch:signedControl.state.membershipEpoch,keyEpoch:signedControl.state.keyEpoch,controlVersion:signedControl.state.version,controlIndex:signedControl.controlIndex,lamportTs:lamport,deviceCounter:(chain?.counter??0)+1,previousEventDigest:chain?.digest??null,messageClass:attachments.length?'file':'text',routes:controlIntent?.routes??[],ciphertext,certificate},Buffer.from(keys.signingSecretKey,'base64'));ref=event.eventId;payload={event};this.store.saveSetting(`device-chain:${account.id}`,{counter:event.deviceCounter,digest:messagingEventDigest(event)});this.store.saveSetting(`lamport:${message.roomId}`,lamport)}
        const candidate:TransportOutbox={ id, accountId: account.id, roomId: message.roomId, opKey: message.opKey, message: { ref, roomId: message.roomId, timestamp: Date.now(), authorAccountId: account.id, text: message.text, ...(message.quote?{quote:message.quote}:{}), application: message.application, attachments, opKey: message.opKey }, state: 'queued', createdAt: Date.now(), inputDigest, wirePayload: payload, permitId: message.permitId }
        item=item?this.store.setOutboxState(id,'queued',{message:candidate.message,wirePayload:payload}):this.store.enqueueOutbox(candidate)
      })
    }
    if (message.permitId) this.checkPermit(message.permitId, account.id, message.roomId, inputDigest)
    this.authority.assert(ctx, 'send', message.roomId)
    this.store.setOutboxState(id, 'dispatching', { attempt: (item!.attempt ?? 0) + 1 })
    try {
      const signedEvent=(payload as {event?:SignedMessagingEvent})?.event
      if(signedControl&&!signedEvent)throw new Error('signed_outbox_reconciliation_required')
      const result = this.result(await this.request(signedEvent?'group-event-post':'group-post', message.roomId, payload)) as { seq?: number }
      const receipt: SendReceipt = { messageRef: item!.message.ref, opKey: message.opKey, state: 'accepted',...('seq'in result&&result.seq!==undefined?{seq:Number(result.seq)}:{}) }
      this.store.setOutboxState(id, 'accepted', { receipt })
      if(signedEvent)try{await this.ingestSigned(signedEvent)}catch{this.store.saveSetting(`signed-ingest-pending:${signedEvent.eventId}`,signedEvent)}
      try{await this.options.onMessageAccepted?.(account.id,message.roomId,item!.message.attachments??[],receipt.messageRef)}catch{this.store.saveSetting(`attachment-claim-pending:${id}`,{accountId:account.id,roomId:message.roomId,messageRef:receipt.messageRef,attachments:item!.message.attachments})}
      return receipt
    } catch (error) {
      const unknown = /relay_timeout|control|authority_unavailable|relay_pool_unavailable/.test(String(error)), receipt: SendReceipt = { messageRef: item!.message.ref, opKey: message.opKey, state: unknown ? 'local-pending' : 'failed', error: (error as Error).message }
      this.store.setOutboxState(id, unknown ? 'unknown' : 'failed', { error: receipt.error })
      return receipt
    }
  }
  grantPermit(id: string, input: { accountId: string; roomId: string; inputDigest: string; expiresAt: number }, guard?: () => void): void { this.store.saveSetting(`permit:${id}`, { ...input, revoked: false, requiresGuard: !!guard }); if (guard) this.permitGuards.set(id, guard) }
  revokePermit(id: string, options: { cancelQueued?: boolean } = {}): { inFlight: boolean } {
    const key = `permit:${id}`, permit = this.store.setting<Record<string, unknown>>(key)
    if (permit) this.store.saveSetting(key, { ...permit, revoked: true })
    this.permitGuards.delete(id)
    const items = this.store.outbox().filter(item => item.permitId === id)
    if (options.cancelQueued !== false) for (const item of items) if (item.state === 'queued') this.store.setOutboxState(item.id, 'cancelled')
    return { inFlight: items.some(item => ['dispatching', 'unknown', 'accepted'].includes(item.state)) }
  }
  private checkPermit(id: string, accountId: string, roomId: string, inputDigest: string): void {
    const permit = this.store.setting<{ accountId: string; roomId: string; inputDigest: string; expiresAt: number; revoked: boolean; requiresGuard?: boolean }>(`permit:${id}`)
    if (!permit || permit.revoked || permit.expiresAt <= Date.now() || permit.accountId !== accountId || permit.roomId !== roomId || permit.inputDigest !== inputDigest) throw new Error('send_not_permitted')
    if (permit.requiresGuard) { const guard = this.permitGuards.get(id); if (!guard) throw new Error('send_not_permitted'); guard() }
  }
  async *watch(ctx: AccountContext, after?: string): AsyncIterable<MessengerEvent> {
    let cursor = after
    while (!this.closed) {
      this.authority.assert(ctx, 'watch')
      const page = this.store.events(ctx.accountId, cursor, 200)
      for (const event of page.items) { this.authority.assert(ctx, 'watch'); cursor = event.cursor; if (!event.roomId || this.scoped(ctx, event.roomId)) yield event }
      if (page.cursor) continue
      await new Promise<void>(resolve => { const done = () => { clearTimeout(timer); this.listeners.delete(listener); resolve() }; const listener = () => done(); const timer = setTimeout(done, 1000); this.listeners.add(listener) })
    }
  }
  close(): void { if (this.closed) return; this.closed = true; for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('messenger_closed')) }; this.pending.clear();this.options.relayPool?.close(); this.store.close(); this.listeners.clear() }
}
