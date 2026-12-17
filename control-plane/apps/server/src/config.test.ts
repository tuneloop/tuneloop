/**
 * Boot configuration: the sandbox providers a deployment offers
 * (`SANDBOX_PROVIDERS`, docs/internal/session-analytics.md, E5 "Setup").
 *
 * Modal is not the deployment's to offer: it needs only an organization's own
 * token, so it is offered everywhere, on top of whatever this lists.
 */
import { describe, expect, it } from 'vitest'
import { loadServerConfig, resolveGatewayOrigin } from './config'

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
    expect(withImage(undefined).defaultBaseImage).toBe('ghcr.io/tuneloop/sandbox:2')
    expect(withImage(' ').defaultBaseImage).toBe('ghcr.io/tuneloop/sandbox:2')
  })

  it('names a deployment’s own, as the mining service’s does', () => {
    expect(withImage(' registry.internal/sandbox:7 ').defaultBaseImage).toBe('registry.internal/sandbox:7')
  })
})

describe('PUBLIC_GATEWAY_URL and resolveGatewayOrigin', () => {
  it('reads PUBLIC_GATEWAY_URL without trailing slashes, or null when absent', () => {
    expect(loadServerConfig({ DATABASE_URL: 'postgres://cp.test/db' }).publicGatewayUrl).toBeNull()
    expect(
      loadServerConfig({
        DATABASE_URL: 'postgres://cp.test/db',
        PUBLIC_GATEWAY_URL: 'https://gateway.acme.example///',
      }).publicGatewayUrl,
    ).toBe('https://gateway.acme.example')
  })

  it('prefers PUBLIC_GATEWAY_URL, rewrites a Docker service hostname on loopback, and otherwise uses gatewayUrl', () => {
    expect(
      resolveGatewayOrigin('http://localhost:4400', {
        publicGatewayUrl: 'https://gw.acme.example',
        gatewayUrl: 'http://gateway:4318',
      }),
    ).toBe('https://gw.acme.example')

    // Docker compose with TUNELOOP_GATEWAY_URL=http://gateway:4318 opened at localhost or 127.0.0.1:
    expect(
      resolveGatewayOrigin('http://localhost:4400', {
        publicGatewayUrl: null,
        gatewayUrl: 'http://gateway:4318',
      }),
    ).toBe('http://localhost:4318')
    expect(
      resolveGatewayOrigin('http://127.0.0.1:4400', {
        publicGatewayUrl: null,
        gatewayUrl: 'http://gateway:4318',
      }),
    ).toBe('http://127.0.0.1:4318')

    // Local dev with TUNELOOP_GATEWAY_URL=http://127.0.0.1:4318:
    expect(
      resolveGatewayOrigin('http://localhost:4400', {
        publicGatewayUrl: null,
        gatewayUrl: 'http://127.0.0.1:4318',
      }),
    ).toBe('http://127.0.0.1:4318')
  })
})

describe('OPEN_SIGNUP', () => {
  const withOpenSignup = (value: string | undefined) =>
    loadServerConfig({
      DATABASE_URL: 'postgres://cp.test/db',
      ...(value === undefined ? {} : { OPEN_SIGNUP: value }),
    }).openSignup

  it('defaults to false and turns on only for true or 1', () => {
    expect(withOpenSignup(undefined)).toBe(false)
    expect(withOpenSignup('')).toBe(false)
    expect(withOpenSignup('false')).toBe(false)
    expect(withOpenSignup('0')).toBe(false)
    expect(withOpenSignup('true')).toBe(true)
    expect(withOpenSignup(' TRUE ')).toBe(true)
    expect(withOpenSignup('1')).toBe(true)
  })
})
