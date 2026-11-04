/**
 * Benchmarks: task-mining datasets (docs/session-analytics.md, E7), laid out
 * as enterprise's Benchmark tab is (docs/benchmarks-ui.md).
 *
 * Creating a dataset queues it. The mining service picks sessions from its
 * window, labels their turns with the organization's own classifier and
 * segments them into candidate tasks, then snapshots, drafts, verifies and
 * freezes them until the dataset holds as many as it asked for (`done`).
 * Runs replay a dataset's tasks with models; each cell's result has a page.
 *
 * Owners and admins only, which the server decides: a dataset is mined from
 * everyone's sessions. Every page is a URL, and opening one pushes a history
 * entry, so Back returns:
 *
 *   /benchmarks                          the sandbox setup and the datasets
 *   /benchmarks?dataset=<id>             one dataset
 *   /benchmarks?task=<tr-id>[&dataset=]  one frozen task (the dataset only for the breadcrumb)
 *   /benchmarks?task=&cell=<id>[&dataset=]  one result: a cell of a run on the task
 */
import { useEffect, useState } from 'react'
import { DatasetList } from './benchmarks/DatasetList'
import { DatasetPage } from './benchmarks/DatasetPage'
import { ResultPage } from './benchmarks/ResultPage'
import { TaskPage } from './benchmarks/TaskPage'

interface Place {
  dataset: string | null
  task: string | null
  cell?: string | null
  /** A section to open the page at; not in the URL. */
  at?: string
}

function placeOfUrl(): Place {
  const q = new URLSearchParams(window.location.search)
  return { dataset: q.get('dataset'), task: q.get('task'), cell: q.get('cell') }
}

function urlOf(p: Place): string {
  const q = new URLSearchParams()
  if (p.dataset) q.set('dataset', p.dataset)
  if (p.task) q.set('task', p.task)
  if (p.cell) q.set('cell', p.cell)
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

  if (place.cell) {
    return (
      <ResultPage
        id={place.cell}
        onBenchmarks={() => go({ dataset: null, task: null })}
        onDataset={(dataset, at) => go({ dataset, task: null, at })}
        onTask={(task, dataset) => go({ dataset, task })}
      />
    )
  }
  if (place.task) {
    const task = place.task
    return (
      <TaskPage
        id={task}
        dataset={place.dataset}
        onBenchmarks={() => go({ dataset: null, task: null })}
        onDataset={(dataset, at) => go({ dataset, task: null, at })}
        onResult={(r) => go({ dataset: place.dataset, task, cell: r.cellId })}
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
        onOpenResult={(cell, task) => go({ dataset, task, cell })}
      />
    )
  }
  return <DatasetList onOpen={(id) => go({ dataset: id, task: null })} />
}
