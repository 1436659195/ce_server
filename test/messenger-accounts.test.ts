import { describe, expect, test } from 'bun:test'
import { AccountAuthority, createMessagingAccount } from '../src/cli/messaging/accounts'
import { EpochKeySlotProvider } from '../src/cli/messaging/crypto-provider'
import { generateKeyPair, open } from '../src/shared/crypto'

describe('independent messaging identity', () => {
  test('creates without a model, cwd or runtime and retains legacy identity', () => {
    const account = createMessagingAccount({ id: 'bot-a', name: 'Alice', legacyBotId: 'bot-a', deviceId: 'machine-a' })
    expect(account.id).toBe('bot-a')
    expect(account.legacyBotId).toBe('bot-a')
    expect(account).not.toHaveProperty('cwd')
    expect(account).not.toHaveProperty('runtime')
  })
  test('credential scopes cannot be widened by selecting another account or forging a context', () => {
    const authority = new AccountAuthority()
    const token = authority.issue({ accountIds: ['a'], actions: ['read', 'search'], roomIds: ['r'] })
    const ctx = authority.resolve(token, 'a', 'read', 'r')
    expect(() => authority.assert(ctx, 'read', 'r')).not.toThrow()
    expect(() => authority.resolve(token, 'b', 'read', 'r')).toThrow('not_authorized')
    expect(() => authority.assert(ctx, 'send', 'r')).toThrow('not_authorized')
    expect(() => authority.assert({ ...ctx }, 'read', 'r')).toThrow('not_authorized')
    authority.revoke(token)
    expect(() => authority.assert(ctx, 'read', 'r')).toThrow('not_authorized')
  })
  test('provider stays wire-compatible and old epochs remain explicit', () => {
    const provider = new EpochKeySlotProvider()
    const key = provider.createGroup()
    const ciphertext = provider.sealPayload(key, { text: 'hello' })
    expect(JSON.parse(new TextDecoder().decode(open(key, Buffer.from(ciphertext, 'base64'))))).toEqual({ text: 'hello' })
    const device = generateKeyPair()
    const slot = provider.exportInvite(key, device.publicKey)
    expect(provider.acceptInvite(slot, device.privateKey)).toEqual(key)
    expect(provider.rotateEpoch()).not.toEqual(key)
  })
})
