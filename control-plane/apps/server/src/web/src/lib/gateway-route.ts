/**
 * The Gateway tab's subtabs, and which one a path shows.
 *
 * Providers, Signals and Routing are the three places the configuration is
 * edited; Versions is what was published from them. `/routing` and `/publish`
 * were top-level tabs before these were gathered under one, so an old link or
 * bookmark lands on the subtab that replaced it.
 */
export const GATEWAY_TABS = [
  { tab: 'providers', label: 'Providers' },
  { tab: 'signals', label: 'Signals' },
  { tab: 'routing', label: 'Routing' },
  { tab: 'versions', label: 'Versions' },
] as const

export type GatewayTab = (typeof GATEWAY_TABS)[number]['tab']

export function gatewayPath(tab: GatewayTab): string {
  return `/gateway/${tab}`
}

/** The subtab a path shows, or null for a path outside the Gateway tab. */
export function gatewayTabFor(path: string): GatewayTab | null {
  if (path === '/') return 'providers'
  if (path === '/routing') return 'routing'
  if (path === '/publish') return 'versions'
  if (path !== '/gateway' && !path.startsWith('/gateway/')) return null
  const sub = path.slice('/gateway/'.length)
  return GATEWAY_TABS.find((entry) => entry.tab === sub)?.tab ?? 'providers'
}
