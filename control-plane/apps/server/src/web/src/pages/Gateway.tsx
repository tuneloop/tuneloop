/**
 * The Gateway tab: everything that is published to the gateway, the bar that
 * publishes it, the keys that reach it, and what the traffic through it did.
 *
 * One `ConfigProvider` for all the subtabs, so the draft is loaded once and the
 * Publish bar, the subtab dots and the page underneath read the same copy of
 * it. A subtab with unpublished changes carries a dot, so the bar's "in
 * Providers and Routing" can be followed to the place.
 *
 * Keys and Usage are not part of what gets published -- a minted key starts
 * working on its own -- so the bar stays off them, where a Publish button
 * beside Mint would read as a step minting needs.
 */
import { PublishBar } from '@/components/PublishBar'
import { ConfigProvider, useConfig } from '@/config-state'
import { GATEWAY_TABS, gatewayPath, type GatewayTab } from '@/lib/gateway-route'
import { Keys } from '@/pages/Keys'
import { Providers } from '@/pages/Providers'
import { Routing, Signals } from '@/pages/Routing'
import { Usage } from '@/pages/Usage'
import { Versions } from '@/pages/Versions'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'

const OUTSIDE_PUBLISH: ReadonlySet<GatewayTab> = new Set(['keys', 'usage'])

export function Gateway({ tab }: { tab: GatewayTab }) {
  return (
    <ConfigProvider>
      <div className="flex flex-col gap-5">
        <SubtabNav tab={tab} />
        {OUTSIDE_PUBLISH.has(tab) ? null : <PublishBar />}
        {tab === 'signals' ? (
          <Signals />
        ) : tab === 'routing' ? (
          <Routing />
        ) : tab === 'versions' ? (
          <Versions />
        ) : tab === 'keys' ? (
          <Keys />
        ) : tab === 'usage' ? (
          <Usage />
        ) : (
          <Providers />
        )}
      </div>
    </ConfigProvider>
  )
}

function SubtabNav({ tab }: { tab: GatewayTab }) {
  const { draft } = useConfig()
  const changed = new Set<string>(draft?.unpublished ?? [])
  return (
    <nav className="flex flex-wrap items-center gap-1" aria-label="Gateway">
      {GATEWAY_TABS.map(({ tab: to, label }) => (
        <span key={to} className="contents">
          {to === 'keys' && <span aria-hidden className="mx-1.5 h-5 w-px bg-border" />}
          <button
            onClick={() => navigate(gatewayPath(to))}
            aria-current={tab === to ? 'page' : undefined}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-control border px-3.5 py-1.5 font-heading text-[14px] transition-colors',
              tab === to
                ? 'border-border bg-surface font-semibold text-fg shadow-[0_1px_2px_rgba(16,24,40,0.05)]'
                : 'border-transparent font-medium text-muted-fg hover:text-fg',
            )}
          >
            {label}
            {changed.has(to) && (
              <span
                aria-label="unpublished changes"
                className="size-[7px] rounded-full bg-warn"
                title="Unpublished changes"
              />
            )}
          </button>
        </span>
      ))}
    </nav>
  )
}
