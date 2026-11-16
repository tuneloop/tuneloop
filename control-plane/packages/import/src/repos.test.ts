import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoName, repoOfRemote } from './repos'

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../../mining/tests/fixtures/remote-names.json'), 'utf8'),
) as { cases: Array<[string | null, string | null]> }

describe("a repo's mirror name", () => {
  it('is named from its remote as mining names it', () => {
    expect(fixture.cases.map(([remote]) => repoOfRemote(remote))).toEqual(fixture.cases.map(([, name]) => name))
  })

  it('with no remote, is local to the machine and named for its folder', () => {
    const machine = 'ab'.repeat(16)
    expect(repoName({ remote: null, machineId: machine, folder: 'scratch' })).toBe(
      `local/${machine.slice(0, 12)}/scratch`,
    )
    expect(repoName({ remote: '/Users/me/bare.git', machineId: machine, folder: 'My Project (old)' })).toBe(
      `local/${machine.slice(0, 12)}/My-Project-old`,
    )
    expect(repoName({ remote: 'git@github.com:acme/app.git', machineId: machine, folder: 'x' })).toBe('acme/app')
    expect(repoName({ remote: null, machineId: 'not hex', folder: 'scratch' })).toBeNull()
    expect(repoName({ remote: null, machineId: machine, folder: '..' })).toBeNull()
  })
})
