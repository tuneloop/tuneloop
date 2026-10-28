/**
 * What a setup link opens: connecting an organization to GitHub, for someone
 * who can register a GitHub App and may have no account here. Public; the
 * link is the credential (`routes/github.ts`).
 */
import { useEffect, useState } from 'react'
import { ApiError, github as githubApi } from '@/lib/api'
import { AuthShell } from '@/components/AuthShell'
import { postManifest } from '@/components/GithubPanel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { queryParam } from '@/router'

/** Why a link cannot be used, in words. */
const REFUSED: Record<string, string> = {
  unknown: 'This setup link is not valid. Check that it was copied whole.',
  expired: 'This setup link has lapsed. Ask whoever sent it for a new one.',
  used: 'This setup link has already been used to connect GitHub.',
  connected: 'This organization already has a GitHub App connected, so there is nothing to do.',
}

export function GithubSetup() {
  const link = queryParam('link') ?? ''
  const [preview, setPreview] = useState<{ org: string; by: string } | null>(null)
  const [refused, setRefused] = useState<string | null>(link ? null : REFUSED.unknown!)
  const [githubOrg, setGithubOrg] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!link) return
    githubApi
      .previewLink(link)
      .then(setPreview)
      .catch((e) => {
        const reason = e instanceof ApiError ? String((e.payload as { reason?: string }).reason ?? '') : ''
        setRefused(REFUSED[reason] ?? (e as Error).message)
      })
  }, [link])

  async function create() {
    setBusy(true)
    setError(null)
    try {
      const { action, manifest } = await githubApi.setupFromLink(link, githubOrg.trim() || null)
      postManifest(action, manifest)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  if (refused) {
    return (
      <AuthShell title="Connect GitHub" description="A setup link for tuneloop.">
        <Alert>{refused}</Alert>
      </AuthShell>
    )
  }
  if (!preview) {
    return (
      <AuthShell title="Connect GitHub" description="A setup link for tuneloop.">
        <div className="text-center text-sm text-muted-fg">Loading…</div>
      </AuthShell>
    )
  }
  return (
    <AuthShell title={`Connect ${preview.org} to GitHub`} description={`${preview.by} asked you to set this up.`}>
      <div className="flex flex-col gap-4 text-[13.5px] leading-relaxed">
        <p className="text-fg">
          tuneloop reads repo history through a GitHub App of {preview.org}’s own: read-only (code, metadata and pull
          requests), private to your GitHub organization, and installed only on the repos you choose. You create it on
          GitHub, then install it: two clicks there.
        </p>
        {error ? <Alert>{error.message}</Alert> : null}
        <Field
          label="GitHub organization"
          hint="Where to register and install it: you need to be an owner of it. Leave it empty for your personal account."
        >
          <Input value={githubOrg} onChange={(e) => setGithubOrg(e.target.value)} placeholder="e.g. acme" />
        </Field>
        <Button onClick={() => void create()} disabled={busy}>
          Create the App on GitHub
        </Button>
      </div>
    </AuthShell>
  )
}
