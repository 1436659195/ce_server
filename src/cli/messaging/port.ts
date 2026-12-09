import type { AccountContext, AckCoverage, ConversationSummary, InboxQuery, MessagePage, MessengerEvent, Page, ReadQuery, ReadState, SearchHit, SearchQuery, SendMessage, SendReceipt } from '../../shared/messaging'
export interface MessengerPort {
  inbox(ctx: AccountContext, query?: InboxQuery): Promise<Page<ConversationSummary>>
  read(ctx: AccountContext, roomId: string, query?: ReadQuery): Promise<MessagePage>
  search(ctx: AccountContext, query: SearchQuery): Promise<Page<SearchHit>>
  send(ctx: AccountContext, message: SendMessage): Promise<SendReceipt>
  ack(ctx: AccountContext, coverage: AckCoverage): Promise<ReadState>
  watch(ctx: AccountContext, after?: string): AsyncIterable<MessengerEvent>
}
