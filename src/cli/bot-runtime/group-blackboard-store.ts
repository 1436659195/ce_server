import type { Database } from 'bun:sqlite'
import type { GroupActivityEntry, GroupActivityEvent, GroupAnnouncementEvent, GroupAnnouncementView, GroupChatPayload } from '../../shared/group-blackboard'
import type { GroupCollaborationDelivery } from '../../shared/group-collaboration'
import { groupDigest } from './group-collaboration-store'

export interface GroupChatOutbox { id: string; botId: string; roomId: string; opKey: string; payload: GroupChatPayload }
interface ActivityRecord { payload: GroupActivityEvent; messageRef: string }
interface DeferredActivity { botId:string; payload:GroupActivityEvent; delivery:GroupCollaborationDelivery }
const key = (...parts: unknown[]) => JSON.stringify(parts)

/** Informational group state is separate from historical automatic collaboration cards. */
export class GroupBlackboardStore {
  constructor(private readonly db: Database) {
    for (const table of ['group_chat_activities','group_chat_announcements','group_chat_outbox','group_chat_revocations','group_chat_incoming'])
      db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)))`)
  }
  private all<T>(table: string): T[] { return (this.db.query(`SELECT body FROM ${table} ORDER BY rowid`).all() as Array<{body:string}>).map(row => JSON.parse(row.body) as T) }
  private get<T>(table: string, id: string): T | undefined { const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as {body:string}|null; return row ? JSON.parse(row.body) as T : undefined }
  private put(table: string, id: string, value: unknown): void { this.db.query(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(id,JSON.stringify(value)) }
  revoked(roomId: string, messageRef: string): boolean { return !!this.get('group_chat_revocations',key(roomId,messageRef)) }
  revoke(roomId: string, messageRef: string): void { this.put('group_chat_revocations',key(roomId,messageRef),{roomId,messageRef}) }
  applyActivity(payload: GroupActivityEvent, delivery: GroupCollaborationDelivery): boolean {
    const entry=payload.entry, id=key(payload.roomId,payload.membershipEpoch,entry.memberId,entry.botId,entry.taskId,entry.revision), old=this.get<ActivityRecord>('group_chat_activities',id)
    if(old && (groupDigest(old.payload)!==groupDigest(payload)||old.messageRef!==delivery.messageRef))throw new Error('group_activity_revision_conflict')
    if(old)return false
    this.put('group_chat_activities',id,{payload,messageRef:delivery.messageRef});return true
  }
  activities(roomId: string, epoch?: number): GroupActivityEntry[] {
    const latest=new Map<string,ActivityRecord>()
    for(const record of this.all<ActivityRecord>('group_chat_activities')){
      const {payload}=record,entry=payload.entry
      if(payload.roomId!==roomId||epoch!==undefined&&payload.membershipEpoch!==epoch)continue
      const id=key(payload.membershipEpoch,entry.botId,entry.memberId,entry.taskId),previous=latest.get(id)
      // A revoked latest update does not resurrect stale task state.
      if(!previous||previous.payload.entry.revision<entry.revision)latest.set(id,record)
    }
    return [...latest.values()].filter(({payload,messageRef})=>![messageRef,payload.entry.sourceMessageRef,payload.entry.questionMessageRef,payload.entry.resultMessageRef].some(ref=>!!ref&&this.revoked(roomId,ref))).map(record=>structuredClone(record.payload.entry))
  }
  activityMessageRef(roomId:string,epoch:number,entry:GroupActivityEntry):string|undefined{return this.get<ActivityRecord>('group_chat_activities',key(roomId,epoch,entry.memberId,entry.botId,entry.taskId,entry.revision))?.messageRef}
  defer(botId:string,payload:GroupActivityEvent,delivery:GroupCollaborationDelivery):void{this.put('group_chat_incoming',key(botId,delivery.messageRef),{botId,payload,delivery})}
  deferred(botId:string):DeferredActivity[]{return this.all<DeferredActivity>('group_chat_incoming').filter(record=>record.botId===botId)}
  discardDeferred(botId:string,messageRef:string):void{this.db.query('DELETE FROM group_chat_incoming WHERE id=?').run(key(botId,messageRef))}
  activityRevision(roomId:string,epoch:number,botId:string,taskId:string):number {
    return Math.max(0,...this.all<ActivityRecord>('group_chat_activities').filter(r=>r.payload.roomId===roomId&&r.payload.membershipEpoch===epoch&&r.payload.entry.botId===botId&&r.payload.entry.taskId===taskId).map(r=>r.payload.entry.revision),...this.pending(botId).filter(r=>r.roomId===roomId&&r.payload.type==='activity'&&r.payload.membershipEpoch===epoch&&r.payload.entry.taskId===taskId).map(r=>r.payload.type==='activity'?r.payload.entry.revision:0))
  }
  applyAnnouncement(payload:GroupAnnouncementEvent,delivery:GroupCollaborationDelivery):boolean {
    const old=this.all<GroupAnnouncementView>('group_chat_announcements').find(record=>record.roomId===payload.roomId&&record.membershipEpoch===payload.membershipEpoch&&record.revision===payload.revision)
    const record:GroupAnnouncementView={...payload,messageRef:delivery.messageRef,authorMemberId:delivery.actor.memberId,createdAt:delivery.createdAt}
    if(old&&(old.messageRef!==record.messageRef||groupDigest(old)!==groupDigest(record)))throw new Error('group_announcement_revision_conflict')
    if(old)return false
    this.put('group_chat_announcements',record.messageRef,record);return true
  }
  announcement(roomId:string,epoch?:number):GroupAnnouncementView|undefined {
    const records=this.all<GroupAnnouncementView>('group_chat_announcements').filter(r=>r.roomId===roomId&&(epoch===undefined||r.membershipEpoch===epoch))
    const byRef=new Map(records.map(record=>[record.messageRef,record]))
    const linked=(record:GroupAnnouncementView):boolean=>{let cursor=record;const seen=new Set<string>();while(cursor.revision>1){if(seen.has(cursor.messageRef)||!cursor.previousMessageRef)return false;seen.add(cursor.messageRef);const previous=byRef.get(cursor.previousMessageRef);if(!previous||previous.membershipEpoch!==cursor.membershipEpoch||previous.revision!==cursor.revision-1)return false;cursor=previous}return !cursor.previousMessageRef}
    return records.filter(r=>!this.revoked(roomId,r.messageRef)&&linked(r)).sort((a,b)=>b.membershipEpoch-a.membershipEpoch||b.revision-a.revision)[0]
  }
  enqueue(record:GroupChatOutbox):void {
    const old=this.get<GroupChatOutbox>('group_chat_outbox',record.id)
    if(old&&groupDigest(old)!==groupDigest(record))throw new Error('group_chat_outbox_conflict')
    if(!old)this.put('group_chat_outbox',record.id,record)
  }
  pending(botId?:string):GroupChatOutbox[]{return this.all<GroupChatOutbox>('group_chat_outbox').filter(record=>!botId||record.botId===botId)}
  sent(id:string):void{this.db.query('DELETE FROM group_chat_outbox WHERE id=?').run(id)}
  purgeBot(botId:string):void{for(const record of this.pending(botId))this.sent(record.id);for(const record of this.deferred(botId))this.discardDeferred(botId,record.delivery.messageRef)}
}
