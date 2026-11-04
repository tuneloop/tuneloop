/**
 * A provider's models, grouped by family: "opus  5.5 · 5 · 4.8" rather than
 * eleven near-identical ids.
 *
 * Inferred from the id, not looked up: the catalog (`providers.json`) carries
 * no family, and a hand-kept map here would be a second list to update every
 * time a model ships. The rule is that the family is the leading word or words
 * before the first version-looking part -- a digit, or `v`/`k`/`m` followed by
 * one -- which groups every id in the catalog today (`claude-opus-5-5`,
 * `deepseek-v4.1-flash`, `kimi-k3`, `minimax-m2.7`, `qwen3.8-max`,
 * `muse-spark-1.3-contributor`). An id the rule cannot split is its own family
 * and still shows, so a surprise costs a line, never a model.
 */

export interface ModelVersion {
  /** The model id, exactly as the provider serves it. */
  id: string
  /** What follows the family: `5.5`, `v4.1-flash`, `k3`. */
  label: string
}

export interface ModelFamily {
  key: string
  label: string
  versions: ModelVersion[]
}

const FAMILY = /^([a-z]+(?:-[a-z]+)*?)(?=-?(?:v?\d|[km]\d))/

/** Names whose casing a title-case would get wrong. Anything else is title-cased. */
const LABELS: Record<string, string> = {
  deepseek: 'DeepSeek',
  glm: 'GLM',
  gpt: 'GPT',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  longcat: 'LongCat',
  hy: 'HY',
}

export function familyOf(id: string): string {
  return FAMILY.exec(id)?.[1] ?? id
}

/** `5-5` reads as `5.5`; anything with a letter in it is left exactly as written. */
function versionLabel(rest: string): string {
  return /^\d+(-\d+)*$/.test(rest) ? rest.replace(/-/g, '.') : rest
}

function familyLabel(key: string): string {
  return (
    LABELS[key] ??
    key
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ')
  )
}

/**
 * Group ids by family, in the order the families first appear -- the catalog's
 * order, newest first -- with each family's versions in the order given.
 *
 * A prefix every family shares (`claude-` on an Anthropic account) is dropped
 * from the labels, so the lines read "Opus", "Sonnet" rather than repeating
 * the vendor on each.
 */
export function groupModels(ids: string[]): ModelFamily[] {
  const groups = new Map<string, ModelVersion[]>()
  for (const id of ids) {
    const key = familyOf(id)
    const rest = id.slice(key.length).replace(/^-/, '')
    const versions = groups.get(key) ?? []
    versions.push({ id, label: rest === '' ? id : versionLabel(rest) })
    groups.set(key, versions)
  }

  const keys = [...groups.keys()]
  const vendor = sharedVendor(keys)
  return keys.map((key) => ({
    key,
    label: familyLabel(vendor ? key.slice(vendor.length) : key),
    versions: groups.get(key)!,
  }))
}

/** `claude-` when every family is `claude-something`; otherwise nothing. */
function sharedVendor(keys: string[]): string | null {
  const first = keys[0]
  const dash = first?.indexOf('-') ?? -1
  if (!first || dash === -1) return null
  const vendor = first.slice(0, dash + 1)
  return keys.every((k) => k.startsWith(vendor) && k.length > vendor.length) ? vendor : null
}
