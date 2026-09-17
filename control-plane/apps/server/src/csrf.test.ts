/**
 * The cross-origin refusal.
 *
 * Mostly a pure test, because what it decides is a combination of three
 * headers and a method -- there is nothing about routing in it. The one
 * injected request is there to prove the hook is actually wired in front of
 * the routes, which a pure test of `checkCsrf` cannot say.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkCsrf } from './csrf'
import { createHarness, signup, as, type Harness, type Session } from './routes/harness'

const base = {
  origin: undefined,
  secFetchSite: undefined,
  host: 'cp.example',
  forwardedProto: undefined,
  expectedOrigin: null as string | null,
}

describe('checkCsrf', () => {
  it('lets every safe method through, whatever the origin says', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(checkCsrf({ ...base, method, origin: 'https://evil.test' }).ok).toBe(true)
    }
  })

  it('refuses a write whose Origin names somewhere else', () => {
    const v = checkCsrf({ ...base, method: 'POST', origin: 'https://evil.test' })
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('evil.test')
  })

  it('allows a write whose Origin is this host', () => {
    expect(checkCsrf({ ...base, method: 'POST', origin: 'https://cp.example' }).ok).toBe(true)
  })

  it('ignores the scheme when the origin was not configured', () => {
    // A deployment terminating TLS at a proxy sees http:// on the inside while
    // the browser sends https://. Refusing that would break every real install
    // and catch nothing -- the host is what identifies the site.
    expect(checkCsrf({ ...base, method: 'POST', origin: 'https://cp.example' }).ok).toBe(true)
  })

  it('compares against the configured origin when there is one', () => {
    const cfg = { ...base, expectedOrigin: 'https://control.example', host: 'internal-svc:4400' }
    expect(checkCsrf({ ...cfg, method: 'POST', origin: 'https://control.example' }).ok).toBe(true)
    expect(checkCsrf({ ...cfg, method: 'POST', origin: 'https://internal-svc:4400' }).ok).toBe(false)
  })

  it('allows a write with no Origin at all', () => {
    // Not a browser: `curl`, a test injection, a script. None of them has the
    // victim's cookie to forge with, so refusing would cost every non-browser
    // caller and buy nothing.
    expect(checkCsrf({ ...base, method: 'POST' }).ok).toBe(true)
  })

  it('refuses a cross-site fetch even when the Origin agrees', () => {
    const v = checkCsrf({
      ...base,
      method: 'POST',
      origin: 'https://cp.example',
      secFetchSite: 'cross-site',
    })
    expect(v.ok).toBe(false)
  })

  it('refuses a write it cannot place at all', () => {
    expect(checkCsrf({ ...base, method: 'POST', origin: 'https://evil.test', host: undefined }).ok).toBe(false)
  })
})

describe('the hook in front of the routes', () => {
  let h: Harness
  let session: Session

  beforeAll(async () => {
    h = await createHarness()
    session = await signup(h.app, { email: 'csrf@example.test', orgName: 'CSRF Co' })
  }, 120_000)

  afterAll(async () => {
    await h?.close()
  })

  it('refuses a forged write before it reaches the handler', async () => {
    const res = await as(h.app, session, {
      method: 'POST',
      url: '/api/org/name',
      payload: { name: 'Forged' },
      headers: { origin: 'https://evil.test' },
    })
    expect(res.statusCode).toBe(403)
    // And the name is unchanged -- the refusal happened before the write, not
    // after it.
    const org = await as(h.app, session, { method: 'GET', url: '/api/org' })
    expect((org.json() as { name: string }).name).toBe('CSRF Co')
  })

  it('allows a write from its own origin', async () => {
    const res = await as(h.app, session, {
      method: 'POST',
      url: '/api/org/name',
      payload: { name: 'Renamed Properly' },
      headers: { origin: 'https://cp.example' },
    })
    expect(res.statusCode).toBe(200)
  })
})
