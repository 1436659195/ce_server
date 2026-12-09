import type { MessagePage, Page, ReadQuery, SearchHit, SearchQuery } from '../../shared/messaging'
import { MessengerStore } from './store'
/** Shared history facade for adapters. Runtime source-disclosure rules remain in Runtime. */
export class MessengerHistory {
  constructor(private readonly store: MessengerStore) {}
  read(accountId: string, roomId: string, query?: ReadQuery): MessagePage { return this.store.read(accountId,roomId,query) }
  search(accountId: string, query: SearchQuery): Page<SearchHit> { return this.store.search(accountId,query) }
}
