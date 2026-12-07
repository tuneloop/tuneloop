/**
 * Shared human-readable labels for coding-agent harnesses across `Sessions`,
 * the session drawer, `Benchmarks`, and setup views.
 */
export const HARNESS_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  'claude-cli': 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity',
}

export function formatHarness(source: string | null | undefined): string {
  if (!source) return 'Unknown'
  return HARNESS_LABEL[source] ?? source
}
