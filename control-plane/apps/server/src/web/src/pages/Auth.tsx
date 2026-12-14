/**
 * Sign in, or create an organization.
 *
 * On a fresh deployment (`anyOrgs === false`), signup leads with a minimal
 * two-field admin account form (email + password; organization name defaults to
 * `Personal` on the server and can be changed under Settings). Once an
 * organization exists, visitor traffic leads with Sign in, and creating an
 * additional organization keeps the explicit Organization name field.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, auth } from '@/lib/api'
import { AuthShell } from '@/components/AuthShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { useSession } from '@/session'

export function Auth() {
  const { refresh } = useSession()
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [anyOrgs, setAnyOrgs] = useState<boolean | null>(null)
  const [signupOpen, setSignupOpen] = useState<boolean>(false)
  const [error, setError] = useState<ApiError | Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    auth
      .bootstrap()
      .then(({ anyOrgs: existing, signupOpen: open }) => {
        setAnyOrgs(existing)
        setSignupOpen(open)
        setMode(existing ? 'login' : 'signup')
      })
      .catch(() => {})
  }, [])

  const firstRunSignup = mode === 'signup' && anyOrgs === false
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
        const orgName = String(form.get('orgName') ?? '').trim()
        await auth.signup({
          email,
          password,
          ...(orgName ? { orgName } : {}),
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
    <AuthShell
      title={firstRunSignup ? 'Set up your admin account' : mode === 'signup' ? 'Create an organization' : 'Sign in'}
      description={
        firstRunSignup
          ? 'Creates your admin account on this Tuneloop instance.'
          : mode === 'signup'
            ? 'Your account becomes its owner. Everyone else joins by invitation.'
            : 'Use the address your organization invited.'
      }
      footer={
        (anyOrgs === false && mode === 'signup') || !signupOpen ? null : (
          <>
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
          </>
        )
      }
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {error && <Alert>{error.message}</Alert>}
        {mode === 'signup' && !firstRunSignup && (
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
        {mode === 'signup' && !firstRunSignup && (
          <Field label="Your name" error={fieldError('name')}>
            <Input name="name" autoComplete="name" />
          </Field>
        )}
        <Button type="submit" disabled={busy}>
          {busy ? 'Working…' : firstRunSignup ? 'Continue' : mode === 'signup' ? 'Create organization' : 'Sign in'}
        </Button>
      </form>
    </AuthShell>
  )
}
