import { describe, expect, it } from 'vitest'
import type { SessionListItem } from './api'
import {
  REPO_BUNDLE_GRACE_MS,
  importStepState,
  initialReplayStep,
  isLocalDockerInstall,
  isWaitingForRepoBundles,
  pickPresetSessions,
} from './onboarding-sessions'

function sess(id: string, nToolCalls: number | null): SessionListItem {
  return {
    id,
    title: id,
    firstPrompt: id,
    startedAt: '2026-12-04T00:00:00Z',
    endedAt: '2026-12-04T00:05:00Z',
    source: 'claude-code',
    models: ['claude-sonnet-5'],
    nToolCalls,
    costUsd: 0.2,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 },
    owner: null,
    synthetic: null,
  }
}

describe('importStepState and initialReplayStep', () => {
  it('distinguishes waiting, uploading, no_runnable, and ready states', () => {
    const now = Date.parse('2026-12-05T10:00:00Z')
    const recent = new Date(now - 5_000).toISOString()
    const stale = new Date(now - REPO_BUNDLE_GRACE_MS - 1_000).toISOString()

    expect(
      importStepState(
        {
          uploadsTotal: 0,
          uploadsPending: 0,
          sessionsImported: 0,
          runnableSessions: 0,
          reposImported: 0,
          lastUploadAt: null,
        },
        now,
      ),
    ).toBe('waiting')

    expect(
      importStepState(
        {
          uploadsTotal: 3,
          uploadsPending: 2,
          sessionsImported: 1,
          runnableSessions: 0,
          reposImported: 0,
          lastUploadAt: recent,
        },
        now,
      ),
    ).toBe('uploading')

    // Transcripts just finished parsing, repo bundles are still building/uploading:
    // stays in `uploading` during the grace window instead of flashing `no_runnable`.
    const awaitingRepos = {
      uploadsTotal: 2,
      uploadsPending: 0,
      sessionsImported: 2,
      runnableSessions: 2,
      reposImported: 0,
      lastUploadAt: recent,
    }
    expect(isWaitingForRepoBundles(awaitingRepos, now)).toBe(true)
    expect(importStepState(awaitingRepos, now)).toBe('uploading')

    // Once the grace window expires without a repo bundle, transition to `no_runnable`:
    const expiredRepos = { ...awaitingRepos, lastUploadAt: stale }
    expect(isWaitingForRepoBundles(expiredRepos, now)).toBe(false)
    expect(importStepState(expiredRepos, now)).toBe('no_runnable')

    // Parsed everything with no timestamp or with repos present but unsupported harness:
    expect(
      importStepState(
        {
          uploadsTotal: 2,
          uploadsPending: 0,
          sessionsImported: 2,
          runnableSessions: 2,
          reposImported: 0,
          lastUploadAt: null,
        },
        now,
      ),
    ).toBe('no_runnable')
    expect(
      importStepState(
        {
          uploadsTotal: 2,
          uploadsPending: 0,
          sessionsImported: 2,
          runnableSessions: 0,
          reposImported: 1,
          lastUploadAt: recent,
        },
        now,
      ),
    ).toBe('no_runnable')

    // Ready as soon as >=1 runnable session and >=1 repo exist, even while more uploads parse:
    expect(
      importStepState(
        {
          uploadsTotal: 5,
          uploadsPending: 2,
          sessionsImported: 3,
          runnableSessions: 2,
          reposImported: 1,
          lastUploadAt: recent,
        },
        now,
      ),
    ).toBe('ready')
    expect(
      initialReplayStep({
        uploadsTotal: 0,
        uploadsPending: 0,
        sessionsImported: 0,
        runnableSessions: 0,
        reposImported: 0,
        lastUploadAt: null,
      }),
    ).toBe('welcome')
    expect(
      initialReplayStep({
        uploadsTotal: 5,
        uploadsPending: 0,
        sessionsImported: 5,
        runnableSessions: 4,
        reposImported: 1,
        lastUploadAt: recent,
      }),
    ).toBe(2)
    expect(
      initialReplayStep({
        uploadsTotal: 1,
        uploadsPending: 0,
        sessionsImported: 1,
        runnableSessions: 1,
        reposImported: 0,
        lastUploadAt: recent,
      }),
    ).toBe(1)
  })
})

describe('isLocalDockerInstall', () => {
  it('requires both a loopback host and docker in SANDBOX_PROVIDERS', () => {
    expect(isLocalDockerInstall('localhost', true)).toBe(true)
    expect(isLocalDockerInstall('127.0.0.1', true)).toBe(true)
    expect(isLocalDockerInstall('localhost', false)).toBe(false)
    expect(isLocalDockerInstall('127.0.0.1', false)).toBe(false)
    expect(isLocalDockerInstall('tuneloop.example.com', true)).toBe(false)
    expect(isLocalDockerInstall('tuneloop.example.com', false)).toBe(false)
  })
})

describe('pickPresetSessions', () => {
  it('prefers sessions that executed tool calls over zero-tool prompts, preserving newest-first order', () => {
    const all = [
      sess('s1_trivial', 0),
      sess('s2_real', 5),
      sess('s3_aborted', null),
      sess('s4_real', 12),
      sess('s5_real', 2),
    ]
    expect(pickPresetSessions(all, 1).map((s) => s.id)).toEqual(['s2_real'])
    expect(pickPresetSessions(all, 3).map((s) => s.id)).toEqual(['s2_real', 's4_real', 's5_real'])
  })

  it('fills remaining slots with zero-tool runnable sessions when fewer than requested used tools', () => {
    const all = [sess('s1_qna', 0), sess('s2_real', 3), sess('s3_qna', 0)]
    expect(pickPresetSessions(all, 3).map((s) => s.id)).toEqual(['s2_real', 's1_qna', 's3_qna'])
  })
})
