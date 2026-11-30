/**
 * The GitHub client's pull request reads, against a local stand-in for the
 * API: the version they ask for, and the merge commit they read.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { githubClient } from './github'

let server: Server
let base: string
const asked: Array<{ url: string; headers: IncomingHttpHeaders }> = []

const PULL = {
  number: 245,
  title: 'Artifacts',
  state: 'closed',
  draft: false,
  user: { login: 'octocat' },
  html_url: 'https://github.com/acme/widgets/pull/245',
  head: { ref: 'artifacts', sha: 'h'.repeat(40) },
  base: { ref: 'main' },
  merge_commit_sha: 'm'.repeat(40),
  created_at: '2026-11-28T06:11:30Z',
  updated_at: '2026-11-29T02:20:31Z',
  closed_at: '2026-11-29T02:13:48Z',
  merged_at: '2026-11-29T02:13:48Z',
}

beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push({ url: req.url ?? '', headers: req.headers })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url?.includes('/pulls?') ? [PULL] : PULL))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

describe('pull request reads', () => {
  // GitHub's 2026-03-10 version leaves merge_commit_sha out of a pull request (checked 2026-11-30 with an App's
  // installation token); content match needs it to know what a merged PR changed.
  it('ask for the API version that still names a merged PR’s merge commit, and read it', async () => {
    asked.length = 0
    const github = githubClient(base)
    const [listed] = await github.pullsPage('t', 'acme', 'widgets', 1)
    const one = await github.pull('t', 'acme', 'widgets', 245)
    expect(listed!.mergeCommitSha).toBe('m'.repeat(40))
    expect(one!.mergeCommitSha).toBe('m'.repeat(40))
    expect(asked.map((a) => a.headers['x-github-api-version'])).toEqual(['2022-11-28', '2022-11-28'])
  })
})
