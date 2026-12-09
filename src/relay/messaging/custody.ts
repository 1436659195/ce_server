import { randomBytes } from 'node:crypto'
import type { GroupEnvelope, GroupResult } from '../../shared/group'
import { CustodyError, custodyIdentity, validateCustodyEnvelope, type CustodyAck, type CustodyCapabilities, type CustodyDeviceSession, type CustodyEnvelope, type CustodyMigrationManifest, type OfflineRoomState } from '../../shared/custody'
import { OfflineBufferLedger } from './offline-buffer'
import type { MessagingControl } from './control'
import { verifyDeviceAuthorization, verifyMessagingRequest, type DeviceAuthorization, type DeviceTrust, type MessagingRequestProof } from '../../shared/messaging-event'

interface Socket { send(data:string):void }
interface Connection { role:'cli'|'phone'|'guest';sid:string;connectionId:string;cid?:string;phoneId?:string;sessionDeviceId?:string }
export interface CustodyHistory extends CustodyMigrationManifest { envelopes:CustodyEnvelope[] }
interface Context {
  meta(socket:Socket):Connection|undefined
  deviceSocket(deviceId:string):Socket|undefined
  send(socket:Socket,envelope:GroupEnvelope):void
  history(ownerId:string,roomId:string,throughSeq?:number):CustodyHistory
  ownsRoom(ownerId:string,roomId:string):boolean
  onStored(ack:CustodyAck):void
  onPresence(ownerId:string):void
  isPublished(ownerId:string,roomId:string,eventId:string,digest:string):boolean|Promise<boolean>
  deviceTrust?(ownerId:string):Promise<DeviceTrust>
}
interface Waiter { resolve:()=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>;envelope:CustodyEnvelope;strictOnline?:boolean }

/** Owner-signed secondary sessions coexist with the original paired primary-device grant. */
export class RelayCustodyController {
  readonly ledger: OfflineBufferLedger
  private readonly grants = new Map<string,{phone:Socket;ownerId:string;deviceId:string}>()
  private readonly owners = new Map<Socket,Map<string,CustodyCapabilities>>()
  private readonly signedSessions = new Map<Socket,Map<string,DeviceAuthorization>>()
  private readonly challenges = new Map<Socket,{challenge:string;expiresAt:number}>()
  private readonly waits = new Map<string,Set<Waiter>>()
  private readonly forwards = new Map<string,{source:Socket;target:Socket;ownerId?:string;kind:'custody'|'vault';offset?:number;length?:number;reqId?:string;timer:ReturnType<typeof setTimeout>}>()
  private readonly bufferStates=new Map<string,{used:number;limit:20}>()
  private readonly internalReads=new Map<string,{ownerId:string;roomId:string;eventId:string;digest:string;target:Socket;resolve:(envelope:CustodyEnvelope)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>()
  private closed=false
  constructor(path:string,private readonly ctx:Context,private readonly ackTimeoutMs=2000,private readonly control?:MessagingControl) {
    this.ledger = new OfflineBufferLedger(path,{heartbeatTtlMs:90_000})
  }
  close():void {
    this.closed=true
    for (const waiters of this.waits.values()) for (const waiter of waiters) { clearTimeout(waiter.timer);waiter.reject(new CustodyError('custody_unavailable')) }
    this.waits.clear()
    for (const pending of this.forwards.values()) clearTimeout(pending.timer)
    this.forwards.clear();this.ledger.close()
    for(const pending of this.internalReads.values()){clearTimeout(pending.timer);pending.reject(new CustodyError('custody_unavailable'))}
    this.internalReads.clear()
  }
  private key(ownerId:string,roomId:string,eventId:string):string { return JSON.stringify([ownerId,roomId,eventId]) }
  private reply(socket:Socket,request:GroupEnvelope,data?:unknown,error?:unknown):void {
    const fault = error instanceof CustodyError ? {code:error.code,message:error.message} : error ? {code:'custody_unavailable',message:String(error)} : undefined
    const result:GroupResult = {reqId:request.reqId ?? '',ok:!fault,...(fault ? {error:fault} : {data})}
    this.ctx.send(socket,{op:'group-result',payload:result})
  }
  private async authDevice(socket:Socket,ownerId:string):Promise<CustodyDeviceSession> {
    const connection = this.ctx.meta(socket)
    if (!connection || connection.role !== 'cli' || !connection.cid || !this.owners.get(socket)?.has(ownerId)||!this.ledger.isAuthorized(ownerId,connection.cid)) throw new CustodyError('device_not_authorized')
    const certificate=this.signedSessions.get(socket)?.get(ownerId)
    if(certificate){
      let valid=false
      try{valid=!!this.ctx.deviceTrust&&verifyDeviceAuthorization(certificate,await this.ctx.deviceTrust(ownerId))}catch{}
      if(this.signedSessions.get(socket)?.get(ownerId)!==certificate)return this.authDevice(socket,ownerId)
      if(!valid){
        this.ledger.disconnect({ownerId,deviceId:connection.cid,sessionId:connection.connectionId})
        this.owners.get(socket)?.delete(ownerId);this.signedSessions.get(socket)?.delete(ownerId)
        this.ctx.onPresence(ownerId)
        throw new CustodyError('device_not_authorized')
      }
    }else if(this.ledger.requiresSigning(ownerId,connection.cid))throw new CustodyError('device_not_authorized')
    return {ownerId,deviceId:connection.cid,sessionId:connection.connectionId}
  }
  private async owner(socket:Socket,payload:{ownerId?:unknown}):Promise<string> {
    const connection = this.ctx.meta(socket)
    if (connection?.role === 'phone' && connection.phoneId) return connection.phoneId
    if (typeof payload.ownerId !== 'string') throw new CustodyError('custody_forbidden')
    await this.authDevice(socket,payload.ownerId)
    return payload.ownerId
  }
  status(ownerId:string,roomId:string):OfflineRoomState {
    const value = this.ledger.status(ownerId,roomId)
    return {used:this.control?(this.bufferStates.get(JSON.stringify([ownerId,roomId]))?.used??0):value.used,limit:20,allOffline:value.allOffline,storageReady:value.custodyReadyDeviceIds.length > 0,blobReady:value.blobReadyDeviceIds.length > 0}
  }
  get coordinated():boolean{return !!this.control}
  async refreshStatus(ownerId:string,roomId:string):Promise<void>{if(this.control)this.bufferStates.set(JSON.stringify([ownerId,roomId]),await this.control.status(ownerId,roomId))}
  private async pending(ownerId:string,roomId?:string):Promise<CustodyEnvelope[]> {
    const all=[...this.ledger.pending(ownerId,roomId),...(this.control?await this.control.pending(ownerId,roomId):[])]
    return [...new Map(all.map(envelope=>[this.key(envelope.ownerId,envelope.roomId,envelope.eventId),envelope])).values()]
  }
  private async acceptOffline(envelope:CustodyEnvelope):Promise<void>{
    if(this.control){const accepted=await this.control.accept(envelope.ownerId,envelope);this.bufferStates.set(JSON.stringify([envelope.ownerId,envelope.roomId]),accepted.offlineBuffer)}
    else this.ledger.accept(envelope.ownerId,envelope)
    this.ctx.onPresence(envelope.ownerId)
  }
  historySources(ownerId:string):string[] { return this.ledger.presence(ownerId).custodyReadyDeviceIds }
  hasReadyCustody(ownerId:string):boolean { return this.historySources(ownerId).length>0 }
  /** Used only after GroupRegistry has selected a member-visible event. Returned bytes never enter Relay state. */
  async readPublished(ownerId:string,roomId:string,eventId:string,digest:string):Promise<CustodyEnvelope> {
    for(const deviceId of this.historySources(ownerId)) {
      const target=this.ctx.deviceSocket(deviceId)
      if(!target)continue
      try{await this.authDevice(target,ownerId);return await new Promise<CustodyEnvelope>((resolve,reject)=>{
        const reqId=`history_${randomBytes(12).toString('hex')}`
        const timer=setTimeout(()=>{this.internalReads.delete(reqId);reject(new CustodyError('custody_unavailable'))},this.ackTimeoutMs)
        this.internalReads.set(reqId,{ownerId,roomId,eventId,digest,target,resolve,reject,timer})
        this.ctx.send(target,{op:'custody-get',reqId,payload:{ownerId,roomId,eventId}})
      })}catch{/* A missing/corrupt mirror may be retried on another owner-authorized device. */}
    }
    throw new CustodyError('custody_unavailable')
  }
  async notifyCommitted(ownerId:string,roomId:string,eventId:string,digest:string):Promise<void> {
    for(const deviceId of this.historySources(ownerId)){const target=this.ctx.deviceSocket(deviceId);if(target)try{await this.authDevice(target,ownerId);if(!this.closed)this.ctx.send(target,{op:'custody-commit',groupId:roomId,payload:{ownerId,roomId,eventId,digest}})}catch{/* revoked or replaced socket */}}
  }
  /** The signed authority has already durably committed this event in the shared control domain. */
  async publishAccepted(envelope:CustodyEnvelope):Promise<void> {
    if(this.closed)return
    for(const deviceId of this.historySources(envelope.ownerId).slice(0,2)){
      const target=this.ctx.deviceSocket(deviceId)
      if(target)try{await this.authDevice(target,envelope.ownerId);if(!this.closed)this.ctx.send(target,{op:'custody-put',groupId:envelope.roomId,payload:envelope})}catch{/* revoked or replaced socket */}
    }
    await this.notifyCommitted(envelope.ownerId,envelope.roomId,envelope.eventId,envelope.digest)
  }
  /** Renewal is bound to the current socket; old pongs cannot revive a superseded device session. */
  touch(socket:Socket):void {
    const connection = this.ctx.meta(socket)
    if (connection?.role !== 'cli' || !connection.cid) return
    for (const [ownerId,capabilities] of this.owners.get(socket) ?? []) {
      void this.authDevice(socket,ownerId).then(auth=>{if(!this.closed)this.ledger.heartbeat(auth,capabilities)}).catch(()=>{/* revoked or fenced */})
    }
  }
  onClose(socket:Socket):void {
    const connection = this.ctx.meta(socket)
    const owners = this.owners.get(socket)
    this.owners.delete(socket)
    this.signedSessions.delete(socket);this.challenges.delete(socket)
    if (connection?.cid && owners) for (const ownerId of owners.keys()) {
      this.ledger.disconnect({ownerId,deviceId:connection.cid,sessionId:connection.connectionId})
      this.ctx.onPresence(ownerId)
      for (const waiters of this.waits.values()) for (const waiter of [...waiters]) if (waiter.envelope.ownerId === ownerId) this.offlineFallback(waiter)
    }
    for (const [key,grant] of this.grants) if (grant.phone === socket) this.grants.delete(key)
    for (const [key,pending] of this.forwards) if (pending.source === socket || pending.target === socket) {
      clearTimeout(pending.timer);this.forwards.delete(key)
      if (pending.source !== socket) this.reply(pending.source,{op:'custody-get',reqId:pending.reqId},undefined,new CustodyError('custody_unavailable'))
    }
    for(const [key,pending] of this.internalReads)if(pending.target===socket){clearTimeout(pending.timer);this.internalReads.delete(key);pending.reject(new CustodyError('custody_unavailable'))}
  }
  private complete(envelope:CustodyEnvelope):void {
    const key = this.key(envelope.ownerId,envelope.roomId,envelope.eventId)
    const waiters = this.waits.get(key)
    this.waits.delete(key)
    for (const waiter of waiters ?? []) { clearTimeout(waiter.timer);waiter.resolve() }
  }
  private async offlineFallback(waiter:Waiter):Promise<void> {
    if(this.closed||waiter.strictOnline)return
    if (!this.ledger.presence(waiter.envelope.ownerId).allOffline) return
    try { await this.acceptOffline(waiter.envelope);this.complete(waiter.envelope) }
    catch (error) { this.removeWaiter(waiter);waiter.reject(error instanceof Error ? error : new Error(String(error))) }
  }
  private removeWaiter(waiter:Waiter):void {
    clearTimeout(waiter.timer)
    const key = this.key(waiter.envelope.ownerId,waiter.envelope.roomId,waiter.envelope.eventId)
    const waiters = this.waits.get(key);waiters?.delete(waiter)
    if (!waiters?.size) this.waits.delete(key)
  }
  async ensureDurable(envelope:CustodyEnvelope):Promise<void> {
    if(this.closed)throw new CustodyError('custody_unavailable')
    if(this.control&&await this.control.lookup(envelope.ownerId,envelope.roomId,envelope.eventId)){await this.acceptOffline(envelope);return}
    const state = this.ledger.messageState(envelope.ownerId,envelope.roomId,envelope.eventId)
    if (state === 'buffered' || state === 'released') return
    const presence = this.ledger.presence(envelope.ownerId)
    if (presence.allOffline) { await this.acceptOffline(envelope);return }
    if (!presence.custodyReadyDeviceIds.length) throw new CustodyError('storage_unavailable')
    this.ledger.stageOnline(envelope.ownerId,envelope)
    return this.waitForCustody(envelope,false)
  }
  /** Signed sends must never reserve quota before membership and signature checks commit together. */
  async ensureOnlineDurable(envelope:CustodyEnvelope):Promise<void> {
    if(this.closed)throw new CustodyError('custody_unavailable')
    const presence=this.ledger.presence(envelope.ownerId)
    if(presence.allOffline)throw new CustodyError(envelope.messageClass==='attachment'?'offline_files_unavailable':'custody_pending')
    if(!presence.custodyReadyDeviceIds.length)throw new CustodyError('storage_unavailable')
    this.ledger.stageOnline(envelope.ownerId,envelope)
    if(this.ledger.hasCustodyReceipt(envelope.ownerId,envelope.roomId,envelope.eventId,envelope.digest))return
    return this.waitForCustody(envelope,true)
  }
  private waitForCustody(envelope:CustodyEnvelope,strictOnline:boolean):Promise<void> {
    const presence=this.ledger.presence(envelope.ownerId)
    return new Promise<void>((resolve,reject) => {
      const waiter:Waiter = {resolve,reject,envelope,strictOnline,timer:setTimeout(async () => {
        await this.offlineFallback(waiter)
        if (this.waits.get(this.key(envelope.ownerId,envelope.roomId,envelope.eventId))?.has(waiter)) {
          this.removeWaiter(waiter);reject(new CustodyError('custody_pending','storage has not confirmed durable receipt'))
        }
      },this.ackTimeoutMs)}
      const key = this.key(envelope.ownerId,envelope.roomId,envelope.eventId)
      const waiters = this.waits.get(key) ?? new Set<Waiter>();waiters.add(waiter);this.waits.set(key,waiters)
      for (const deviceId of presence.custodyReadyDeviceIds.slice(0,2)) {
        const target = this.ctx.deviceSocket(deviceId)
        if (target) void this.authDevice(target,envelope.ownerId).then(()=>{if(!this.closed)this.ctx.send(target,{op:'custody-put',groupId:envelope.roomId,payload:envelope})}).catch(()=>{/* revoked or replaced socket */})
      }
    })
  }
  validateMigration(ownerId:string,roomId:string,request:{throughSeq:number;inventoryDigest:string;deviceId:string}):CustodyHistory {
    const history = this.ctx.history(ownerId,roomId)
    if (!request || request.throughSeq !== history.throughSeq || request.inventoryDigest !== history.inventoryDigest || !this.ledger.isAuthorized(ownerId,request.deviceId)
      || history.envelopes.some(envelope => !this.ledger.hasCustodyReceipt(ownerId,roomId,envelope.eventId,envelope.digest,request.deviceId))) throw new CustodyError('storage_migration_required')
    return history
  }
  handle(socket:Socket,request:GroupEnvelope):boolean {
    if (!request.op.startsWith('custody-')&&request.op!=='vault-read'&&request.op!=='vault-response') return false
    if(this.closed)return true
    void this.operation(socket,request).catch(error=>{if(!this.closed)this.reply(socket,request,undefined,error)})
    return true
  }
  private async operation(socket:Socket,request:GroupEnvelope):Promise<void> {
    const connection = this.ctx.meta(socket)
    if (!connection) throw new CustodyError('custody_forbidden')
    const payload = (request.payload ?? {}) as Record<string,unknown>
    if(request.op==='vault-read') {
      if(connection.role==='guest'||!custodyIdentity(payload.deviceId)||typeof payload.token!=='string'||!payload.token||payload.token.length>4096
        ||!Number.isSafeInteger(payload.offset)||Number(payload.offset)<0||!Number.isSafeInteger(payload.length)||Number(payload.length)<1||Number(payload.length)>262144)throw new CustodyError('invalid_blob_read')
      if([...this.forwards.values()].filter(item=>item.source===socket).length>=8||this.forwards.size>=1000)throw new CustodyError('rate_limited')
      const target=this.ctx.deviceSocket(payload.deviceId)
      if(!target)throw new CustodyError('blob_unavailable')
      // Routing uses the public capability body only to select an authenticated host.
      // The host still verifies its HMAC before releasing any ciphertext bytes.
      let ownerId:string
      try{
        const grant=JSON.parse(Buffer.from(payload.token.split('.')[0]!,'base64url').toString())
        if(grant.v!==1||grant.deviceId!==payload.deviceId||!custodyIdentity(grant.ownerId)||grant.expiresAt<=Date.now()||!Array.isArray(grant.actions)||!grant.actions.includes('read'))throw new Error('invalid_capability')
        ownerId=grant.ownerId
        await this.authDevice(target,ownerId)
      }catch{throw new CustodyError('blob_unavailable')}
      const relayReqId=`vault_${randomBytes(12).toString('hex')}`
      const timer=setTimeout(()=>{this.forwards.delete(relayReqId);this.reply(socket,request,undefined,new CustodyError('blob_unavailable'))},this.ackTimeoutMs)
      this.forwards.set(relayReqId,{source:socket,target,ownerId,kind:'vault',offset:Number(payload.offset),length:Number(payload.length),reqId:request.reqId,timer})
      this.ctx.send(target,{op:'vault-read',reqId:relayReqId,payload:{deviceId:payload.deviceId,token:payload.token,offset:payload.offset,length:payload.length}});return
    }
    if(request.op==='vault-response') {
      const pending=this.forwards.get(request.reqId??'')
      if(!pending||pending.kind!=='vault'||pending.target!==socket||connection.role!=='cli')throw new CustodyError('custody_forbidden')
      await this.authDevice(socket,pending.ownerId!)
      this.forwards.delete(request.reqId!);clearTimeout(pending.timer)
      if(payload.ok!==true){this.reply(pending.source,{...request,reqId:pending.reqId},undefined,new CustodyError('blob_unavailable',String(payload.error??'host refused read')));return}
      const data=payload.data as {data?:unknown;offset?:unknown}|undefined
      if(!data||data.offset!==pending.offset||typeof data.data!=='string'||data.data.length>Math.ceil(pending.length!/3)*4
        ||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.data)||Buffer.from(data.data,'base64').length>pending.length!) {
        this.reply(pending.source,{...request,reqId:pending.reqId},undefined,new CustodyError('invalid_blob_read'));return
      }
      this.reply(pending.source,{...request,reqId:pending.reqId},{data:data.data,offset:data.offset});return
    }
    if (request.op === 'custody-authorize') {
      if (connection.role !== 'phone' || !connection.phoneId || !connection.sessionDeviceId || payload.v !== 1) throw new CustodyError('custody_forbidden')
      this.grants.set(JSON.stringify([connection.sid,connection.phoneId]),{phone:socket,ownerId:connection.phoneId,deviceId:connection.sessionDeviceId})
      this.reply(socket,request,{authorized:true,ownerId:connection.phoneId,deviceId:connection.sessionDeviceId,custodyVersion:1})
      const target = this.ctx.deviceSocket(connection.sessionDeviceId)
      if (target) this.ctx.send(target,{op:'custody-authorize',payload:{authorized:true,ownerId:connection.phoneId,custodyVersion:1}})
      return
    }
    if(request.op==='custody-device-challenge'){
      if(connection.role!=='cli'||!connection.cid)throw new CustodyError('custody_forbidden')
      const challenge={challenge:randomBytes(32).toString('base64'),expiresAt:Date.now()+60_000}
      this.challenges.set(socket,challenge)
      this.reply(socket,request,{...challenge,deviceId:connection.cid});return
    }
    if (request.op === 'custody-device-hello' || request.op === 'custody-heartbeat') {
      if (connection.role !== 'cli' || !connection.cid || !custodyIdentity(payload.ownerId)) throw new CustodyError('custody_forbidden')
      const ownerId = payload.ownerId
      const proof=payload.requestAuth as MessagingRequestProof|undefined
      if(proof){
        const challenge=this.challenges.get(socket)
        let valid=false
        try{valid=request.op==='custody-device-hello'&&payload.deviceId===connection.cid&&!!challenge&&challenge.expiresAt>Date.now()&&payload.challenge===challenge.challenge&&proof.certificate.ownerId===ownerId&&!!this.ctx.deviceTrust&&verifyMessagingRequest(request.op,request.groupId,payload,await this.ctx.deviceTrust(ownerId))}catch{}
        if(!valid)throw new CustodyError('owner_authorization_required')
        this.ledger.registerDevice(ownerId,connection.cid,true)
        const certificates=this.signedSessions.get(socket)??new Map<string,DeviceAuthorization>();certificates.set(ownerId,proof.certificate);this.signedSessions.set(socket,certificates)
      }else if(this.ledger.requiresSigning(ownerId,connection.cid)){
        if(request.op!=='custody-heartbeat')throw new CustodyError('owner_authorization_required')
        await this.authDevice(socket,ownerId)
      }else if (!this.owners.get(socket)?.has(ownerId)) {
        const grant = this.grants.get(JSON.stringify([connection.sid,ownerId]))
        if (!grant || grant.deviceId !== connection.cid || this.ctx.meta(grant.phone)?.sid !== connection.sid) throw new CustodyError('owner_authorization_required')
        this.ledger.registerDevice(ownerId,connection.cid)
      }
      const caps = {custodyReady:payload.custodyReady,blobReady:payload.blobReady,capacityBytes:payload.capacityBytes} as CustodyCapabilities
      const owners = this.owners.get(socket) ?? new Map<string,CustodyCapabilities>()
      const auth = {ownerId,deviceId:connection.cid,sessionId:connection.connectionId}
      if (!owners.has(ownerId)) this.ledger.connectDevice(auth)
      this.ledger.heartbeat(auth,caps);owners.set(ownerId,caps);this.owners.set(socket,owners)
      this.reply(socket,request,{registered:true,deviceId:connection.cid,custodyVersion:1})
      this.ctx.onPresence(ownerId)
      if (caps.custodyReady) for (const envelope of await this.pending(ownerId)) this.ctx.send(socket,{op:'custody-put',groupId:envelope.roomId,payload:envelope})
      return
    }
    if (request.op === 'custody-response') {
      const internal=this.internalReads.get(request.reqId??'')
      if(internal) {
        if(internal.target!==socket)throw new CustodyError('custody_forbidden')
        await this.authDevice(socket,internal.ownerId)
        this.internalReads.delete(request.reqId!);clearTimeout(internal.timer)
        try{
          const data=payload.data as CustodyEnvelope|{envelope?:CustodyEnvelope}|undefined
          const envelope=data&&'envelope' in data?data.envelope:data as CustodyEnvelope|undefined
          if(payload.ok!==true||envelope?.ownerId!==internal.ownerId||envelope.roomId!==internal.roomId||envelope.eventId!==internal.eventId||envelope.digest!==internal.digest)throw new CustodyError('custody_unavailable')
          validateCustodyEnvelope(envelope,64*1024);internal.resolve(envelope)
        }catch(error){internal.reject(error instanceof Error?error:new CustodyError('custody_unavailable'))}
        return
      }
      const pending = this.forwards.get(request.reqId ?? '')
      if (!pending || pending.kind!=='custody'||pending.target !== socket) throw new CustodyError('custody_forbidden')
      await this.authDevice(socket,pending.ownerId!)
      this.forwards.delete(request.reqId!);clearTimeout(pending.timer)
      this.reply(pending.source,{...request,reqId:pending.reqId},payload.data,payload.ok === false ? new CustodyError('custody_unavailable',String(payload.error ?? 'storage error')) : undefined)
      return
    }
    const ownerId = await this.owner(socket,payload)
    if (request.op === 'custody-pending') {
      await this.authDevice(socket,ownerId)
      this.reply(socket,request,{envelopes:await this.pending(ownerId,typeof payload.roomId === 'string' ? payload.roomId : undefined)});return
    }
    if(request.op==='custody-publication-status') {
      await this.authDevice(socket,ownerId)
      if(!Array.isArray(payload.items)||payload.items.length>500)throw new CustodyError('invalid_inventory_cursor')
      const items=await Promise.all(payload.items.map(async item=>{
        if(!item||typeof item!=='object'||!custodyIdentity(item.roomId)||!custodyIdentity(item.eventId)||typeof item.digest!=='string')throw new CustodyError('invalid_inventory_cursor')
        return {...item,published:await this.ctx.isPublished(ownerId,item.roomId,item.eventId,item.digest)}
      }))
      this.reply(socket,request,{items});return
    }
    if (request.op === 'custody-ack') {
      const auth = await this.authDevice(socket,ownerId), ack = payload as unknown as CustodyAck
      const coordinated=this.control?await this.control.lookup(ownerId,ack.roomId,ack.eventId):undefined
      if(coordinated){
        this.ledger.recordCustodyReceipts(auth,[ack],new Map([[ack.eventId,coordinated.digest]]))
        this.bufferStates.set(JSON.stringify([ownerId,ack.roomId]),await this.control!.ackCustody(ownerId,ack))
      }
      else if (this.ledger.messageState(ownerId,ack.roomId,ack.eventId)) this.ledger.ackCustody(auth,ack)
      else if(!this.ledger.hasCustodyReceipt(ownerId,ack.roomId,ack.eventId,ack.digest,auth.deviceId)) {
        const history = this.ctx.history(ownerId,ack.roomId)
        const expected = history.envelopes.find(envelope => envelope.eventId === ack.eventId)
        if (!expected) throw new CustodyError('custody_not_found')
        this.ledger.recordCustodyReceipts(auth,[ack],new Map([[expected.eventId,expected.digest]]))
      }
      this.complete({ownerId,roomId:ack.roomId,eventId:ack.eventId} as CustodyEnvelope)
      this.ctx.onStored(ack);this.ctx.onPresence(ownerId)
      this.reply(socket,request,{offlineBuffer:this.status(ownerId,ack.roomId)});return
    }
    if (request.op === 'custody-migrate' || request.op === 'custody-migration-ack') {
      const auth = await this.authDevice(socket,ownerId)
      const roomId = String(payload.roomId ?? '')
      const history = this.ctx.history(ownerId,roomId,typeof payload.throughSeq === 'number' ? payload.throughSeq : undefined)
      if (request.op === 'custody-migrate') {
        const after = payload.afterSeq === undefined ? 0 : payload.afterSeq, limit = payload.limit === undefined ? 100 : payload.limit
        if (!Number.isSafeInteger(after) || Number(after) < 0 || !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 500) throw new CustodyError('invalid_inventory_cursor')
        const remaining = history.envelopes.filter(envelope => Number((envelope.metadata?.message as {seq?:number})?.seq) > Number(after))
        const page = remaining.slice(0,Number(limit))
        this.reply(socket,request,{...history,envelopes:page,nextAfterSeq:page.length ? Number((page.at(-1)!.metadata?.message as {seq:number}).seq) : Number(after),hasMore:remaining.length > page.length});return
      }
      if (payload.inventoryDigest !== history.inventoryDigest || !Array.isArray(payload.receipts) || payload.receipts.length > 500) throw new CustodyError('storage_migration_required')
      const receipts = payload.receipts.map(item => ({...item,ownerId,deviceId:auth.deviceId,roomId})) as CustodyAck[]
      this.ledger.recordCustodyReceipts(auth,receipts,new Map(history.envelopes.map(envelope => [envelope.eventId,envelope.digest])))
      const complete = history.envelopes.every(envelope => this.ledger.hasCustodyReceipt(ownerId,roomId,envelope.eventId,envelope.digest,auth.deviceId))
      this.reply(socket,request,{complete,deviceId:auth.deviceId,throughSeq:history.throughSeq,inventoryDigest:history.inventoryDigest,count:history.count});return
    }
    if (request.op === 'custody-get' || request.op === 'custody-inventory') {
      const roomId = typeof payload.roomId === 'string' ? payload.roomId : undefined
      if (roomId && !this.ctx.ownsRoom(ownerId,roomId)) {
        const room=await this.control?.room(roomId)
        if(!room||room.ownerId!==ownerId&&!Object.values(room.memberOwners??{}).includes(ownerId))throw new CustodyError('custody_forbidden')
      }
      const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : this.historySources(ownerId).find(id => id !== connection.cid)
      if (!deviceId || !this.ledger.isAuthorized(ownerId,deviceId)) throw new CustodyError('custody_unavailable')
      const target = this.ctx.deviceSocket(deviceId)
      if (!target) throw new CustodyError('custody_unavailable')
      await this.authDevice(target,ownerId)
      const relayReqId = `custody_${randomBytes(12).toString('hex')}`
      const timer = setTimeout(() => { this.forwards.delete(relayReqId);this.reply(socket,request,undefined,new CustodyError('custody_unavailable')) },this.ackTimeoutMs)
      this.forwards.set(relayReqId,{source:socket,target,ownerId,kind:'custody',reqId:request.reqId,timer})
      this.ctx.send(target,{op:request.op,reqId:relayReqId,payload:{...payload,ownerId}});return
    }
    throw new CustodyError('custody_forbidden','relay-only or unknown custody operation')
  }
}
