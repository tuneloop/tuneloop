import { createCipheriv } from 'node:crypto'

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

const vectors = {
  key: KEY,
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
