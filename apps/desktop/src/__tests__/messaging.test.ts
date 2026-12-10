import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopMessagingService, type RpcCaller } from '@/bridge/messaging/desktopMessagingService';
import { verifyDeviceAuthorization, verifyMessagingEvent } from '@/bridge/messaging/events';
import { verifyKeyPackage } from '@/bridge/messaging/keyPackages';

describe('Decoupled Desktop Messaging Engine (Signed Protocol 1 + msg.*)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('issues verifiable Ed25519 owner device certificates, KeyPackages, and signed events', async () => {
    const svc = new DesktopMessagingService('desk_owner_1', '我');
    const ownerPub = await svc.signingVault.ownerSigningPublicKey();
    const selfCert = await svc.signingVault.deviceCertificate('desk_owner_1');
    const trust = { ownerSigningPublicKey: ownerPub, now: Date.now(), revokedSerials: [] as number[] };

    expect(verifyDeviceAuthorization(selfCert, trust)).toBe(true);

    const pkg = await svc.signingVault.keyPackage('desk_owner_1');
    expect(verifyKeyPackage(pkg, { ...trust, now: Date.now() })).toBe(true);

    const signed = await svc.signingVault.event({
      version: 1,
      roomId: 'grp_test_1',
      authorAccountId: 'desk_owner_1',
      opKey: 'op_1',
      membershipEpoch: 1,
      keyEpoch: 1,
      controlVersion: 1,
      controlIndex: 1,
      lamportTs: 1,
      messageClass: 'text',
      routes: [],
      ciphertext: 'YWJj',
    });
    expect(await verifyMessagingEvent(signed, { ...trust, now: Date.now() })).toBe(true);
  });

  it('discovers independent communication accounts via msg.accounts and unbinds executor via msg.executorUnbind', async () => {
    const svc = new DesktopMessagingService('desk_owner_2', '我');
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'msg.accounts') {
        return {
          ok: true,
          data: [
            { id: 'acc_1', name: '小微', deviceId: 'host_1', assistantDetached: false },
            { id: 'acc_2', name: '纯通信账号', deviceId: 'host_1', assistantDetached: true },
          ],
        };
      }
      if (req.op === 'msg.executorUnbind') {
        return { ok: true, data: { accountId: req.accountId, unbound: true, assistantDetached: true } };
      }
      return { ok: false, error: 'unsupported' };
    });
    const fakeTunnel: RpcCaller = { isOpen: true, rpc: rpc as RpcCaller['rpc'] };

    const accounts = await svc.syncServerAccounts('local-pc', fakeTunnel);
    expect(accounts.length).toBe(2);
    expect(svc.getAccount('acc_2')?.assistantDetached).toBe(true);

    const unbound = await svc.unbindExecutor('acc_1', fakeTunnel);
    expect(unbound).toBe(true);
    expect(svc.getAccount('acc_1')?.assistantDetached).toBe(true);
    expect(rpc).toHaveBeenCalledWith({ op: 'msg.executorUnbind', accountId: 'acc_1' }, 10_000);
  });
});
