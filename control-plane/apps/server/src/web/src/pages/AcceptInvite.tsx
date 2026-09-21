/**
 * The accept page -- the only screen somebody reaches without a session.
 *
 * It shows the organization's name before asking for a password, because
 * whoever is about to set one deserves to know whose control plane they are
 * joining. Every way a link can be dead reads the same, which is what the
 * server answers too.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, invites } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { navigate, queryParam } from '@/router'
import { useSession } from '@/session'

type Preview = Awaited<ReturnType<typeof invites.preview>>

export function AcceptInvite() {
  const { refresh } = useSession()
  const token = queryParam('token') ?? ''
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!token) {
      setError(new Error('this invitation link is no longer valid'))
      setLoading(false)
      return
    }
    invites
      .preview(token)
      .then(setPreview)
      .catch((err: Error) => setError(err))
      .finally(() => setLoading(false))
  }, [token])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError(null)
    try {
      await invites.accept(token, String(form.get('password') ?? ''), String(form.get('name') ?? '') || undefined)
      await refresh()
      navigate('/')
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-md">
        <Card>
          <CardHeader>
            <CardTitle>{preview ? `Join ${preview.orgName}` : 'Invitation'}</CardTitle>
            <CardDescription>
              {loading
                ? 'Checking this link…'
                : preview
                  ? `Invited as ${preview.email}`
                  : 'This invitation link is no longer valid. Ask whoever invited you for a new one.'}
            </CardDescription>
          </CardHeader>
          {preview && (
            <CardBody>
              <form className="flex flex-col gap-4" onSubmit={submit}>
                {error && <Alert>{error.message}</Alert>}
                <div className="flex items-center gap-2 text-sm text-muted-fg">
                  Role <Badge tone="primary">{preview.role}</Badge>
                </div>
                <Field label="Choose a password" hint="At least 12 characters." error={fieldError('password')}>
                  <Input name="password" type="password" required autoComplete="new-password" />
                </Field>
                <Field label="Your name" error={fieldError('name')}>
                  <Input name="name" autoComplete="name" />
                </Field>
                <Button type="submit" disabled={busy}>
                  {busy ? 'Working…' : 'Accept invitation'}
                </Button>
              </form>
            </CardBody>
          )}
        </Card>
      </div>
    </div>
  )
}
