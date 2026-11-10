/** What the study pages share: a study's status, and how its rule reads. */
import type { StudyStatus } from '@/lib/api'
import { entryName, type StudyRule } from '@/lib/study-rule'
import { Badge } from '@/components/ui/misc'

/** Whether a study is still picking or running: its pages read it again. */
export const live = (status: StudyStatus) => status === 'selecting' || status === 'running'

export function StudyStatusBadge({ status }: { status: StudyStatus }) {
  const tone = { selecting: 'warn', running: 'warn', done: 'primary', failed: 'danger', cancelled: 'muted' } as const
  return <Badge tone={tone[status]}>{status === 'selecting' ? 'picking sessions' : status}</Badge>
}

/** A model id without its provider, as a label reads it: `claude-opus-5-5`. */
export const shortModel = (model: string) => model.slice(model.indexOf('/') + 1)

/** `coding:plan: opus | sol · everything else: sonnet` */
export function ruleText(rule: StudyRule): string {
  const parts = rule.rules.map((e) => `${entryName(e.match)}: ${e.candidates.map(shortModel).join(' | ')}`)
  if (rule.default?.length) parts.push(`everything else: ${rule.default.map(shortModel).join(' | ')}`)
  return parts.join(' · ')
}
