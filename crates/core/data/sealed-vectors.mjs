import { createCipheriv, createHmac } from 'node:crypto'

// Throwaway key, committed beside the vector on purpose: this pins the wire
// format, not a secret.
const KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'

function seal(plaintext, aad, nonceHex) {
  const iv = Buffer.from(nonceHex, 'hex')
  const c = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv)
  c.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([c.update(plaintext, 'utf8'), c.final()])
  // THE hazard: Node hands the tag back separately. RustCrypto expects it
  // appended. Concat explicitly.
  const tag = c.getAuthTag()
  return {
    nonce: nonceHex,
    ciphertext: Buffer.concat([body, tag]).toString('hex'),
    key_version: 1,
  }
}

// A secondary secret derived from the same key, for a purpose that is not
// encryption: the control plane proves it holds TUNELOOP_CONFIG_KEY when it
// posts a candidate configuration to the gateway's validator. There is only one
// spelling of HMAC-SHA256 over a key and a byte string, so this is far less
// hazardous than the tag placement above -- and it is pinned here anyway,
// because "it is obviously the same on both sides" is what was said about the
// GCM tag.
function derive(label) {
  return createHmac('sha256', Buffer.from(KEY, 'hex')).update(label, 'utf8').digest('hex')
}

const vectors = {
  key: KEY,
  tokens: [
    { label: 'tuneloop-validator-v1', token: derive('tuneloop-validator-v1') },
    { label: '', token: derive('') },
  ],
  cases: [
    { name: 'api_key', aad: 'org_2abc', plaintext: 'sk-ant-api03-EXAMPLE-not-a-real-key',
      ...seal('sk-ant-api03-EXAMPLE-not-a-real-key', 'org_2abc', '101112131415161718191a1b') },
    { name: 'empty_plaintext', aad: 'org_2abc', plaintext: '',
      ...seal('', 'org_2abc', '202122232425262728292a2b') },
    { name: 'unicode', aad: 'org_2abc', plaintext: 'clé-🔐-secret',
      ...seal('clé-🔐-secret', 'org_2abc', '303132333435363738393a3b') },
    { name: 'other_org', aad: 'org_9zzz', plaintext: 'sk-other-org',
      ...seal('sk-other-org', 'org_9zzz', '404142434445464748494a4b') },
  ],
}
console.log(JSON.stringify(vectors, null, 2))
