import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const html = readFileSync(new URL('../scripts/hire-page.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)![1];
const key = Buffer.alloc(32, 255).toString('base64');

function openPage(hash: string, search = '', pathname = '/hire/ABCD2345-EFGH2345') {
  const elements = new Map<string, any>();
  const sockets: any[] = [];
  const context = createContext({
    TextEncoder, TextDecoder, Uint8Array, atob, btoa,
    location: { pathname, hash, search, protocol: 'https:', host: 'chat.example' },
    document: { getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, { value: '', style: {}, dataset: {}, addEventListener() {}, scrollHeight: 10 });
      return elements.get(id);
    } },
    window: { addEventListener() {} },
    setTimeout: () => 1, clearTimeout() {},
    WebSocket: class {
      url: string;
      sent: unknown[] = [];
      constructor(url: string) { this.url = url; sockets.push(this); }
      send(data: string) { this.sent.push(JSON.parse(data)); }
    },
  });
  runInContext(script, context);
  return { elements, sockets, context };
}

test('landing page accepts the exact percent-encoded 32-byte key produced by realClient', () => {
  const { sockets, context } = openPage(`#k=${encodeURIComponent(key)}`);
  expect(sockets).toHaveLength(1);
  expect(runInContext('Array.from(S.key)', context)).toEqual([...Buffer.alloc(32, 255)]);
  expect(sockets[0].url).toBe('wss://chat.example/guest');
  sockets[0].onopen();
  expect(sockets[0].sent).toEqual([{ type: 'guest-hello', code: 'ABCD2345-EFGH2345' }]);
  expect(JSON.stringify(sockets[0].sent)).not.toContain(key);
});

test('landing page still accepts existing raw base64 share links', () => {
  expect(openPage(`#k=${key}`).sockets).toHaveLength(1);
});

test('landing page joins invitations containing the Relay alphabet digits 8 and 9', () => {
  for (const code of ['AB89-XY98', '8888-9999', 'ABCD2389-EFGH9823']) {
    const { sockets } = openPage(`#k=${encodeURIComponent(key)}`, '', `/hire/${code}`);
    expect(sockets).toHaveLength(1);
    sockets[0].onopen();
    expect(sockets[0].sent).toEqual([{ type: 'guest-hello', code }]);
  }
});

test('landing page rejects codes with characters excluded by the invite contract', () => {
  expect(openPage(`#k=${key}`, '', '/hire/AB01-XY23').sockets).toHaveLength(0);
});

test('landing page rejects missing, malformed and non-32-byte fragment keys before connecting', () => {
  for (const hash of ['', '#k=%FF', '#k=not-base64', '#k=' + btoa('short'), `#k=${key}&k=${key}`]) {
    const { elements, sockets } = openPage(hash);
    expect(sockets).toHaveLength(0);
    expect(elements.get('log').innerHTML).toContain('邀请信息不完整');
    expect(elements.get('log').innerHTML).not.toContain(key);
  }
  expect(openPage('', `?k=${key}`).sockets).toHaveLength(0);
});
