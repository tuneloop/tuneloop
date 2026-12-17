/**
 * The import client this deployment hands out (docs/internal/local-session-import.md, piece 2): `packages/import-client`,
 * bundled by the build into `dist/import-client/cli.js`, packed here as the npm tarball `npx` installs from a URL.
 *
 * **Its file name carries its content hash.** npx keeps what it installed from a URL under that URL, so a client
 * served under a fixed name would never be fetched again; a hash in the name makes every build's client a new URL,
 * and the page always shows the one this server holds.
 *
 * **The tarball is made in memory, the same bytes every time** (fixed times and owners), so its hash names its
 * content rather than the moment it was packed.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { CLIENT_NAME, CLIENT_VERSION } from '@tuneloop/cp-import-client/version'

export interface ImportClient {
  /** `tuneloop-import-<hash>.tgz`: the path under `/api/import/client/` it is served at. */
  file: string
  tgz: Buffer
  version: string
}

/** One ustar entry: a 512-byte header, then the content padded to a whole block. */
function entry(name: string, body: Buffer, mode: number): Buffer {
  const header = Buffer.alloc(512)
  const put = (value: string, at: number, len: number) => header.write(value, at, len, 'utf8')
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0'
  put(name, 0, 100)
  put(octal(mode, 8), 100, 8)
  put(octal(0, 8), 108, 8) // uid
  put(octal(0, 8), 116, 8) // gid
  put(octal(body.length, 12), 124, 12)
  put(octal(0, 12), 136, 12) // mtime: fixed, so the bytes are
  put('        ', 148, 8) // the checksum counts its own field as spaces
  put('0', 156, 1) // a regular file
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  let sum = 0
  for (const b of header) sum += b
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512)
  return Buffer.concat([header, body, pad])
}

/** The client as a package: its manifest and its one file, under `package/` as npm packs them. */
export function packClient(cli: Buffer): ImportClient {
  const manifest = {
    name: CLIENT_NAME,
    version: CLIENT_VERSION,
    description: 'Upload the coding-agent sessions on this machine to a Tuneloop control plane.',
    type: 'module',
    bin: { [CLIENT_NAME]: 'cli.js' },
    engines: { node: '>=22' },
    license: 'MIT',
  }
  const tar = Buffer.concat([
    entry('package/package.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'), 0o644),
    entry('package/cli.js', cli, 0o755),
    Buffer.alloc(1024), // two empty blocks end the archive
  ])
  const tgz = gzipSync(tar)
  const hash = createHash('sha256').update(tgz).digest('hex').slice(0, 12)
  return { file: `${CLIENT_NAME}-${hash}.tgz`, tgz, version: CLIENT_VERSION }
}

/** The built client, found by walking up from this module as the SPA is: `dist/` in the image, `src/` under tsx. */
export function loadImportClient(): ImportClient | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    for (const path of [join(dir, 'import-client', 'cli.js'), join(dir, 'dist', 'import-client', 'cli.js')]) {
      if (existsSync(path)) return packClient(readFileSync(path))
    }
    dir = dirname(dir)
  }
  return null
}
