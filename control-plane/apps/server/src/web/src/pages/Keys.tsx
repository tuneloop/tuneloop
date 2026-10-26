/**
 * Gateway keys.
 *
 * The credential a harness sends to the *data plane* -- what every other
 * screen here configures, this is what gets to ask for. This screen is the only
 * place one is minted.
 *
 * Every key belongs to a person, and is how that person's requests are
 * attributed to them. Anyone mints and revokes their own; an owner or admin
 * also picks whose key it is, and revokes anyone's. The server refuses the rest
 * regardless, and a hidden control is a courtesy rather than the rule.
 *
 * Two things this screen has to say out loud, because both read as bugs
 * otherwise. A minted key does not work immediately -- the gateway picks it up
 * on its reconcile pass -- and the value is shown exactly once, because only
 * its hash was stored.
 */
import { useCallback, useEffect, useState } from 'react'
import { keys as keysApi, members as membersApi, type GatewayKey, type Member, type MintedKey } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { useSession } from '@/session'

/** The expiries the form offers. `null` is no expiry. */
const EXPIRY_CHOICES: Array<{ value: string; label: string; days: number | null }> = [
  { value: 'never', label: 'Never', days: null },
  { value: '30', label: '30 days', days: 30 },
  { value: '90', label: '90 days', days: 90 },
  { value: '365', label: '365 days', days: 365 },
]

export function Keys() {
  const { me } = useSession()
  const [rows, setRows] = useState<GatewayKey[]>([])
  const [reconcileSeconds, setReconcileSeconds] = useState(30)
  const [error, setError] = useState<Error | null>(null)
  const [minted, setMinted] = useState<MintedKey | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  /** Who a key can be minted for. Only an owner or admin is offered a choice. */
  const [people, setPeople] = useState<Member[]>([])

  const canManage = me?.user.role === 'owner' || me?.user.role === 'admin'

  const load = useCallback(async () => {
    try {
      const answer = await keysApi.list()
      setRows(answer.keys)
      setReconcileSeconds(answer.reconcileSeconds)
    } catch (err) {
      setError(err as Error)
    }
  }, [])

  useEffect(() => {
    if (!canManage) return
    membersApi
      .list()
      .then((answer) => setPeople(answer.members))
      .catch((err) => setError(err as Error))
  }, [canManage])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}

      {me && (
        <Card>
          <CardHeader>
            <CardTitle>Mint a gateway key</CardTitle>
            <CardDescription>
              The value is shown once — only its hash is stored, so it cannot be shown again. A new key
              starts working within {reconcileSeconds} seconds, when the gateway next reloads. Requests
              made with it are attributed to the person it belongs to.
            </CardDescription>
          </CardHeader>
          <CardBody>
            <form
              className="flex flex-col gap-4 sm:flex-row sm:items-end"
              onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const name = String(form.get('name') ?? '')
                const choice = String(form.get('expiry') ?? 'never')
                const days = EXPIRY_CHOICES.find((c) => c.value === choice)?.days ?? null
                const owner = form.get('user')
                const userId = owner ? String(owner) : undefined
                void run(async () => {
                  setMinted(null)
                  setCopied(false)
                  setMinted(await keysApi.create(name, days, userId))
                })
                event.currentTarget.reset()
              }}
            >
              <div className="flex-1">
                <Field label="Name" hint="What this key is for — it labels the key's spend on Usage.">
                  <Input name="name" required maxLength={64} placeholder="laptop, CI, staging" />
                </Field>
              </div>
              {canManage && (
                <div className="sm:w-56">
                  <Field label="For">
                    <Select name="user" defaultValue={me.user.id}>
                      {people.length === 0 && <option value={me.user.id}>{me.user.email}</option>}
                      {people.map((person) => (
                        <option key={person.id} value={person.id}>
                          {person.email}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
              )}
              <div className="sm:w-40">
                <Field label="Expires">
                  <Select name="expiry" defaultValue="never">
                    {EXPIRY_CHOICES.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <Button type="submit" disabled={busy}>
                Mint
              </Button>
            </form>

            {minted && (
              <Panel
                className="mt-4"
                title={`Gateway key for ${minted.name}`}
                caption="Shown once. Copy it now — it is not stored and cannot be shown again."
              >
                <div className="mt-2 flex gap-2">
                  <Input
                    readOnly
                    value={minted.key}
                    className="font-mono"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void navigator.clipboard?.writeText(minted.key)
                      setCopied(true)
                    }}
                  >
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <div className="mt-2 text-xs text-muted-fg">
                  Send it to the gateway as <code className="font-mono">x-tuneloop-key</code>, or as{' '}
                  <code className="font-mono">x-api-key</code> or{' '}
                  <code className="font-mono">Authorization: Bearer</code> when a client will only send
                  those.
                </div>
              </Panel>
            )}
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Keys</CardTitle>
          <CardDescription>
            {rows.length === 0
              ? 'None yet. Nothing can reach the gateway until one exists.'
              : `${rows.length} in this organization. What each one spent is on Usage.`}
          </CardDescription>
        </CardHeader>
        <div className="divide-y divide-border">
          {rows.map((key) => (
            <div key={key.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{key.name}</div>
                <div className="truncate font-mono text-xs text-muted-fg">{key.prefix}…</div>
              </div>
              <div className="min-w-0 truncate text-xs text-muted-fg">
                {key.user.email ?? 'removed member'}
              </div>
              <div className="text-xs text-muted-fg">
                <div>created {new Date(key.createdAt).toLocaleDateString()}</div>
                <div>
                  {key.revokedAt
                    ? `revoked ${new Date(key.revokedAt).toLocaleDateString()}`
                    : key.expiresAt
                      ? `expires ${new Date(key.expiresAt).toLocaleDateString()}`
                      : 'no expiry'}
                </div>
              </div>
              <Badge tone={key.state === 'active' ? 'primary' : key.state === 'revoked' ? 'warn' : 'muted'}>
                {key.state}
              </Badge>
              {(canManage || key.user.id === me?.user.id) && key.state !== 'revoked' && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run(() => keysApi.revoke(key.id))}
                >
                  Revoke
                </Button>
              )}
            </div>
          ))}
        </div>
        {rows.some((key) => key.state === 'revoked') && (
          <CardBody className="border-t border-border text-xs text-muted-fg">
            A revoked key is kept rather than deleted: captured requests point at it, so removing the
            row would leave what it spent attributed to nobody. The gateway stops accepting it within{' '}
            {reconcileSeconds} seconds of the revocation.
          </CardBody>
        )}
      </Card>
    </div>
  )
}
