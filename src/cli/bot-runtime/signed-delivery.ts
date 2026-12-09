import type {MessagingMessage} from '../../shared/messaging'
import type {GroupMember,GroupStoredMsg} from '../../shared/group'
import type {SignedMessagingEvent} from '../../shared/messaging-event'
import type {BotRuntimeStore} from './store'
/** Only called after MessengerEngine has verified the signed event and account visibility. */
export function normalizeSignedDelivery(store:BotRuntimeStore,accountId:string,message:MessagingMessage,binding:{memberId:string;members?:GroupMember[];minimumSeq?:number}):MessagingMessage {
  const event=message.transport as SignedMessagingEvent|undefined
  if(event?.version!==1||typeof event.eventId!=='string'||typeof event.authorAccountId!=='string'||event.eventId!==message.ref||event.roomId!==message.roomId)return message
  const seq=store.runtimeSequenceForMessage(accountId,message.roomId,message.ref,binding.minimumSeq)
  const author=binding.members?.find(member=>member.memberId===event.authorAccountId)
  if(!author)throw new Error('signed_author_membership_missing')
  const wire:GroupStoredMsg={protocol:2,seq,ts:message.timestamp,sourceMessageRef:message.ref,eventId:event.eventId,opKey:event.opKey,keyEpoch:event.keyEpoch,membershipEpoch:event.membershipEpoch,
    ct:event.ciphertext,from:{memberId:author.memberId,name:author.name,human:author.human,guest:author.guest,...(!author.human?{botId:author.botId,machineId:author.machineId}:{})},
    targetMemberIds:event.routes,mentions:message.mentions,eventKind:author.human?'human_message':'bot_message',messageClass:message.attachments?.length?'attachment':'text'}
  return {...message,seq,sourceMessageRef:message.ref,transport:wire}
}
