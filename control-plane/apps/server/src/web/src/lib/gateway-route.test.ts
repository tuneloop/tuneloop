import { describe, expect, it } from 'vitest'
import { gatewayTabFor } from './gateway-route'

describe('gatewayTabFor', () => {
  it('reads the subtab from the path', () => {
    expect(gatewayTabFor('/gateway/providers')).toBe('providers')
    expect(gatewayTabFor('/gateway/signals')).toBe('signals')
    expect(gatewayTabFor('/gateway/routing')).toBe('routing')
    expect(gatewayTabFor('/gateway/versions')).toBe('versions')
  })

  it('lands the bare tab, and the root, on Providers', () => {
    expect(gatewayTabFor('/gateway')).toBe('providers')
    expect(gatewayTabFor('/gateway/')).toBe('providers')
    expect(gatewayTabFor('/')).toBe('providers')
  })

  it('takes the old top-level paths to the subtab that replaced them', () => {
    expect(gatewayTabFor('/routing')).toBe('routing')
    expect(gatewayTabFor('/publish')).toBe('versions')
  })

  it('is no subtab for a page outside the gateway, or an unknown one inside it', () => {
    expect(gatewayTabFor('/usage')).toBeNull()
    expect(gatewayTabFor('/gateway/publish')).toBe('providers')
  })
})
