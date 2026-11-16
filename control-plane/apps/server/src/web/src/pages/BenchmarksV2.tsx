/**
 * Benchmarks V2: studies (docs/studies.md). A study is a routing rule with
 * candidate models per label, and optionally for the default, run over whole
 * sessions the rule touches: every combination of candidates is a routing
 * draft, and each picked session runs under each, and under the baseline.
 *
 * It shares what it can with Benchmarks (`pages/benchmarks/parts.tsx`, the
 * range and signal pickers, a result's replay sections), which stays as it is
 * until this works out. Owners and admins only, as the server decides. Every
 * page is a URL, and opening one pushes a history entry, so Back returns:
 *
 *   /benchmarks-v2                              the studies
 *   /benchmarks-v2?study=<id>                   one study
 *   /benchmarks-v2?study=<id>&session=<id>      one of its sessions, with its run under each config
 *   /benchmarks-v2?study=<id>&run=<srun id>     one run
 */
import { useEffect, useState } from 'react'
import { RunPage } from './studies/RunPage'
import { SessionPage } from './studies/SessionPage'
import { StudyList } from './studies/StudyList'
import { StudyPage } from './studies/StudyPage'

interface Place {
  study: string | null
  session?: string | null
  run?: string | null
}

function placeOfUrl(): Place {
  const q = new URLSearchParams(window.location.search)
  return { study: q.get('study'), session: q.get('session'), run: q.get('run') }
}

function urlOf(p: Place): string {
  const q = new URLSearchParams()
  if (p.study) q.set('study', p.study)
  if (p.session) q.set('session', p.session)
  if (p.run) q.set('run', p.run)
  const s = q.toString()
  return s ? `/benchmarks-v2?${s}` : '/benchmarks-v2'
}

export function BenchmarksV2() {
  const [place, setPlace] = useState<Place>(placeOfUrl)
  // `?new=imported`, from the Import tab: the list opens New study on the viewer's imported sessions. Read once and
  // dropped from the address, so going back or reloading doesn't open it again.
  const [startImported] = useState(() => new URLSearchParams(window.location.search).get('new') === 'imported')
  useEffect(() => {
    if (startImported) window.history.replaceState({}, '', urlOf(placeOfUrl()))
  }, [startImported])

  useEffect(() => {
    const onPop = () => setPlace(placeOfUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function go(next: Place) {
    setPlace(next)
    window.history.pushState({}, '', urlOf(next))
    window.scrollTo(0, 0)
  }

  const home = () => go({ study: null })
  if (place.run) {
    return (
      <RunPage
        id={place.run}
        onBenchmarks={home}
        onStudy={(study) => go({ study })}
        onSession={(study, session) => go({ study, session })}
        onRun={(study, run) => go({ study, run })}
      />
    )
  }
  const study = place.study
  if (study && place.session) {
    return (
      <SessionPage
        study={study}
        session={place.session}
        onBenchmarks={home}
        onStudy={() => go({ study })}
        onRun={(run) => go({ study, run })}
      />
    )
  }
  if (study) {
    return (
      <StudyPage
        id={study}
        onBack={home}
        onSession={(session) => go({ study, session })}
        onRun={(run) => go({ study, run })}
      />
    )
  }
  return <StudyList onOpen={(id) => go({ study: id })} startImported={startImported} />
}
