import { createHash } from 'node:crypto'
import type { LegacyAlias, MessagingMessage, MigrationCheckpoint } from '../../shared/messaging'
import { MessengerStore } from './store'
export interface LegacyMessageImport { accountId: string; sourceSystem: string; legacyId: string; aliases?: LegacyAlias[]; message: MessagingMessage; published?: boolean; origin?: 'inbox' | 'router' | 'worker'; state?: string }
/** Caller supplies a consistent source snapshot and follows it with ordered deltas. No Runtime database mutations. */
export class MessengerHistoryMigration {
  constructor(private readonly store: MessengerStore, readonly id: string, private readonly now: () => number = Date.now) {}
  checkpoint(): MigrationCheckpoint | undefined { return this.store.migrationCheckpoint(this.id) }
  importBatch(records: LegacyMessageImport[], cursor?: string): MigrationCheckpoint {
    return this.store.transaction(() => {
      let count=this.checkpoint()?.count??0
      let previousDigest=this.checkpoint()?.digest??''
      for(const record of records){
        if(record.published===false||record.origin==='worker'||record.origin==='router'&&record.state!==undefined&&record.state!=='sent')continue
        const alias={sourceSystem:record.sourceSystem,accountId:record.accountId,roomId:record.message.roomId,legacyId:record.legacyId}
        const existing=this.store.resolveAlias(alias)
        if(existing&&existing!==record.message.ref)throw new Error('alias_conflict')
        const authoritative=this.store.message(record.message.ref)
        this.store.putMessage(authoritative??{...record.message,legacy:true},{accountIds:[record.accountId],aliases:[alias,...record.aliases??[]]})
        if(!existing){count++;previousDigest=createHash('sha256').update(previousDigest).update(JSON.stringify([record.accountId,record.message.roomId,record.message.ref])).digest('hex')}
      }
      const checkpoint:MigrationCheckpoint={id:this.id,version:1,cursor,count,digest:previousDigest,unresolvedAliases:0,updatedAt:this.now()}
      this.store.saveMigrationCheckpoint(checkpoint);return checkpoint
    })
  }
}
