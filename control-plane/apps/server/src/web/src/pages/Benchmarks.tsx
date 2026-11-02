/**
 * Benchmarks: task-mining datasets (docs/session-analytics.md, E7), laid out
 * as enterprise's Benchmark tab is (docs/benchmarks-ui.md).
 *
 * Creating a dataset queues it. Mining picks sessions from its window, labels
 * their turns with the organization's own classifier and segments them into
 * candidate tasks; the mining service then snapshots, drafts, verifies and
 * freezes them until the dataset holds as many as it asked for (`done`).
 * Replay comes later.
 *
 * Owners and admins only, which the server decides: a dataset is mined from
 * everyone's sessions. Every page is a URL, and opening one pushes a history
 * entry, so Back returns:
 *
 *   /benchmarks                          the sandbox setup and the datasets
 *   /benchmarks?dataset=<id>             one dataset
 *   /benchmarks?task=<tr-id>[&dataset=]  one frozen task (the dataset only for the breadcrumb)
 */
import { useEffect, useState } from 'react'
import { DatasetList } from './benchmarks/DatasetList'
import { DatasetPage } from './benchmarks/DatasetPage'
import { TaskPage } from './benchmarks/TaskPage'

interface Place {
  dataset: string | null
  task: string | null
  /** A section to open the page at; not in the URL. */
  at?: string
}

function placeOfUrl(): Place {
  const q = new URLSearchParams(window.location.search)
  return { dataset: q.get('dataset'), task: q.get('task') }
}

function urlOf(p: Place): string {
  const q = new URLSearchParams()
  if (p.dataset) q.set('dataset', p.dataset)
  if (p.task) q.set('task', p.task)
  const s = q.toString()
  return s ? `/benchmarks?${s}` : '/benchmarks'
}

export function Benchmarks() {
  const [place, setPlace] = useState<Place>(placeOfUrl)

  useEffect(() => {
    const onPop = () => setPlace(placeOfUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function go(next: Place) {
    setPlace(next)
    window.history.pushState({}, '', urlOf(next))
    if (!next.at) window.scrollTo(0, 0)
  }

  if (place.task) {
    return (
      <TaskPage
        id={place.task}
        dataset={place.dataset}
        onBenchmarks={() => go({ dataset: null, task: null })}
        onDataset={(dataset, at) => go({ dataset, task: null, at })}
      />
    )
  }
  if (place.dataset) {
    const dataset = place.dataset
    return (
      <DatasetPage
        id={dataset}
        at={place.at}
        onBack={() => go({ dataset: null, task: null })}
        onOpenTask={(t) => go({ dataset, task: t.id })}
      />
    )
  }
  return <DatasetList onOpen={(id) => go({ dataset: id, task: null })} />
}
