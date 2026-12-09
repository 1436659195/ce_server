import { describe, expect, it } from 'vitest';
import { generateKeyPair, open, seal, sharedSecret } from '@/bridge/relay/crypto';
import { decodeFrame, encodeFrame, FrameType } from '@/bridge/relay/frame';
import { parseConnectionCode } from '@/bridge/relay/qrParse';
import { terminalStreams } from '@/bridge/relay/terminalStreams';

describe('E2E relay protocol stack', () => {
  it('round-trips X25519 ECDH + XSalsa20-Poly1305 frames matching ce-server', () => {
    const cli = generateKeyPair();
    const desk = generateKeyPair();
    const skCli = sharedSecret(cli.privateKey, desk.publicKey);
    const skDesk = sharedSecret(desk.privateKey, cli.publicKey);

    const plain = new TextEncoder().encode(JSON.stringify({ op: 'host.metrics' }));
    const wire = encodeFrame({ type: FrameType.RPCReq, reqId: 'r1', payload: seal(skDesk, plain) });
    const decoded = decodeFrame(wire);
    expect(decoded.type).toBe(FrameType.RPCReq);
    expect(decoded.reqId).toBe('r1');
    const decrypted = new TextDecoder().decode(open(skCli, decoded.payload));
    expect(JSON.parse(decrypted)).toEqual({ op: 'host.metrics' });
  });

  it('parses valid ce QR connection code JSON and rejects invalid payloads', () => {
    const valid = parseConnectionCode('{"r":"wss://relay.example/ws","s":"sid1","k":"pub1","t":"tok1","n":"Win-Studio","p":"win32"}');
    expect(valid).toEqual({
      url: 'wss://relay.example/ws',
      sid: 'sid1',
      cliPub: 'pub1',
      token: 'tok1',
      name: 'Win-Studio',
      platform: 'win32',
    });
    expect(parseConnectionCode('not-json')).toBeNull();
    expect(parseConnectionCode('{"r":"only-url"}')).toBeNull();
  });

  it('buffers and replays terminal ANSI chunks across subscribers', () => {
    const out: string[] = [];
    terminalStreams.reset('m1', '1');
    terminalStreams.write('m1', '1', '\x1b[32mhello\x1b[0m ');
    const unsub = terminalStreams.subscribe('m1', '1', (s) => out.push(s));
    terminalStreams.write('m1', '1', 'world');
    unsub();
    expect(out.join('')).toBe('\x1b[32mhello\x1b[0m world');
  });
});
