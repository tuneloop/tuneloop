/**
 * Boot configuration: the sandbox providers a deployment offers
 * (`SANDBOX_PROVIDERS`, docs/session-analytics.md, E5 "Setup").
 *
 * Modal is not the deployment's to offer: it needs only an organization's own
 * token, so it is offered everywhere, on top of whatever this lists.
 */
import { describe, expect, it } from 'vitest'
import { loadServerConfig } from './config'

const withProviders = (value: string | undefined) =>
  loadServerConfig({
    DATABASE_URL: 'postgres://cp.test/db',
    ...(value === undefined ? {} : { SANDBOX_PROVIDERS: value }),
  })

describe('SANDBOX_PROVIDERS', () => {
  it('offers none when unset or empty', () => {
    expect(withProviders(undefined).sandboxProviders).toEqual([])
    expect(withProviders('').sandboxProviders).toEqual([])
    expect(withProviders(' , ').sandboxProviders).toEqual([])
  })

  it('reads a comma list of kubernetes and docker, in its order, once each', () => {
    expect(withProviders('kubernetes').sandboxProviders).toEqual(['kubernetes'])
    expect(withProviders(' docker, Kubernetes ,docker').sandboxProviders).toEqual(['docker', 'kubernetes'])
  })

  it('refuses anything else at boot, rather than offering less than was meant', () => {
    expect(() => withProviders('kubernets')).toThrow(/SANDBOX_PROVIDERS.*kubernets/)
    // Modal is always offered; naming it here says the operator thinks otherwise.
    expect(() => withProviders('docker,modal')).toThrow(/Modal is always offered/)
  })
})

describe('SANDBOX_BASE_IMAGE', () => {
  const withImage = (value: string | undefined) =>
    loadServerConfig({
      DATABASE_URL: 'postgres://cp.test/db',
      ...(value === undefined ? {} : { SANDBOX_BASE_IMAGE: value }),
    })

  it('is our published image when unset or empty', () => {
    expect(withImage(undefined).defaultBaseImage).toBe('ghcr.io/tuneloop/sandbox:1')
    expect(withImage(' ').defaultBaseImage).toBe('ghcr.io/tuneloop/sandbox:1')
  })

  it('names a deployment’s own, as the mining service’s does', () => {
    expect(withImage(' registry.internal/sandbox:7 ').defaultBaseImage).toBe('registry.internal/sandbox:7')
  })
})
