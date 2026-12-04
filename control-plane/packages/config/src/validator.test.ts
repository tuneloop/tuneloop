/**
 * The gateway client's price call, against the gateway's `POST /internal/price`
 * (crates/gateway/src/app.rs, `price_calls`): what it sends, and what it makes
 * of the answer. The route itself is pinned by the gateway's own tests.
 */
import { describe, expect, it } from 'vitest'
import { httpValidator, ValidatorUnavailable, type PricedCall } from './validator'

const usage = { input: 10, output: 5, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 }
const calls: PricedCall[] = [
  { model: 'claude-opus-5-5', usage },
  { model: 'big-pickle', usage },
]

function answering(body: unknown) {
  const asked: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    asked.push({ url, init })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { asked, client: httpValidator({ baseUrl: 'http://gw:4000/', token: 't0k', fetchImpl }) }
}

describe('pricing calls through the gateway', () => {
  it('posts the calls with its token, and reads each figure, a model it cannot price as none', async () => {
    const { asked, client } = answering({ calls: [{ usd: 0.0003 }, { usd: null }], tableVersion: 'v' })
    expect(await client.price(calls)).toEqual([0.0003, null])
    expect(asked[0]!.url).toBe('http://gw:4000/internal/price')
    expect((asked[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer t0k')
    expect(JSON.parse(String(asked[0]!.init.body))).toEqual({ calls })
  })

  it('takes an answer that does not price every call as the gateway being broken', async () => {
    const { client } = answering({ calls: [{ usd: 1 }] })
    await expect(client.price(calls)).rejects.toBeInstanceOf(ValidatorUnavailable)
  })
})

describe('reconciling the gateway immediately', () => {
  it('posts to /internal/config/reconcile with the derived bearer token', async () => {
    const { asked, client } = answering({ ok: true })
    await client.reconcile()
    expect(asked).toHaveLength(1)
    expect(asked[0]!.url).toBe('http://gw:4000/internal/config/reconcile')
    expect(asked[0]!.init.method).toBe('POST')
    expect((asked[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer t0k')
    expect(JSON.parse(String(asked[0]!.init.body))).toEqual({})
  })

  it('surfaces a non-200 answer as ValidatorUnavailable', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
    const client = httpValidator({ baseUrl: 'http://gw:4000', token: 't0k', fetchImpl })
    await expect(client.reconcile()).rejects.toBeInstanceOf(ValidatorUnavailable)
  })
})
