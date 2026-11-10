/**
 * Benchmarks V2: studies (docs/studies.md). A study is a routing rule with
 * candidate models per label, and optionally for the default, run over whole
 * sessions the rule touches: every combination of candidates is a routing
 * draft, and each picked session runs under each, and under the baseline.
 *
 * It shares what it can with Benchmarks (`pages/benchmarks/parts.tsx`, the
 * range and signal pickers), which stays as it is until this works out.
 * Owners and admins only, as the server decides. Every page is a URL:
 *
 *   /benchmarks-v2               the studies
 *   /benchmarks-v2?study=<id>    one study
 */
import { useEffect, useState } from 'react'
import { StudyList } from './studies/StudyList'
import { StudyPage } from './studies/StudyPage'

const studyOfUrl = () => new URLSearchParams(window.location.search).get('study')

export function BenchmarksV2() {
  const [study, setStudy] = useState<string | null>(studyOfUrl)

  useEffect(() => {
    const onPop = () => setStudy(studyOfUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function go(next: string | null) {
    setStudy(next)
    window.history.pushState({}, '', next ? `/benchmarks-v2?study=${encodeURIComponent(next)}` : '/benchmarks-v2')
    window.scrollTo(0, 0)
  }

  return study ? <StudyPage id={study} onBack={() => go(null)} /> : <StudyList onOpen={go} />
}
