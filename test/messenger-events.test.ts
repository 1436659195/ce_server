import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {issueDeviceAuthorization,signMessagingEvent,verifyMessagingEvent,messagingEventId,messagingEventSigningBytes} from '../src/shared/messaging-event'
const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64')
const owner=nacl.sign.keyPair.fromSeed(new Uint8Array(32)),device=nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1)),encryption=nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(2))
export const certificate=()=>issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'account',deviceId:'device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(encryption.publicKey),serial:1,issuedAt:100,expiresAt:10000},owner.secretKey)
export const event=()=>signMessagingEvent({version:1,roomId:'room',authorAccountId:'account',authorDeviceId:'device',opKey:'operation',membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:1,lamportTs:1,deviceCounter:1,previousEventDigest:null,messageClass:'text',routes:['member'],ciphertext:b64(new Uint8Array([1,2,3])),certificate:certificate()},device.secretKey)
const trust={ownerSigningPublicKey:b64(owner.publicKey),now:1000}
test('event author is independently authorized by pinned owner and every semantic byte is signed',()=>{
 const e=event();expect(verifyMessagingEvent(e,trust)).toBe(true)
 expect(verifyMessagingEvent({...e,routes:['other']},trust)).toBe(false)
 expect(verifyMessagingEvent({...e,ciphertext:b64(new Uint8Array([1,2,4]))},trust)).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,ownerSigningPublicKey:b64(device.publicKey)})).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,revokedSerials:[1]})).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,now:10000})).toBe(false)
})
test('event IDs use unambiguous tuple encoding and are stable for a persistent author operation',()=>{
 const e=event();expect(e.eventId).toBe(messagingEventId('room',b64(device.publicKey),'operation'))
 expect(messagingEventId('ab','c','d')).not.toBe(messagingEventId('a','bc','d'))
 expect(new TextDecoder().decode(messagingEventSigningBytes(e))).toContain('ce.im.event')
})

test('filtered room sync hydrates only requested identities while keeping inventory order metadata', async () => {
 const { LocalSqliteControlStore } = await import('../src/relay/messaging/control-store');
 const { MessagingControl } = await import('../src/relay/messaging/control');
 const { SignedEventAuthority } = await import('../src/relay/messaging/events');
 const { messagingEventDigest } = await import('../src/shared/messaging-event');
 const store = new LocalSqliteControlStore(':memory:');
 try {
  const control = new MessagingControl(store), authority = new SignedEventAuthority(control, { now: () => 1000 });
  await authority.pinOwner('owner', b64(owner.publicKey));
  await control.createRoom('owner', { roomId: 'room', ownerId: 'owner', version: 1, membershipEpoch: 1, keyEpoch: 1, members: ['account'] }, 'create');
  const envelopes = new Map<string, any>();
  const first = event();
  const second = signMessagingEvent({ ...first, opKey: 'two', deviceCounter: 2, previousEventDigest: messagingEventDigest(first), lamportTs: 2 }, device.secretKey);
  for (const message of [first, second]) await authority.accept('owner', { ...message, messageClass: 'text' }, async envelope => { envelopes.set(envelope.eventId, envelope); }, true);
  let reads = 0;
  const hydrate = async (_owner: string, _room: string, id: string) => { reads++; return envelopes.get(id); };
  const empty = await authority.syncRoom('room', hydrate, []);
  expect(empty.events).toEqual([]);
  expect(reads).toBe(0);
  const page = await authority.syncRoom('room', hydrate, [second.eventId]);
  expect(page.events.map(e => e.eventId)).toEqual([second.eventId]);
  expect(reads).toBe(1);
  expect(await authority.roomInventory('room')).toContainEqual({ eventId: second.eventId, digest: messagingEventDigest(second), membershipEpoch: 1, lamportTs: 2 });
  await expect(authority.syncRoom('room', hydrate, Array(201).fill(first.eventId))).rejects.toThrow('invalid_event_selection');
 } finally { store.close(); }
});
