import { sha256FallbackHex } from '../relay/sha256';

/** Local transport identity, matching CE; legacy relays do not supply an authoritative ref. */
export function groupMessageReference(roomId: string, message: { eventId?: string; seq: number; from: { memberId: string }; opKey?: string }): string {
  if (message.eventId) return message.eventId;
  return message.opKey
    ? `msg_${sha256FallbackHex(new TextEncoder().encode(JSON.stringify([roomId, message.from.memberId, message.opKey])))}`
    : `${roomId}:${message.seq}`;
}
