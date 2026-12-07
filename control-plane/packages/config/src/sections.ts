/**
 * Which parts of a draft differ from what is running.
 *
 * Compared as compiled documents rather than as rows, because the question is
 * "would publishing change anything" and the document is what publishing
 * sends. Rows carry ids, positions and timestamps that a document does not, so
 * a change made and then undone is no change here -- which is what lets the
 * Publish bar disappear when someone puts a value back.
 *
 * Both sides are compiled by this code, now. A version's rows were stored when
 * it was published, and compiling them again here keeps the comparison like
 * for like even after `compile` itself changes.
 *
 * The sealed credential is part of the provider entry, so setting or replacing
 * one is a change to publish: the gateway reads credentials from the snapshot.
 */
import { compile } from './compile'
import type { ConfigRows } from './rows'

/** The three places a configuration is edited, in the order they are shown. */
export const CONFIG_SECTIONS = ['providers', 'signals', 'routing'] as const
export type ConfigSection = (typeof CONFIG_SECTIONS)[number]

/** An organization that has written nothing. The baseline when nothing is running. */
export const EMPTY_ROWS: ConfigRows = {
  providers: [],
  aliases: [],
  bareAliasFallback: 'none',
  classifier: null,
  routing: null,
  defaultModels: [],
  rules: [],
  signals: [],
}

/**
 * The compiled document split by the screen that edits each part.
 *
 * `routing.bare_alias_fallback` is a provider setting that happens to be
 * written under `routing:`, and the classifier is what answers the signals, so
 * each goes with the screen it is edited on rather than the key it sits under.
 */
function split(rows: ConfigRows): Record<ConfigSection, unknown> {
  const compiled = compile(rows)
  const { bare_alias_fallback: bareAliasFallback, ...routing } =
    (compiled.routing as Record<string, unknown> | undefined) ?? {}
  return {
    providers: { providers: compiled.providers, aliases: compiled.aliases, bareAliasFallback },
    signals: { signals: compiled.signals, classifier: compiled.classifier },
    routing: Object.keys(routing).length > 0 ? routing : undefined,
  }
}

/** Key order is not meaning: jsonb hands an object back with its keys sorted. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  )
}

/** The sections `draft` would change if it were published over `running`. */
export function unpublishedSections(draft: ConfigRows, running: ConfigRows): ConfigSection[] {
  const now = split(draft)
  const then = split(running)
  return CONFIG_SECTIONS.filter((section) => canonical(now[section]) !== canonical(then[section]))
}
