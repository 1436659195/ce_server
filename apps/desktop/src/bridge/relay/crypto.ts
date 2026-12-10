import nacl from 'tweetnacl';

export interface KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export function generateKeyPair(): KeyPair {
  const kp = nacl.box.keyPair();
  return { publicKey: kp.publicKey, privateKey: kp.secretKey };
}

export function sharedSecret(myPrivateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  return nacl.box.before(peerPublicKey, myPrivateKey);
}

export function randomBytes(len: number): Uint8Array {
  return nacl.randomBytes(len);
}

export function seal(sharedKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const ct = nacl.secretbox(plaintext, nonce, sharedKey);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce, 0);
  out.set(ct, nonce.length);
  return out;
}

export function open(sharedKey: Uint8Array, sealed: Uint8Array): Uint8Array {
  const n = nacl.secretbox.nonceLength;
  const nonce = sealed.subarray(0, n);
  const ct = sealed.subarray(n);
  const pt = nacl.secretbox.open(ct, nonce, sharedKey);
  if (!pt) throw new Error('解密失败：密文被篡改或密钥不匹配');
  return pt;
}
