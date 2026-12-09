/**
 * Lightweight in-memory caches for Benchmarks views so Browser Back/Forward and
 * breadcrumb navigation between StudyList, StudyPage, SessionPage, and RunPage
 * render immediately without flashing blank loading states.
 */
import type { RecipeShown, SandboxShown, Study, StudyListItem, StudyRunResult } from '@/lib/api'

const MAX_STUDIES = 50
const MAX_RUNS = 100

let studyListCache: StudyListItem[] | null = null
let sandboxCache: SandboxShown | undefined = undefined
let recipeCache: RecipeShown | undefined = undefined
const studyMap = new Map<string, Study>()
const runMap = new Map<string, StudyRunResult>()

export function getCachedStudyList(): StudyListItem[] | null {
  return studyListCache
}

export function setCachedStudyList(rows: StudyListItem[]): void {
  studyListCache = rows
}

export function getCachedSandbox(): SandboxShown | undefined {
  return sandboxCache
}

export function setCachedSandbox(shown: SandboxShown | undefined): void {
  sandboxCache = shown
}

export function getCachedRecipe(): RecipeShown | undefined {
  return recipeCache
}

export function setCachedRecipe(shown: RecipeShown | undefined): void {
  recipeCache = shown
}

export function getCachedStudy(id: string): Study | null {
  return studyMap.get(id) ?? null
}

export function setCachedStudy(study: Study): void {
  if (studyMap.has(study.id)) studyMap.delete(study.id)
  else if (studyMap.size >= MAX_STUDIES) {
    const oldest = studyMap.keys().next().value
    if (oldest !== undefined) studyMap.delete(oldest)
  }
  studyMap.set(study.id, study)
}

const runKey = (id: string, studyId?: string | null) => `${studyId ?? ''}:${id}`

export function getCachedRun(id: string, studyId?: string | null): StudyRunResult | null {
  return runMap.get(runKey(id, studyId)) ?? (studyId ? (runMap.get(runKey(id, null)) ?? null) : null)
}

export function setCachedRun(run: StudyRunResult, requestedStudyId?: string | null): void {
  const keys = new Set([runKey(run.id, run.studyId), runKey(run.id, requestedStudyId)])
  for (const k of keys) {
    if (runMap.has(k)) runMap.delete(k)
    else if (runMap.size >= MAX_RUNS) {
      const oldest = runMap.keys().next().value
      if (oldest !== undefined) runMap.delete(oldest)
    }
    runMap.set(k, run)
  }
}

export function deleteCachedRun(id: string, requestedStudyId?: string | null): void {
  runMap.delete(runKey(id, requestedStudyId))
  runMap.delete(runKey(id, null))
  for (const k of [...runMap.keys()]) {
    if (k.endsWith(`:${id}`)) runMap.delete(k)
  }
}

export function clearStudyCaches(): void {
  studyListCache = null
  sandboxCache = undefined
  recipeCache = undefined
  studyMap.clear()
  runMap.clear()
}
