import { base64ToBytes, bytesToBase64 } from './base64';

export enum FrameType {
  TermStdin = 0,
  TermOutput = 1,
  RPCReq = 2,
  RPCResp = 3,
  Control = 4,
  ButlerStdin = 5,
  ButlerOutput = 6,
  AgentEvent = 7,
  PairReject = 8,
  GroupFrame = 9,
}

export interface Frame {
  type: FrameType;
  sid?: string;
  reqId?: string;
  payload: Uint8Array;
  targetPhoneId?: string;
  sourcePhoneId?: string;
}

interface WireFrame {
  type: FrameType;
  sid?: string;
  reqId?: string;
  payload: string;
  targetPhoneId?: string;
  sourcePhoneId?: string;
}

export function encodeFrame(f: Frame): string {
  const wire: WireFrame = { type: f.type, payload: bytesToBase64(f.payload) };
  if (f.sid !== undefined) wire.sid = f.sid;
  if (f.reqId !== undefined) wire.reqId = f.reqId;
  if (f.targetPhoneId !== undefined) wire.targetPhoneId = f.targetPhoneId;
  if (f.sourcePhoneId !== undefined) wire.sourcePhoneId = f.sourcePhoneId;
  return JSON.stringify(wire);
}

export function decodeFrame(raw: string): Frame {
  const o = JSON.parse(raw) as WireFrame;
  return {
    type: o.type,
    sid: o.sid,
    reqId: o.reqId,
    payload: base64ToBytes(o.payload),
    targetPhoneId: o.targetPhoneId,
    sourcePhoneId: o.sourcePhoneId,
  };
}
