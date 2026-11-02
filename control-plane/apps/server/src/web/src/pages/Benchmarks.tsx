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
 *   /benchmarks                 the sandbox setup and the datasets
 *   /benchmarks?dataset=<id>    one dataset
 */
import { useEffect, useState } from 'react'
import type { DatasetTask } from '@/lib/api'
import { DatasetList } from './benchmarks/DatasetList'
import { DatasetPage } from './benchmarks/DatasetPage'
import { sessionHref } from './benchmarks/parts'

const datasetOfUrl = () => new URLSearchParams(window.location.search).get('dataset')

export function Benchmarks() {
  const [open, setOpen] = useState<string | null>(datasetOfUrl)

  useEffect(() => {
    const onPop = () => setOpen(datasetOfUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function go(id: string | null) {
    setOpen(id)
    window.history.pushState({}, '', id ? `/benchmarks?dataset=${encodeURIComponent(id)}` : '/benchmarks')
    window.scrollTo(0, 0)
  }

  // A task's own page is the next step; until then a task opens its session.
  const openTask = (task: DatasetTask) => window.open(sessionHref(task.sessionId), '_blank', 'noopener')

  return open ? (
    <DatasetPage id={open} onBack={() => go(null)} onOpenTask={openTask} />
  ) : (
    <DatasetList onOpen={(id) => go(id)} />
  )
}
