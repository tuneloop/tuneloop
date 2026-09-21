/**
 * Sign in, or create an organization.
 *
 * Both on one page because they are the same decision from the visitor's side.
 * The wording leads with signup when the deployment has no organizations yet
 * -- which is a count from `/api/auth/bootstrap` and changes nothing about
 * what either form does. **Signing up always creates an organization**, first
 * or hundredth; there is no bootstrap mode to be in.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, auth } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { useSession } from '@/session'

export function Auth() {
  const { refresh } = useSession()
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [error, setError] = useState<ApiError | Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    auth
      .bootstrap()
      .then(({ anyOrgs }) => setMode(anyOrgs ? 'login' : 'signup'))
      .catch(() => {})
  }, [])

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const email = String(form.get('email') ?? '')
    const password = String(form.get('password') ?? '')
    setBusy(true)
    setError(null)
    try {
      if (mode === 'signup') {
        await auth.signup({
          email,
          password,
          orgName: String(form.get('orgName') ?? ''),
          name: String(form.get('name') ?? '') || undefined,
        })
      } else {
        await auth.login(email, password)
      }
      await refresh()
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <div className="text-lg font-semibold tracking-tight">tuneloop</div>
          <div className="text-sm text-muted-fg">control plane</div>
        </div>
        <Card>
          <CardHeader>
            <CardTitle>{mode === 'signup' ? 'Create an organization' : 'Sign in'}</CardTitle>
            <CardDescription>
              {mode === 'signup'
                ? 'Your account becomes its owner. Everyone else joins by invitation.'
                : 'Use the address your organization invited.'}
            </CardDescription>
          </CardHeader>
          <CardBody>
            <form className="flex flex-col gap-4" onSubmit={submit}>
              {error && <Alert>{error.message}</Alert>}
              {mode === 'signup' && (
                <Field label="Organization name" error={fieldError('orgName')}>
                  <Input name="orgName" required placeholder="Acme Inc" autoComplete="organization" />
                </Field>
              )}
              <Field label="Email" error={fieldError('email')}>
                <Input name="email" type="email" required autoComplete="username" />
              </Field>
              <Field
                label="Password"
                error={fieldError('password')}
                hint={mode === 'signup' ? 'At least 12 characters.' : undefined}
              >
                <Input
                  name="password"
                  type="password"
                  required
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                />
              </Field>
              {mode === 'signup' && (
                <Field label="Your name" error={fieldError('name')}>
                  <Input name="name" autoComplete="name" />
                </Field>
              )}
              <Button type="submit" disabled={busy}>
                {busy ? 'Working…' : mode === 'signup' ? 'Create organization' : 'Sign in'}
              </Button>
            </form>
          </CardBody>
        </Card>
        <div className="mt-4 text-center text-sm text-muted-fg">
          {mode === 'signup' ? 'Already have an account? ' : 'Setting up a new organization? '}
          <button
            className="font-medium text-primary hover:underline"
            onClick={() => {
              setError(null)
              setMode(mode === 'signup' ? 'login' : 'signup')
            }}
          >
            {mode === 'signup' ? 'Sign in' : 'Create one'}
          </button>
        </div>
      </div>
    </div>
  )
}
