import { describe, expect, it } from 'vitest'
import { parseDiff } from './diff'

const PATCH = [
  'diff --git a/src/users.ts b/src/users.ts',
  'index 1a2b3c4..5d6e7f8 100644',
  '--- a/src/users.ts',
  '+++ b/src/users.ts',
  '@@ -10,3 +10,4 @@ export async function listUsers(db) {',
  '   const rows = await db.all(q)',
  '-  return rows',
  '+  const page = rows.slice(0, limit)',
  '+  return { page, nextCursor: page.at(-1)?.id }',
  ' }',
  '\\ No newline at end of file',
  'diff --git a/src/legacy/paging.ts b/src/legacy/paging.ts',
  'deleted file mode 100644',
  'index 9f8e7d6..0000000',
  '--- a/src/legacy/paging.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-export const OLD = 1',
  '-export const OLDER = 2',
  'diff --git a/logo.png b/logo.png',
  'Binary files a/logo.png and b/logo.png differ',
  '',
].join('\n')

describe('parseDiff', () => {
  const files = parseDiff(PATCH)

  it('splits a patch into its files, each with what it added and removed', () => {
    expect(files.map((f) => [f.path, f.adds, f.dels, f.binary])).toEqual([
      ['src/users.ts', 2, 1, false],
      ['src/legacy/paging.ts', 0, 2, false],
      ['logo.png', 0, 0, true],
    ])
  })

  it('numbers each line on the side it is on', () => {
    expect(files[0]!.lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ['hunk', null, null],
      ['ctx', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
      ['ctx', 12, 13],
    ])
  })

  it("takes a removed '-- ' line and an added '++ ' line inside a hunk for lines, not headers", () => {
    const sql = parseDiff(
      'diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new comment\n select 1\n',
    )
    expect(sql.map((f) => [f.path, f.adds, f.dels])).toEqual([['q.sql', 1, 1]])
    expect(sql[0]!.lines.slice(1).map((l) => [l.kind, l.text])).toEqual([
      ['del', '-- old comment'],
      ['add', '++ new comment'],
      ['ctx', 'select 1'],
    ])
  })

  it('reads a patch with no git header by its file names', () => {
    const plain = parseDiff('--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n')
    expect(plain.map((f) => [f.path, f.adds, f.dels])).toEqual([['x.txt', 1, 1]])
  })
})
