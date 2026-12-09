import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import type { GroupCollaborationCard, GroupCollaborationPayload, GroupCollaborationReceipt, GroupPlanningState, GroupSource, LiveAgentCard } from '../../shared/group-collaboration'

export interface GroupCreationIntent {
  roomId: string; cardId: string; ownerId: string; membershipEpoch: number
  coordinatorBotId: string; coordinatorMemberId: string; source: GroupSource
}
export interface GroupBoardOutbox {
  id: string; botId: string; roomId: string; opKey: string; payload: GroupCollaborationPayload
  createdAt: number; attempts: number; error?: string; retryAt?: number
}
export interface GroupLocalExecution {
  id: string; roomId: string; cardId: string; itemId: string; botId: string; goalEpoch: number; claimEpoch: number
  phase?: 'review'
  state: 'starting' | 'started' | 'stopping' | 'stopped'; taskId?: string; lastHeartbeat?: number; resultDigest?: string
  exited?: boolean; unknown?: boolean; error?: string
  attempts?: number; retryAt?: number; lastStatusDigest?: string
}
export interface GroupPlanningAttempt extends GroupPlanningState {
  roomId: string; cardId: string; ownerId: string; ownerMemberId: string; membershipEpoch: number
  coordinatorBotId: string; coordinatorMemberId: string; origin: 'create' | 'steer'; originOpId: string
  rootSource: GroupSource; source: GroupSource; sourceRefs: string[]; goalDigest: string
  goal: string; acceptance: string[]; constraints: string[]; retryOf?: string
  createdAt: number; startedAt?: number; finishedAt?: number
}
interface Operation { id: string; digest: string; receipt: GroupCollaborationReceipt; planningDigest?: string }
type Table = 'group_boards' | 'group_board_intents' | 'group_board_agents' | 'group_board_operations' | 'group_board_outbox' | 'group_board_executions' | 'group_board_settings'
const key = (...parts: string[]) => JSON.stringify(parts)
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,canonical(v)])):value
export const groupDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')

/** Application state shares Runtime's transaction boundary, never the IM database. */
export class GroupCollaborationStore {
  constructor(private readonly db: Database) {
    for (const table of ['group_boards','group_board_intents','group_board_agents','group_board_operations','group_board_outbox','group_board_executions','group_board_settings'] as Table[])
      db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)))`)
  }
  transaction<T>(fn: () => T): T { return this.db.transaction(fn).immediate() }
  private read<T>(table: Table, id: string): T | undefined {
    const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as {body:string} | null
    return row ? JSON.parse(row.body) as T : undefined
  }
  private put(table: Table, id: string, value: unknown): void { this.db.query(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(id, JSON.stringify(value)) }
  private all<T>(table: Table): T[] { return (this.db.query(`SELECT body FROM ${table} ORDER BY rowid`).all() as Array<{body:string}>).map(row => JSON.parse(row.body) as T) }
  get(roomId: string, cardId: string): GroupCollaborationCard | undefined { return this.read('group_boards', key(roomId,cardId)) }
  cards(roomId?: string): GroupCollaborationCard[] { return this.all<GroupCollaborationCard>('group_boards').filter(card=>!roomId||card.roomId===roomId) }
  commit(card: GroupCollaborationCard, expectedRevision: number): void {
    this.transaction(()=>{
      const previous=this.get(card.roomId,card.id)
      if((previous?.revision??0)!==expectedRevision || card.revision!==expectedRevision+1)throw new Error('revision_conflict')
      this.put('group_boards',key(card.roomId,card.id),card)
    })
  }
  applySnapshot(card: GroupCollaborationCard): boolean {
    const old=this.get(card.roomId,card.id)
    if(old&&old.revision>=card.revision)return false
    this.put('group_boards',key(card.roomId,card.id),card);return true
  }
  intent(roomId: string, cardId: string): GroupCreationIntent | undefined { return this.read('group_board_intents',key(roomId,cardId)) }
  saveIntent(intent: GroupCreationIntent): void {
    this.transaction(()=>{
      const old=this.intent(intent.roomId,intent.cardId)
      if(old&&(old.coordinatorBotId!==intent.coordinatorBotId||old.coordinatorMemberId!==intent.coordinatorMemberId||old.ownerId!==intent.ownerId||old.membershipEpoch!==intent.membershipEpoch||old.source.messageRef!==intent.source.messageRef))throw new Error('coordinator_conflict')
      if(!old)this.put('group_board_intents',key(intent.roomId,intent.cardId),intent)
    })
  }
  intents(roomId?:string): GroupCreationIntent[] { return this.all<GroupCreationIntent>('group_board_intents').filter(v=>!roomId||v.roomId===roomId) }
  agent(roomId:string,botId:string):LiveAgentCard|undefined{return this.read<{roomId:string;card:LiveAgentCard}>('group_board_agents',key(roomId,botId))?.card}
  agentCards(roomId:string):LiveAgentCard[]{return this.all<{roomId:string;card:LiveAgentCard}>('group_board_agents').filter(v=>v.roomId===roomId).map(v=>v.card)}
  saveAgent(roomId:string,card:LiveAgentCard):void {
    const old=this.agent(roomId,card.botId)
    if(old&&old.revision>card.revision)return
    if(old&&old.revision===card.revision&&groupDigest(old)!==groupDigest(card))throw new Error('agent_revision_conflict')
    this.put('group_board_agents',key(roomId,card.botId),{roomId,card})
  }
  operation(roomId:string,cardId:string,memberId:string,opId:string):Operation|undefined {return this.read('group_board_operations',key(roomId,cardId,memberId,opId))}
  saveOperation(roomId:string,cardId:string,memberId:string,opId:string,digest:string,receipt:GroupCollaborationReceipt,planningDigest?:string):void {
    const id=key(roomId,cardId,memberId,opId),old=this.read<Operation>('group_board_operations',id)
    if(old&&old.digest!==digest)throw new Error('operation_conflict')
    this.put('group_board_operations',id,{id,digest,receipt,...(planningDigest?{planningDigest}:{})})
  }
  enqueue(record:GroupBoardOutbox):void{
    const old=this.read<GroupBoardOutbox>('group_board_outbox',record.id)
    if(old&&groupDigest(old.payload)!==groupDigest(record.payload))throw new Error('outbox_conflict')
    if(!old)this.put('group_board_outbox',record.id,record)
  }
  pending():GroupBoardOutbox[]{return this.all('group_board_outbox')}
  sent(id:string):void{this.db.query('DELETE FROM group_board_outbox WHERE id=?').run(id)}
  failed(id:string,error:string,retryAt?:number):void{const old=this.read<GroupBoardOutbox>('group_board_outbox',id);if(old)this.put('group_board_outbox',id,{...old,attempts:old.attempts+1,error,retryAt})}
  executionId(roomId:string,cardId:string,itemId:string,botId:string,goalEpoch:number,claimEpoch:number,phase?:'review'):string{return phase?key(roomId,cardId,itemId,botId,String(goalEpoch),String(claimEpoch),phase):key(roomId,cardId,itemId,botId,String(goalEpoch),String(claimEpoch))}
  execution(id:string):GroupLocalExecution|undefined{return this.read('group_board_executions',id)}
  executions():GroupLocalExecution[]{return this.all('group_board_executions')}
  saveExecution(value:GroupLocalExecution):void{this.put('group_board_executions',value.id,value)}
  planningAttempt(roomId:string,cardId:string):GroupPlanningAttempt|undefined{return this.setting(`planning-attempt:${roomId}:${cardId}`)}
  savePlanningAttempt(attempt:GroupPlanningAttempt):void{this.saveSetting(`planning-attempt:${attempt.roomId}:${attempt.cardId}`,attempt)}
  claimPlanningSuccessor(roomId:string,cardId:string,memberId:string,retryOf:string,opId:string):void{
    const id=`planning-retry:${groupDigest([roomId,cardId,memberId,retryOf])}`,old=this.setting<string>(id)
    if(old&&old!==opId)throw new Error('planning_retry_superseded')
    this.saveSetting(id,opId)
  }
  setting<T>(id:string):T|undefined{return this.read('group_board_settings',id)}
  saveSetting(id:string,value:unknown):void{this.put('group_board_settings',id,value)}
  removeSetting(id:string):void{this.db.query('DELETE FROM group_board_settings WHERE id=?').run(id)}
  settings<T>(prefix:string):Array<{id:string;value:T}>{return (this.db.query('SELECT id,body FROM group_board_settings WHERE substr(id,1,?)=?').all(prefix.length,prefix) as Array<{id:string;body:string}>).map(row=>({id:row.id,value:JSON.parse(row.body) as T}))}
  purgeBot(botId:string):void{
    for(const row of this.db.query('SELECT id,body FROM group_board_agents').all() as Array<{id:string;body:string}>)if((JSON.parse(row.body) as {card:LiveAgentCard}).card.botId===botId)this.db.query('DELETE FROM group_board_agents WHERE id=?').run(row.id)
    for(const record of this.pending())if(record.botId===botId)this.sent(record.id)
  }
}
