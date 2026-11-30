import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { PeerAuth } from './peer';
/** Public proof identifiers only; provider tickets stay in the private ChatHub registry. */
export interface RemoteApproval {
    providerId: string;
    directory: string;
    operations: Array<'read' | 'write' | 'execute'>;
    initiatorBotId: string;
    beneficiaryBotId: string;
    requestId: string;
    rootBotId: string;
    rootMachineId: string;
    helperBotId: string;
    helperMachineId: string;
    groupId: string;
    epoch: number;
    scopeDigest: string;
    grantId: string;
    taskId: string;
    taskRevision: number;
    expiresAt: number;
    challenge: string;
}
interface ApprovalRecord extends RemoteApproval {
    state: 'waiting' | 'ready' | 'approved' | 'failed';
}
const fields: Array<keyof RemoteApproval> = ['providerId', 'directory', 'initiatorBotId', 'beneficiaryBotId', 'requestId', 'rootBotId', 'rootMachineId', 'helperBotId', 'helperMachineId', 'groupId', 'epoch', 'scopeDigest', 'grantId', 'taskId', 'taskRevision', 'expiresAt', 'challenge'];
/** A root owns the approval; a helper holds no permission until the authenticated root confirms it. */
export class RemoteApprovalStore {
    private waiters = new Map<string, {
        resolve: (value: RemoteApproval) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    constructor(private readonly db: Database, private readonly now: () => number = Date.now, private readonly isPurged: (botId: string) => boolean = () => false) {
        db.exec('CREATE TABLE IF NOT EXISTS remote_approvals(role TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(role,id))');
        // In-flight handovers and helper permissions must be reconfirmed after a process restart.
        db.exec("UPDATE remote_approvals SET body=json_set(body,'$.state','failed') WHERE json_extract(body,'$.state')!='failed'");
    }
    get(role: 'root' | 'helper', id: string): ApprovalRecord | undefined {
        const row = this.db.query('SELECT body FROM remote_approvals WHERE role=? AND id=?').get(role, id) as {
            body: string;
        } | null;
        return row ? JSON.parse(row.body) : undefined;
    }
    private save(role: 'root' | 'helper', value: ApprovalRecord) {
        if (this.isPurged(value.rootBotId) || this.isPurged(value.helperBotId))
            return;
        this.db.query('INSERT OR REPLACE INTO remote_approvals VALUES(?,?,?)').run(role, value.requestId, JSON.stringify(value));
    }
    private exact(a: RemoteApproval, b: RemoteApproval) {
        return fields.every(key => a[key] === b[key]) && JSON.stringify([...a.operations].sort()) === JSON.stringify([...b.operations].sort());
    }
    private live(value: RemoteApproval) {
        if (this.now() >= value.expiresAt)
            throw new Error('协作批准交接已到期');
    }
    begin(input: Omit<RemoteApproval, 'challenge'>, renew = false): RemoteApproval {
        this.live({ ...input, challenge: '' });
        const old = this.get('root', input.requestId);
        if (old && !this.exact(old, { ...input, challenge: old.challenge }))
            throw new Error('同一批准请求的范围已改变');
        if (old && old.state !== 'failed' && !renew) return old;
        const record: ApprovalRecord = { ...input, challenge: randomUUID(), state: 'waiting' };
        this.save('root', record);
        return record;
    }
    wait(id: string): Promise<RemoteApproval> {
        const value = this.get('root', id);
        if (!value || value.state === 'failed')
            return Promise.reject(new Error('批准交接不存在或已中断'));
        this.live(value);
        if (value.state === 'ready' || value.state === 'approved')
            return Promise.resolve(value);
        if (this.waiters.has(id))
            return Promise.reject(new Error('批准交接已在等待'));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiters.delete(id);
                this.save('root', { ...value, state: 'failed' });
                reject(new Error('协助端未完成真实登记，批准未完成'));
            }, Math.max(1, Math.min(30000, value.expiresAt - this.now())));
            timer.unref?.();
            this.waiters.set(id, { resolve, reject, timer });
        });
    }
    ready(auth: PeerAuth, input: RemoteApproval): RemoteApproval {
        const value = this.get('root', input.requestId);
        if (!value || value.state === 'failed' || !this.exact(value, input) || auth.botId !== value.helperBotId || auth.machineId !== value.helperMachineId || auth.targetBotId !== value.rootBotId || auth.groupId !== value.groupId || auth.epoch !== value.epoch)
            throw new Error('协助端真实身份或批准挑战不匹配');
        this.live(value);
        if (value.state === 'waiting')
            this.save('root', { ...value, state: 'ready' });
        const waiter = this.waiters.get(value.requestId);
        if (waiter) {
            clearTimeout(waiter.timer);
            this.waiters.delete(value.requestId);
            waiter.resolve(value);
        }
        return value;
    }
    markApproved(id: string): RemoteApproval {
        const value = this.get('root', id);
        if (!value || !['ready', 'approved'].includes(value.state))
            throw new Error('协助端未完成真实登记');
        this.live(value);
        this.save('root', { ...value, state: 'approved' });
        return value;
    }
    expect(value: RemoteApproval): void {
        this.live(value);
        const old = this.get('helper', value.requestId);
        if (old && !this.exact({ ...old, challenge: value.challenge }, value))
            throw new Error('协助端批准范围发生变化');
        this.save('helper', { ...value, state: 'waiting' });
    }
    confirm(auth: PeerAuth, input: RemoteApproval): void {
        const value = this.get('helper', input.requestId);
        if (!value || value.state === 'failed' || !this.exact(value, input) || auth.botId !== value.rootBotId || auth.machineId !== value.rootMachineId || auth.targetBotId !== value.helperBotId || auth.groupId !== value.groupId || auth.epoch !== value.epoch)
            throw new Error('并非原根宿主的真实批准');
        this.live(value);
        this.save('helper', { ...value, state: 'approved' });
    }
    permitted(helperBotId: string, taskId: string, grantId: string): boolean {
        return (this.db.query("SELECT body FROM remote_approvals WHERE role='helper' AND json_extract(body,'$.state')='approved'").all() as {
            body: string;
        }[]).some(row => {
            const p = JSON.parse(row.body) as ApprovalRecord;
            return p.helperBotId === helperBotId && p.taskId === taskId && p.grantId === grantId && p.expiresAt > this.now();
        });
    }
    fail(id: string): void {
        for (const role of ['root', 'helper'] as const) {
            const value = this.get(role, id);
            if (value)
                this.save(role, { ...value, state: 'failed' });
        }
        const waiter = this.waiters.get(id);
        if (waiter) {
            clearTimeout(waiter.timer);
            this.waiters.delete(id);
            waiter.reject(new Error('批准交接已取消'));
        }
    }
    purge(botId: string): void {
        this.db.query("DELETE FROM remote_approvals WHERE json_extract(body,'$.rootBotId')=? OR json_extract(body,'$.helperBotId')=?").run(botId, botId);
    }
}
