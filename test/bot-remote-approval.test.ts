import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { RemoteApprovalStore } from '../src/cli/bot-runtime/remote-approval';
const context = { providerId: 'provider', directory: '/work', operations: ['read'] as Array<'read' | 'write' | 'execute'>, initiatorBotId: 'a', beneficiaryBotId: 'a', requestId: 'req', rootBotId: 'a', rootMachineId: 'ma', helperBotId: 'b', helperMachineId: 'mb', groupId: 'g', epoch: 1, scopeDigest: 'digest', grantId: 'grant_abcd12', taskId: 'task', taskRevision: 1, expiresAt: 20000 };
const auth = { botId: 'b', machineId: 'mb', targetBotId: 'a', groupId: 'g', epoch: 1 };
test('only exact authenticated helper can finish an owner-started challenge', async () => {
    const db = new Database(':memory:');
    let now = 1000;
    const store = new RemoteApprovalStore(db, () => now);
    const approval = store.begin(context);
    const waiting = store.wait(approval.requestId);
    expect(() => store.ready({ ...auth, botId: 'evil' }, { ...approval })).toThrow();
    expect(() => store.ready(auth, { ...approval, grantId: 'other' })).toThrow();
    store.ready(auth, approval);
    expect((await waiting).grantId).toBe(context.grantId);
    store.markApproved('req');
    expect(store.get('root', 'req')?.state).toBe('approved');
    now = 21000;
    expect(() => store.ready(auth, approval)).toThrow();
    db.close();
});
test('helper needs actual root confirmation; APP flags and replay after restart do not grant permission', () => {
    const db = new Database(':memory:');
    const store = new RemoteApprovalStore(db, () => 1000);
    const approval = store.begin(context);
    store.expect(approval);
    expect(store.permitted('b', 'task', 'grant_abcd12')).toBe(false);
    expect(() => store.confirm({ ...auth, botId: 'wrong', targetBotId: 'b' }, approval)).toThrow();
    store.ready(auth, approval);
    store.markApproved('req');
    store.confirm({ botId: 'a', machineId: 'ma', targetBotId: 'b', groupId: 'g', epoch: 1 }, approval);
    expect(store.permitted('b', 'task', 'grant_abcd12')).toBe(true);
    const reopened = new RemoteApprovalStore(db, () => 1000);
    expect(reopened.permitted('b', 'task', 'grant_abcd12')).toBe(false);
    db.close();
});
import { ChatHub } from '../src/cli/chat';
import { CollaborationStore } from '../src/cli/bot-runtime/collaboration';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import * as remote from '../src/cli/remote-peer';
test('two actual ChatHubs require provider verification, helper registry and authenticated ready before root approval', async () => {
    const dir = mkdtempSync(join(process.cwd(), '.task-unified/approval-two-host-'));
    const rootDb = new Database(':memory:'), helperDb = new Database(':memory:');
    const now = Date.now(), scopeMembers = [{ botId: 'a', memberId: 'seat-a', machineId: 'ma', name: 'A', role: '设计', description: '', revision: 1 }, { botId: 'b', memberId: 'seat-b', machineId: 'mb', name: 'B', role: '检查', description: '', revision: 1 }];
    const conversation = { id: 'g', botId: 'a', kind: 'group', name: 'work', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: scopeMembers };
    const store = new CollaborationStore(rootDb, { task: () => ({ botId: 'a', ownerPhoneId: 'owner', revision: 1, active: true }), humanRoot: () => true });
    store.start({ id: 'root', taskId: 'task', sourceId: 'source', actorPhoneId: 'owner' });
    const proposal = store.propose({ actorBotId: 'a', rootId: 'root', requestId: 'request', taskId: 'task', taskRevision: 1, helperBotId: 'b', beneficiaryBotId: 'a', providerId: 'provider', directory: '/work', operations: ['read'], expiresAt: now + 60000 });
    const make = (id: string, machine: string, db: Database) => {
        const hub = new ChatHub({ cid: machine, privKey: new Uint8Array(32), pubKey: new Uint8Array(32), statePath: join(dir, `${id}.json`), sendEnvelope: () => { } }) as any;
        hub.state.agents[id] = { bot: { id, sourceSessionId: id, policy: { ownerPhoneId: 'owner', revision: 1 } }, groups: {}, joinedAt: now };
        hub.remoteApprovals = new RemoteApprovalStore(db);
        spyOn(hub, 'runtimeBot').mockImplementation((botId: any) => ({ botId, name: botId, ownerPhoneId: 'owner', groupId: 'dm' }));
        hub.runtime = { store: { collaborations:store, task: () => ({ groupId: 'g' }), conversations: { require: () => conversation, get: () => conversation } }, refreshComputers: () => { }, dropComputer: async () => { }, view: () => ({ protocol: 1, collaborations: store.list().map(p => ({ id: p.id, state: p.status })) }), collaborationGet: (_id: string, actor: string, id: string) => { if (actor !== 'owner')
                throw Error('denied'); return store.get(id)!; }, collaborationControl: (_id: string, actor: string, input: any, adapter: any) => store.control({ ...input, actorPhoneId: actor }, adapter) };
        return hub;
    };
    const root = make('a', 'ma', rootDb), helper = make('b', 'mb', helperDb);
    const ticket = { grantId: 'grant_abc123', peerId: 'grant-abc123', key: Buffer.alloc(32, 7).toString('base64'), label: '协作', directory: '/work', directoryAbs: '/srv/work', relayUrl: 'ws://provider', sid: 'provider', cliPub: 'pub', token: 'private-token', collaboration: { requestId: proposal.id, taskId: 'task', initiatorBotId: 'a', helperBotId: 'b', beneficiaryBotId: 'a', operations: ['read'] as Array<'read'>, expiresAt: proposal.expiresAt, revision: 1 } };
    const verify = spyOn(remote, 'verifyRemoteCollaborationTicket').mockResolvedValue({ grantId: ticket.grantId, peerId: ticket.peerId, directory: ticket.directory, directoryAbs: ticket.directoryAbs, collaboration: ticket.collaboration });
    const revoke = spyOn(remote, 'revokeRemoteCollaborationTicket').mockResolvedValue(undefined);
    const wires: any[] = [];
    spyOn(root, 'sendPeer').mockImplementation(async (from: any, gid: any, target: any, event: any) => { wires.push(event); await helper.handlePeerControl({ botId: from, machineId: 'ma', groupId: gid, epoch: 1, targetBotId: target }, event); });
    spyOn(helper, 'sendPeer').mockImplementation(async (from: any, gid: any, target: any, event: any) => { wires.push(event); await root.handlePeerControl({ botId: from, machineId: 'mb', groupId: gid, epoch: 1, targetBotId: target }, event); });
    try {
        expect(root.botCollaborationContext('a', 'owner', proposal.id, 999)).toMatchObject({ ok: false });
        const started = await root.botCollaborationControl('a', 'owner', { requestId: proposal.id, expectedRevision: 1, action: 'approve' }, ticket);
        expect(started.ok).toBe(true);
        const approval = started.data.approval;
        expect(store.get(proposal.id)?.status).toBe('approving');
        expect(helper.collaborationPermit('b', 'task', ticket.grantId)).toBe(false);
        await expect(root.handlePeerControl({ botId: 'evil', machineId: 'mb', groupId: 'g', epoch: 1, targetBotId: 'a' }, { id: 'spoof', kind: 'collaboration_ready', requestId: proposal.id, approval })).rejects.toThrow();
        expect(await helper.botCollaborationRegister('b', 'other', ticket, approval)).toMatchObject({ ok: false });
        expect(await helper.botCollaborationRegister('b', 'owner', ticket, approval)).toMatchObject({ ok: true });
        for (let i = 0; i < 50 && store.get(proposal.id)?.status !== 'approved'; i++)
            await Bun.sleep(2);
        expect(store.get(proposal.id)?.status).toBe('approved');
        for (let i = 0; i < 50 && !helper.collaborationPermit('b', 'task', ticket.grantId); i++)
            await Bun.sleep(2);
        expect(helper.collaborationPermit('b', 'task', ticket.grantId)).toBe(true);
        expect(helper.remoteTicket('b', ticket.grantId)?.collaboration).toEqual(ticket.collaboration);
        expect(verify).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(wires)).not.toContain(ticket.key);
        expect(JSON.stringify(wires)).not.toContain(ticket.token);
        helper.remoteApprovals = new RemoteApprovalStore(helperDb);
        expect(helper.collaborationPermit('b', 'task', ticket.grantId)).toBe(false);
        const reopened = await root.botCollaborationControl('a', 'owner', { requestId: proposal.id, expectedRevision: store.get(proposal.id)!.revision, action: 'approve' }, ticket);
        expect(reopened).toMatchObject({ok:true});
        expect(reopened.data.approval.challenge).not.toBe(approval.challenge);
        expect(await helper.botCollaborationRegister('b', 'owner', ticket, reopened.data.approval)).toMatchObject({ ok: true });
        for (let i = 0; i < 50 && !helper.collaborationPermit('b', 'task', ticket.grantId); i++) await Bun.sleep(2);
        expect(helper.collaborationPermit('b', 'task', ticket.grantId)).toBe(true);
        const approved = store.get(proposal.id)!;
        expect(await root.botCollaborationControl('a', 'owner', { requestId: proposal.id, expectedRevision: approved.revision, action: 'revoke' })).toMatchObject({ ok: true });
        expect(revoke).toHaveBeenCalledTimes(1);
    }
    finally {
        verify.mockRestore();
        revoke.mockRestore();
        rootDb.close();
        helperDb.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('explicit re-handover uses a fresh challenge for the same scope and cannot widen an old permit',async()=>{
 const db=new Database(':memory:'),store=new RemoteApprovalStore(db,()=>1000)
 const first=store.begin(context);store.expect(first);store.ready(auth,first);store.markApproved(first.requestId)
 store.confirm({botId:'a',machineId:'ma',targetBotId:'b',groupId:'g',epoch:1},first)
 const refreshed=store.begin(context,true)
 expect(refreshed.challenge).not.toBe(first.challenge)
 store.expect(refreshed)
 expect(store.permitted('b','task',context.grantId)).toBe(false)
 expect(()=>store.confirm({botId:'a',machineId:'ma',targetBotId:'b',groupId:'g',epoch:1},first)).toThrow()
 expect(()=>store.expect({...refreshed,directory:'/private'})).toThrow()
 const waiting=store.wait(refreshed.requestId);store.ready(auth,refreshed);await waiting;store.markApproved(refreshed.requestId)
 store.confirm({botId:'a',machineId:'ma',targetBotId:'b',groupId:'g',epoch:1},refreshed)
 expect(store.permitted('b','task',context.grantId)).toBe(true)
 db.close()
})

test('late approval callbacks cannot recreate permanently purged Bot records',()=>{
 const db=new Database(':memory:');let purged=false
 const store=new RemoteApprovalStore(db,()=>1000,()=>purged)
 const approval=store.begin(context);purged=true;store.purge('a')
 store.expect(approval)
 expect(store.get('helper',approval.requestId)).toBeUndefined()
 expect(()=>store.ready(auth,approval)).toThrow()
 expect(db.query('SELECT COUNT(*) AS n FROM remote_approvals').get()).toEqual({n:0})
 db.close()
})
