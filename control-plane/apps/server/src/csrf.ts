/**
 * Cross-site request forgery defence, beyond `SameSite=Lax`.
 *
 * The borrowed pattern rests entirely on the cookie's `SameSite=Lax`, and its
 * own `TBD.md` records that as an accepted risk. Two gaps make it the wrong
 * risk to accept in a control plane: **any host under the same registrable
 * domain counts as same-site**, so one compromised subdomain can post to this
 * one with the operator's cookie attached; and Lax says nothing about a
 * mutating GET, which nothing structurally prevents somebody adding later.
 * What a successful forgery buys here is a minted gateway key or a republished
 * routing table, so the defence is worth its twenty lines.
 *
 * The rule, in one sentence: **a mutating request whose `Origin` names
 * somewhere other than this server is refused.**
 *
 * Why that is sufficient, and why the absent case is allowed. Every major
 * browser has sent `Origin` on cross-origin form posts and `fetch` for years,
 * so a forged request from a browser carries one. A request with no `Origin`
 * at all is not a browser navigating -- it is `curl`, a test injection, or a
 * script -- and none of those has the victim's cookie to forge with. Refusing
 * the absent case would therefore buy nothing and break every non-browser
 * caller.
 *
 * `Sec-Fetch-Site` is checked as well, where the browser sends it: it names
 * the relationship directly rather than by string comparison, so it catches
 * `cross-site` even in the case where `Origin` was somehow made to agree.
 */
import type { FastifyRequest } from 'fastify'

/** Methods that cannot change anything, and so need no check. */
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

export interface CsrfVerdict {
  ok: boolean
  /** Why it was refused -- logged, never returned to the caller. */
  reason?: string
}

/**
 * Decide, from the parts of a request that matter. Split out from the hook so
 * it can be tested without a server: the interesting cases are header
 * combinations, not routing.
 *
 * `expectedOrigin` is the configured public origin when there is one. When
 * there is not, the request's own `Host` is used -- which is not circular. A
 * browser sets `Host` to the name it was asked to reach and `Origin` to the
 * page that asked; an attacker controls the second and not the first, so
 * comparing them is exactly the question being asked.
 */
export function checkCsrf(input: {
  method: string
  origin: string | undefined
  secFetchSite: string | undefined
  host: string | undefined
  forwardedProto: string | undefined
  expectedOrigin: string | null
}): CsrfVerdict {
  if (SAFE.has(input.method.toUpperCase())) return { ok: true }

  if (input.secFetchSite === 'cross-site') {
    return { ok: false, reason: 'Sec-Fetch-Site: cross-site' }
  }

  const origin = input.origin
  // No Origin at all: not a browser with an ambient cookie. See the module note.
  if (!origin || origin === 'null') return { ok: true }

  const expected = input.expectedOrigin ?? derivedOrigin(input.host, input.forwardedProto)
  if (!expected) return { ok: false, reason: 'no Host to compare the Origin against' }

  // Compare hosts rather than whole origins when the scheme was not configured:
  // a deployment terminating TLS at a proxy sees http:// on the inside while
  // the browser sends https://, and refusing that would break every real
  // install for no gain -- the host is what identifies the site.
  if (sameOrigin(origin, expected)) return { ok: true }
  return { ok: false, reason: `Origin ${origin} does not match ${expected}` }
}

function derivedOrigin(host: string | undefined, forwardedProto: string | undefined): string | null {
  if (!host) return null
  const proto = forwardedProto?.split(',')[0]?.trim() || 'http'
  return `${proto}://${host}`
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    return ua.host === ub.host
  } catch {
    return false
  }
}
