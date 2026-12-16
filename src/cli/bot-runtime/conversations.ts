import type { RuntimeAttachment } from './types';
import type { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
export interface ConversationRole {
    /** Authenticated public slot decoded, or confirmed never set. Undefined = legacy snapshot. */
    publicReady?: boolean;
    roleSource?: 'group_role' | 'onboarding_public';
    botId: string;
    memberId: string;
    machineId: string;
    name: string;
    role: string;
    description: string;
    revision: number;
}
export interface RuntimeConversation {
    id: string;
    botId: string;
    kind: 'dm' | 'group';
    name: string;
    /** Owner of this digital person (kept as ownerPhoneId for backward compatibility). */
    ownerPhoneId: string;
    /** Room owner (group creator); distinct from ownerPhoneId in multi-human groups. */
    roomOwnerId?: string;
    /** Human members explicitly granted command authority by the room owner. */
    commanderIds?: string[];
    epoch: number;
    revision: number;
    active: boolean;
    fromSeq: number;
    toSeq?: number;
    recipientIds?: string[];
    rolesReady?: boolean;
    roles: ConversationRole[];
    /** Public identity only, captured from authenticated relay membership snapshots. */
    members?: Array<{ memberId: string; name: string; human: boolean; botId?: string; machineId?: string }>;
    /** Authenticated host-only owner bindings keyed by memberId (kept separate from public members roster). */
    memberOwners?: Record<string, string>;
    /** Authenticated room governance roles keyed by memberId. */
    memberRoles?: Record<string, 'owner' | 'commander' | 'member'>;
    membersObservedAt?: number;
    incomplete?: boolean;
    lastActivityAt?: number;
    lastMessageAt?: number;
    windows?: Array<{
        epoch: number;
        fromSeq: number;
        toSeq?: number;
    }>;
}
export interface ConversationMessage {
    id: string;
    botId: string;
    conversationId: string;
    epoch: number;
    seq: number;
    senderId: string;
    author: 'human' | 'bot' | 'system';
    text: string;
    createdAt: number;
    activity: 'human' | 'work' | 'autonomous' | 'system';
    workKey?: string;
    sourceReplyId?: string;
    revoked?: boolean;
    taskId?: string;
    attachmentIds?: string[];
    attachments?: RuntimeAttachment[];
}
export interface SourcePolicy {
    id: string;
    botId: string;
    version: number;
    audiences: string[];
    dependencies: Array<{
        id: string;
        version: number;
        botId?: string;
    }>;
    valid: boolean;
    conversationId?: string;
    epoch?: number;
    invalidationRefs?: Array<{
        id: string;
        botId?: string;
        version: number;
    }>;
}
export interface ConversationQuery {
    conversationId?: string;
    query?: string;
    from?: number;
    to?: number;
    limit?: number;
    cursor?: string;
    maxChars?: number;
}
const take = (n: number | undefined, fallback: number, max: number) => {
    if (n !== undefined && (!Number.isInteger(n) || n < 1))
        throw new Error('Invalid page limit');
    return Math.min(n ?? fallback, max);
};
export const conversationAudience = (c: RuntimeConversation) => c.kind === 'dm' ? 'owner' : `${c.id}@${c.epoch}`;
export function seqInConversationWindows(c: RuntimeConversation, epoch: number | undefined, seq: number): boolean {
    if (epoch !== undefined && epoch > c.epoch) return false;
    if (c.kind === 'group' && c.windows?.length) {
        return c.windows.some(w => w.epoch <= c.epoch && seq >= w.fromSeq && (w.toSeq === undefined || seq <= w.toSeq));
    }
    return seq >= c.fromSeq && (c.toSeq === undefined || seq <= c.toSeq);
}
const audienceMatches = (audiences: string[], target: string): boolean => {
    if (audiences.includes(target)) return true;
    const sep = target.lastIndexOf('@');
    if (sep <= 0) return false;
    const targetRoom = target.slice(0, sep), targetEpoch = Number(target.slice(sep + 1));
    if (!Number.isSafeInteger(targetEpoch)) return false;
    return audiences.some(entry => {
        const idx = entry.lastIndexOf('@');
        if (idx <= 0 || entry.slice(0, idx) !== targetRoom) return false;
        const entryEpoch = Number(entry.slice(idx + 1));
        return Number.isSafeInteger(entryEpoch) && entryEpoch <= targetEpoch;
    });
};

/** Conversation navigation and source policies share the existing SQLite transaction boundary. */
export class ConversationStore {
    private readonly secret: string;
    constructor(private readonly db: Database, private readonly purged: (botId: string) => boolean, private readonly sourceCurrent?: (botId: string, id: string) => boolean | undefined, private readonly resolveSourcePolicy?: (botId: string, id: string, stored: SourcePolicy | undefined, audience?: string) => SourcePolicy | undefined) {
        for (const table of ['bot_conversations', 'conversation_messages', 'source_policies']) {
            db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT NOT NULL, bot_id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)), PRIMARY KEY(bot_id,id))`);
        }
        db.exec('CREATE TABLE IF NOT EXISTS conversation_snapshots(id TEXT PRIMARY KEY,body TEXT NOT NULL,expires_at INTEGER NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS conversation_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
        db.query('INSERT OR IGNORE INTO conversation_meta VALUES(?,?)').run('cursor-key', randomBytes(32).toString('hex'));
        this.secret = (db.query('SELECT value FROM conversation_meta WHERE key=?').get('cursor-key') as {
            value: string;
        }).value;
    }
    private all<T>(table: string, botId: string): T[] {
        return (this.db.query(`SELECT body FROM ${table} WHERE bot_id=?`).all(botId) as {
            body: string;
        }[]).map(r => JSON.parse(r.body));
    }
    private put(table: string, botId: string, id: string, body: unknown): void {
        if (this.purged(botId))
            throw new Error('数字人已注销');
        this.db.query(`INSERT INTO ${table}(id,bot_id,body) VALUES(?,?,?) ON CONFLICT(bot_id,id) DO UPDATE SET body=excluded.body`).run(id, botId, JSON.stringify(body));
    }
    activeGroupIds(botId: string): string[] { return this.all<RuntimeConversation>('bot_conversations', botId).filter(c => c.active && c.kind === 'group').map(c => c.id) }
    get(botId: string, id: string): RuntimeConversation | undefined {
        const row = this.db.query('SELECT body FROM bot_conversations WHERE bot_id=? AND id=?').get(botId, id) as {
            body: string;
        } | null;
        return row ? JSON.parse(row.body) : undefined;
    }
    messagesForReply(botId: string, replyId: string): ConversationMessage[] {
        return this.all<ConversationMessage>('conversation_messages', botId).filter(message => message.sourceReplyId === replyId && !message.revoked)
    }
    /** Raw host lookup; callers still have to check current source policy and membership. */
    messageRecord(botId: string, id: string): ConversationMessage | undefined {
        const row = this.db.query('SELECT body FROM conversation_messages WHERE bot_id=? AND id=?').get(botId, id) as {
            body: string;
        } | null;
        return row ? JSON.parse(row.body) : undefined;
    }
    save(value: RuntimeConversation): RuntimeConversation {
        const old = this.get(value.botId, value.id);
        if (!value.id || !value.ownerPhoneId || value.roles.length > 8 || value.roles.some(r => r.description.length > (r.roleSource === 'onboarding_public' ? 700 : 500) || r.role.length > (r.roleSource === 'onboarding_public' ? 200 : 100)))
            throw new Error('会话身份或角色超出范围');
        if (old && (old.ownerPhoneId !== value.ownerPhoneId || old.kind !== value.kind || value.epoch < old.epoch || value.revision < old.revision))
            throw new Error('会话版本已变化');
        const windows = value.windows ? value.windows.map(w => ({ ...w })) : old?.windows ?? (old ? [{ epoch: old.epoch, fromSeq: old.fromSeq, toSeq: old.toSeq }] : []);
        if (!windows.some(w => w.epoch === value.epoch))
            windows.push({ epoch: value.epoch, fromSeq: value.fromSeq, toSeq: value.toSeq });
        const saved = { ...old, ...value, windows };
        if (saved.members) saved.members = saved.members.map(m => ({ memberId: m.memberId, name: m.name, human: m.human === true, ...(!m.human ? { botId: m.botId, machineId: m.machineId } : {}) }));
        this.db.transaction(() => {
            this.put('bot_conversations', value.botId, value.id, saved);
            if (saved.kind === 'group') {
                const id = `group-members:${saved.id}`, previous = this.policy(saved.botId, id);
                const identity = (c: RuntimeConversation | undefined) => c && JSON.stringify([c.ownerPhoneId, c.name, c.active, c.epoch, c.revision, c.rolesReady, c.roles, c.members]);
                this.source({ id, botId: saved.botId, version: (previous?.version ?? 0) + (identity(old) !== identity(saved) || !previous ? 1 : 0),
                    audiences: ['owner', `${saved.id}@${saved.epoch}`], dependencies: [], valid: saved.active && saved.roles.some(r => r.botId === saved.botId), conversationId: saved.id, epoch: saved.epoch });
            }
        })();
        return saved;
    }
    member(groupId: string, botId: string): {
        machineId: string;
        epoch: number;
        active: boolean;
    } | undefined {
        const snapshots = (this.db.query('SELECT body FROM bot_conversations WHERE id=?').all(groupId) as {
            body: string;
        }[]).map(row => JSON.parse(row.body) as RuntimeConversation).filter(c => c.active && c.kind === 'group');
        const epoch = Math.max(0, ...snapshots.map(c => c.epoch));
        const roles = snapshots.filter(c => c.epoch === epoch).flatMap(c => c.roles.filter(r => r.botId === botId));
        if (!roles.length || new Set(roles.map(r => r.machineId)).size !== 1)
            return undefined;
        return { machineId: roles[0]!.machineId, epoch, active: true };
    }
    privateConversation(botId: string, actor: string): RuntimeConversation | undefined {
        return this.all<RuntimeConversation>('bot_conversations', botId).find(c => c.kind === 'dm' && c.ownerPhoneId === actor && c.active);
    }
    require(botId: string, actor: string, id: string): RuntimeConversation {
        const c = this.get(botId, id);
        if (!c || !c.active || c.ownerPhoneId !== actor || this.purged(botId))
            throw new Error('会话不存在或无权访问');
        return c;
    }
    publicMembers(botId: string, actor: string, id: string, options: { memberId?: string; offset?: number; limit?: number } = {}) {
        const c = this.require(botId, actor, id);
        if (c.kind !== 'group' || !c.roles.some(r => r.botId === botId) || c.members && !c.members.some(m => !m.human && m.botId === botId)) throw new Error('群不存在或数字人已不在群内');
        // Existing stored snapshots acquire source tracking before they can be disclosed.
        if (!this.policy(botId, `group-members:${id}`)) this.save(c);
        const offset = options.offset ?? 0, limit = options.limit ?? 4;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4) throw new Error('成员分页参数无效：offset非负，limit为1至4');
        if (options.memberId !== undefined && (typeof options.memberId !== 'string' || !options.memberId || options.memberId.length > 200)) throw new Error('成员编号无效');
        const roster = c.members ?? c.roles.map(r => ({ memberId: r.memberId, name: r.name, human: false, botId: r.botId, machineId: r.machineId }));
        const selected = options.memberId ? roster.filter(m => m.memberId === options.memberId) : roster;
        const members = selected.slice(offset, offset + limit).map(m => {
            const role = !m.human ? c.roles.find(r => r.memberId === m.memberId && r.botId === m.botId) : undefined;
            const available = !!role && (role.publicReady ?? c.rolesReady !== false);
            return { memberId: m.memberId, name: m.name, human: m.human,
                ...(!m.human ? { botId: m.botId, machineId: m.machineId,
                    role: available ? role!.role : '', description: available ? role!.description : '',
                    roleStatus: !available ? 'unavailable' : role!.role ? 'set' : 'unset',
                    descriptionStatus: !available ? 'unavailable' : role!.description ? 'set' : 'unset', roleSource: role?.roleSource ?? 'group_role', revision: role?.revision ?? 0 } : {}) };
        });
        const nextOffset = offset + members.length;
        return { id: `group-members:${id}`, conversationId: id, name: c.name, membershipEpoch: c.epoch, roleRevision: c.revision,
            observedAt: c.membersObservedAt ?? null, freshness: 'local_authenticated_snapshot', completeness: c.members && c.rolesReady !== false && roster.every(m => m.human || c.roles.some(r => r.memberId === m.memberId && r.botId === m.botId && r.publicReady !== false)) ? 'complete' : 'partial',
            total: selected.length, members, hasMore: nextOffset < selected.length, ...(nextOffset < selected.length ? { nextOffset } : {}),
            instruction: '仅当前成员的公开资料；unset=未设置，unavailable=未取得或未解密，仅可使用同机同owner已核实入职记录的岗位与具体职责白名单；不得公开权限、允许/禁止操作、负责/排除范围、目录或整段私有人设。角色说明不是执行授权。旧快照partial不能断言不存在其他成员。' };
    }
    audience(botId: string, actor: string, id: string): string { return conversationAudience(this.require(botId, actor, id)); }
    private revision(botId: string, actor: string): string {
        const state = this.all<RuntimeConversation>('bot_conversations', botId).filter(c => c.ownerPhoneId === actor)
            .map(c => [c.id, c.epoch, c.revision, c.active, c.fromSeq, c.toSeq]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        return createHash('sha256').update(JSON.stringify(state)).digest('hex');
    }
    private encode(value: {
        scope: string;
        ids: string[];
        offset: number;
    }): string {
        const id = createHash('sha256').update(JSON.stringify([value.scope, value.ids])).digest('hex');
        this.db.query('DELETE FROM conversation_snapshots WHERE expires_at<?').run(Date.now());
        this.db.query('INSERT OR REPLACE INTO conversation_snapshots VALUES(?,?,?)').run(id, JSON.stringify({ scope: value.scope, ids: value.ids }), Date.now() + 600000);
        const data = Buffer.from(JSON.stringify({ id, offset: value.offset })).toString('base64url');
        return `${data}.${createHmac('sha256', this.secret).update(data).digest('hex')}`;
    }
    private decode<T>(cursor: string, scope: string): T {
        try {
            const [data, mac] = cursor.split('.');
            const expected = createHmac('sha256', this.secret).update(data!).digest('hex');
            if (!mac || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected)))
                throw new Error();
            const value = JSON.parse(Buffer.from(data!, 'base64url').toString());
            const snapshot = this.db.query('SELECT body FROM conversation_snapshots WHERE id=? AND expires_at>?').get(value.id, Date.now()) as {
                body: string;
            } | null;
            if (!snapshot || !Number.isInteger(value.offset) || value.offset < 0)
                throw new Error();
            const saved = JSON.parse(snapshot.body);
            if (saved.scope !== scope || !Array.isArray(saved.ids))
                throw new Error();
            return { ...value, scope, ids: saved.ids } as T;
        }
        catch {
            throw new Error('会话或权限已变化，请刷新查询 cursor');
        }
    }
    list(botId: string, actor: string, options: {
        query?: string;
        limit?: number;
        cursor?: string;
    } = {}) {
        const records = this.all<RuntimeConversation>('bot_conversations', botId);
        if (records.length && !records.some(c => c.ownerPhoneId === actor))
            throw new Error('无权访问');
        const query = (options.query ?? '').toLocaleLowerCase();
        const scope = JSON.stringify([botId, actor, query, this.revision(botId, actor)]);
        const snapshot = options.cursor ? this.decode<{
            scope: string;
            ids: string[];
            offset: number;
        }>(options.cursor, scope) : {
            scope, offset: 0, ids: records.filter(c => c.active && c.ownerPhoneId === actor && `${c.name} ${c.roles.map(r => r.name).join(' ')}`.toLocaleLowerCase().includes(query))
                .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.id.localeCompare(b.id)).map(c => c.id),
        };
        const limit = take(options.limit, 3, 20);
        const ids = snapshot.ids.slice(snapshot.offset, snapshot.offset + limit);
        const items = ids.map(id => this.require(botId, actor, id));
        const offset = snapshot.offset + ids.length;
        return { items, hasMore: offset < snapshot.ids.length,
            ...(offset < snapshot.ids.length ? { nextCursor: this.encode({ ...snapshot, offset }) } : {}) };
    }
    message(value: ConversationMessage): void {
        const c = this.get(value.botId, value.conversationId);
        if (!c || !c.active || value.epoch !== c.epoch || value.seq < c.fromSeq || c.toSeq !== undefined && value.seq > c.toSeq)
            throw new Error('消息不在当前参与窗口');
        const found = this.db.query('SELECT 1 FROM conversation_messages WHERE bot_id=? AND id=?').get(value.botId, value.id);
        if (found)
            return;
        this.put('conversation_messages', value.botId, value.id, value);
        const workSeen = value.workKey && this.all<ConversationMessage>('conversation_messages', value.botId)
            .some(m => m.id !== value.id && m.conversationId === c.id && m.workKey === value.workKey);
        const active = value.activity === 'human' || value.activity === 'work' && !!value.workKey && !workSeen;
        this.save({ ...c, lastMessageAt: Math.max(c.lastMessageAt ?? 0, value.createdAt), lastActivityAt: active ? Math.max(c.lastActivityAt ?? 0, value.createdAt) : c.lastActivityAt });
        this.source({ id: value.id, botId: value.botId, version: 1, audiences: [...new Set(['owner', conversationAudience(c)])], dependencies: [], valid: !value.revoked, conversationId: c.id, epoch: c.epoch });
    }
    revokeMessage(botId: string, conversationId: string, seq: number): void {
        for (const m of this.all<ConversationMessage>('conversation_messages', botId).filter(m => m.conversationId === conversationId && m.seq === seq)) {
            this.put('conversation_messages', botId, m.id, { ...m, text: '', attachmentIds: [], revoked: true });
            const old = this.policy(botId, m.id);
            if (old)
                this.source({ ...old, valid: false, version: old.version + 1 });
        }
    }
    history(botId: string, actor: string, options: ConversationQuery = {}) {
        if (options.from !== undefined && !Number.isFinite(options.from) || options.to !== undefined && !Number.isFinite(options.to) || options.from !== undefined && options.to !== undefined && options.from > options.to)
            throw new Error('查询时间无效');
        if (options.conversationId)
            this.require(botId, actor, options.conversationId);
        const allowed = this.all<RuntimeConversation>('bot_conversations', botId).filter(c => c.active && c.ownerPhoneId === actor && (!options.conversationId || c.id === options.conversationId));
        const byId = new Map(allowed.map(c => [c.id, c]));
        const scope = JSON.stringify([botId, actor, options.conversationId, options.query, options.from, options.to, this.revision(botId, actor)]);
        const current = options.cursor ? this.decode<{
            scope: string;
            ids: string[];
            offset: number;
        }>(options.cursor, scope) : undefined;
        const rows = this.all<ConversationMessage>('conversation_messages', botId).filter(m => {
            const c = byId.get(m.conversationId);
            return !!c && !m.revoked && this.canUse(botId,m.id,'owner') && seqInConversationWindows(c, m.epoch, m.seq)
                && (options.from === undefined || m.createdAt >= options.from) && (options.to === undefined || m.createdAt <= options.to)
                && (!options.query || m.text.toLocaleLowerCase().includes(options.query.toLocaleLowerCase()));
        }).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
        const snapshot = current ?? { scope, ids: rows.map(m => m.id), offset: 0 };
        const byMessage = new Map(rows.map(m => [m.id, m]));
        const maxChars = Math.max(512, Math.min(options.maxChars ?? 3600, 16000));
        const messages: Array<ConversationMessage & {
            truncated: boolean;
            nextOffset: number;
            textLength: number;
        }> = [];
        const page = { messages, completeness: allowed.some(c => c.incomplete) ? 'partial' : 'complete', hasMore: false, nextCursor: undefined as string | undefined };
        let offset = snapshot.offset;
        for (const id of snapshot.ids.slice(offset, offset + take(options.limit, 5, 20))) {
            const row = byMessage.get(id);
            offset++;
            if (!row)
                continue;
            const text = row.text.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
            const item = { ...row, text, textLength: row.text.length, truncated: text.length < row.text.length, nextOffset: text.length };
            messages.push(item);
            page.hasMore = offset < snapshot.ids.length;
            page.nextCursor = page.hasMore ? this.encode({ ...snapshot, offset }) : undefined;
            if (JSON.stringify(page).length > maxChars && messages.length > 1) {
                messages.pop();
                offset--;
                break;
            }
            while (JSON.stringify(page).length > maxChars && item.text.length) {
                item.text = item.text.slice(0, Math.max(0, item.text.length - 40)).replace(/[\uD800-\uDBFF]$/, '');
                item.truncated = true;
                item.nextOffset = item.text.length;
            }
        }
        page.hasMore = offset < snapshot.ids.length;
        page.nextCursor = page.hasMore ? this.encode({ ...snapshot, offset }) : undefined;
        return page;
    }
    read(botId: string, actor: string, id: string, options: {
        conversationId?: string;
        offset?: number;
        length?: number;
    } = {}) {
        const row = this.db.query('SELECT body FROM conversation_messages WHERE bot_id=? AND id=?').get(botId, id) as {
            body: string;
        } | null;
        if (!row)
            throw new Error('消息不存在或无权访问');
        const m = JSON.parse(row.body) as ConversationMessage;
        const c = this.require(botId, actor, m.conversationId);
        if (options.conversationId && c.id !== options.conversationId || !this.canUse(botId,id,'owner') || m.revoked || !seqInConversationWindows(c, m.epoch, m.seq))
            throw new Error('消息不存在或无权访问');
        const offset = options.offset ?? 0, length = take(options.length, 1600, 2400);
        if (!Number.isInteger(offset) || offset < 0 || offset > m.text.length || offset > 0 && /[\uDC00-\uDFFF]/.test(m.text[offset]!))
            throw new Error('消息读取位置无效');
        const text = m.text.slice(offset, offset + length).replace(/[\uD800-\uDBFF]$/, '');
        return { id, conversationId: c.id, text, offset, nextOffset: offset + text.length, hasMore: offset + text.length < m.text.length, textLength: m.text.length };
    }
    policy(botId: string, id: string, audience?: string): SourcePolicy | undefined {
        const row = this.db.query('SELECT body FROM source_policies WHERE bot_id=? AND id=?').get(botId, id) as {
            body: string;
        } | null;
        const stored = row ? JSON.parse(row.body) : undefined;
        return this.resolveSourcePolicy?.(botId, id, stored, audience) ?? stored;
    }
    source(value: SourcePolicy): void { this.put('source_policies', value.botId, value.id, value); }
    /** 中间产物(回复、成果)展开成它自己的来源,使来源图保持一层。
     *  原始消息、上传和记忆是叶子,保留身份 —— 记忆还要能追溯"这条回复用了哪条记忆"。
     *  不裁剪:裁掉一条私密来源会放宽受众,等于把私聊内容放行到群里;条数多只是线性成本。
     *  被引用的中间产物若已失效或版本不符,原样留作叶子,让校验照旧判失败,不因展开而洗白。 */
    private flatten(botId: string, dependencies: SourcePolicy['dependencies'], seen = new Set<string>(), invalidationOnly = false, path = new Set<string>()): SourcePolicy['dependencies'] {
        const flat = new Map<string, SourcePolicy['dependencies'][number]>();
        for (const dependency of dependencies) {
            const owner = dependency.botId ?? botId;
            const key = JSON.stringify([owner, dependency.id]);
            if (invalidationOnly && path.has(key)) { flat.set(key, dependency); continue; }
            if (seen.has(key)) continue;
            seen.add(key);
            const policy = this.policy(owner, dependency.id);
            const children = [...(policy?.dependencies ?? []), ...(invalidationOnly ? policy?.invalidationRefs ?? [] : [])];
            const expandable = !!children.length && policy?.valid && policy.version === dependency.version && (invalidationOnly ? /^(reply|artifact|directive)_/ : /^(reply|artifact)_/).test(dependency.id);
            if (expandable) for (const ref of this.flatten(owner, children, seen, invalidationOnly, new Set([...path, key]))) flat.set(JSON.stringify([ref.botId ?? owner, ref.id]), ref);
            else flat.set(key, dependency);
        }
        return [...flat.values()];
    }
    invalidationRefs(botId: string, refs: SourcePolicy['dependencies']): SourcePolicy['dependencies'] { return this.flatten(botId, refs, new Set(), true); }
    derive(botId: string, id: string, dependencies: SourcePolicy['dependencies'], reuseUnchangedVersion = false): SourcePolicy {
        const flat = this.flatten(botId, dependencies);
        const sources = flat.map(d => this.policy(d.botId ?? botId, d.id));
        const valid = sources.length > 0 && sources.every((p, i) => p?.valid && p.version === flat[i]!.version);
        const candidates = [...new Set(sources.flatMap(p => p?.audiences ?? []))];
        const audiences = valid ? candidates.filter(a => sources.every(p => audienceMatches(p!.audiences, a))) : [];
        const previous = this.policy(botId, id);
        const unchanged = reuseUnchangedVersion && previous && previous.valid === valid && JSON.stringify(previous.dependencies) === JSON.stringify(flat) && JSON.stringify(previous.audiences) === JSON.stringify(audiences);
        const value = { id, botId, version: unchanged ? previous.version : (previous?.version ?? 0) + 1, dependencies: flat, audiences, valid };
        this.source(value);
        return value;
    }
    /** One synchronous permission decision owns its caches. Never reuse them across
     * requests: revocation, membership and source versions must be re-read. */
    canUse(botId: string, id: string, audience: string, visited = new Set<string>()): boolean {
        return this.checkSources(botId, audience, visited)(id);
    }
    get dataRevision(): string {
        return this.db.query<{ revision: string }, []>("SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version").get()!.revision;
    }
    checkSources(botId: string, audience: string, visited = new Set<string>()) {
        const policies = new Map<string, SourcePolicy>();
        const conversations = new Map<string, RuntimeConversation | undefined>();
        const heights = new Map<string, number>();
        const path = new Set(visited);
        let revision: string | undefined;
        const visit = (bot: string, source: string, version?: number, currentOnly = false): number => {
            const entry = `${bot}:${source}`;
            if (path.size > 64 || path.has(entry)) return -1;
            const key = JSON.stringify([bot, source]);
            const memo = currentOnly ? '!' + key : key;
            let policy = policies.get(key);
            if (!policy) {
                if (policies.size >= 16384 || this.purged(bot)) return -1;
                policy = this.policy(bot, source, audience);
                if (!policy?.valid || this.sourceCurrent?.(bot, source) === false) return -1;
                if (policy.conversationId) {
                    const room = JSON.stringify([bot, policy.conversationId]);
                    if (!conversations.has(room)) conversations.set(room, this.get(bot, policy.conversationId));
                    const c = conversations.get(room);
                    if (!c?.active || policy.epoch !== undefined && policy.epoch > c.epoch) return -1;
                    const message = this.messageRecord(bot, source);
                    if (message && (message.revoked || !seqInConversationWindows(c, message.epoch, message.seq))) return -1;
                }
                policies.set(key, policy);
            }
            if (version !== undefined && policy.version !== version) return -1;
            const height = heights.get(memo);
            if (height !== undefined) return path.size + height <= 64 ? height : -1;
            if (!currentOnly && !audienceMatches(policy.audiences, audience)) return -1;
            path.add(entry);
            let depth = 0;
            const traverse = (refs: SourcePolicy['dependencies'], checkOnly: boolean) => refs.every(ref => {
                const child = visit(ref.botId ?? bot, ref.id, ref.version, checkOnly);
                depth = Math.max(depth, child + 1);
                return child >= 0;
            });
            try {
                if (!traverse(policy.invalidationRefs ?? [], true) || !traverse(policy.dependencies, currentOnly)) return -1;
            } finally { path.delete(entry); }
            heights.set(memo, depth);
            return depth;
        };
        return (id: string, version?: number): boolean => {
            const current = this.dataRevision;
            if (revision !== current) {
                policies.clear(); conversations.clear(); heights.clear();
                revision = current;
            }
            const cached = policies.size;
            if (visit(botId, id, version) >= 0) return true;
            return cached > 0 && policies.size === 16384 && this.checkSources(botId, audience, visited)(id, version);
        };
    }
    purge(botId: string): void {
        for (const row of this.db.query('SELECT id,body FROM conversation_snapshots').all() as {
            id: string;
            body: string;
        }[]) {
            try {
                if (JSON.parse(JSON.parse(row.body).scope)[0] === botId)
                    this.db.query('DELETE FROM conversation_snapshots WHERE id=?').run(row.id);
            }
            catch {
                this.db.query('DELETE FROM conversation_snapshots WHERE id=?').run(row.id);
            }
        }
        for (const table of ['bot_conversations', 'conversation_messages', 'source_policies'])
            this.db.query(`DELETE FROM ${table} WHERE bot_id=?`).run(botId);
    }
}
