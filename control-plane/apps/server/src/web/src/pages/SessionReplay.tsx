/**
 * The Benchmarks tab (`/benchmarks`, formerly `/session-replay`):
 *
 *   /benchmarks                              studies list & replay setup
 *   /benchmarks?study=<id>                   study results & sessions (`?tab=grading` for rubrics)
 *   /benchmarks?study=<id>&session=<id>      session runs & original reference changes
 *   /benchmarks?study=<id>&run=<srun id>     single run grade, comparisons, replay & diff
 */
import { useEffect, useState } from 'react'
import { RunPage } from './studies/RunPage'
import { SessionPage } from './studies/SessionPage'
import { StudyList } from './studies/StudyList'
import { StudyPage } from './studies/StudyPage'

export type StudyTab = 'results' | 'grading'

interface Place {
  study: string | null
  session?: string | null
  run?: string | null
  tab?: StudyTab
}

function placeOfUrl(): Place {
  const q = new URLSearchParams(window.location.search)
  return {
    study: q.get('study'),
    session: q.get('session'),
    run: q.get('run'),
    tab: q.get('tab') === 'grading' ? 'grading' : 'results',
  }
}

function urlOf(p: Place): string {
  const q = new URLSearchParams()
  if (p.study) q.set('study', p.study)
  if (p.session) q.set('session', p.session)
  if (p.run) q.set('run', p.run)
  if (p.study && !p.session && !p.run && p.tab === 'grading') q.set('tab', 'grading')
  const s = q.toString()
  return s ? `/benchmarks?${s}` : '/benchmarks'
}

export function SessionReplay() {
  const [place, setPlace] = useState<Place>(placeOfUrl)
  const [startImported] = useState(() => new URLSearchParams(window.location.search).get('new') === 'imported')
  const [pickedSessionIds] = useState(() =>
    (new URLSearchParams(window.location.search).get('sessions') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50),
  )
  const [welcomeStudy, setWelcomeStudy] = useState(
    () => new URLSearchParams(window.location.search).get('welcome') === '1',
  )
  useEffect(() => {
    if (startImported || welcomeStudy || pickedSessionIds.length > 0) {
      window.history.replaceState({}, '', urlOf(placeOfUrl()))
    }
  }, [startImported, welcomeStudy, pickedSessionIds])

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

  function replaceTab(tab: StudyTab) {
    if (!place.study) return
    const next: Place = { ...place, tab }
    setPlace(next)
    window.history.replaceState({}, '', urlOf(next))
  }

  const home = () => go({ study: null })
  if (place.run) {
    return (
      <RunPage
        id={place.run}
        studyId={place.study}
        onHome={home}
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
        onHome={home}
        onStudy={() => go({ study })}
        onRun={(run) => go({ study, run })}
      />
    )
  }
  if (study) {
    return (
      <StudyPage
        id={study}
        tab={place.tab ?? 'results'}
        onTabChange={replaceTab}
        welcome={welcomeStudy}
        onDismissWelcome={() => setWelcomeStudy(false)}
        onBack={home}
        onSession={(session) => go({ study, session })}
        onRun={(run) => go({ study, run })}
      />
    )
  }
  return (
    <StudyList onOpen={(id) => go({ study: id })} startImported={startImported} pickedSessionIds={pickedSessionIds} />
  )
}
