import { describe, expect, it } from 'vitest'
import { options } from './cli'

const base = ['--server', 'http://cp:4400/', '--token', 'tl_imp_x']

describe('the command line', () => {
  it('sweeps every harness unless told which', () => {
    expect(options(base)).toMatchObject({ server: 'http://cp:4400', token: 'tl_imp_x', sources: undefined })
    expect(options([...base, '--harness', 'all']).sources).toBeUndefined()
    expect(options([...base, '--harness', 'codex,pi']).sources).toEqual(['codex', 'pi'])
  })

  it('takes --dir repeated or comma-separated', () => {
    expect(options([...base, '--dir', '~/work', '--dir', '/a,/b']).dirs).toEqual(['~/work', '/a', '/b'])
  })

  it('refuses a harness it does not know, and a missing server or token', () => {
    expect(() => options([...base, '--harness', 'cursor'])).toThrow(/cursor/)
    expect(() => options(['--token', 't'])).toThrow(/--server/)
  })

  it('reads the counts', () => {
    expect(options([...base, '--since', '14', '--limit', '5', '--dry-run'])).toMatchObject({
      sinceDays: 14,
      limit: 5,
      dryRun: true,
    })
  })
})
