/**
 * Settings → Teams, for owners and admins (docs/metrics.md §2): create,
 * rename and delete teams. Who is on which is the member list's Team column.
 *
 * Metrics and the Artifacts tab are read per team, because teams doing
 * different kinds of work aren't comparable.
 */
import { useCallback, useEffect, useState } from 'react'
import { teams as teamsApi, type Team } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input } from '@/components/ui/input'
import { Alert } from '@/components/ui/misc'

export function TeamsPanel({ onChange }: { onChange?: () => void }) {
  const [rows, setRows] = useState<Team[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  // The team being renamed, and the name typed so far.
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setRows((await teamsApi.list()).teams)
    } catch (err) {
      setError(err as Error)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
      onChange?.()
      return true
    } catch (err) {
      setError(err as Error)
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Teams</CardTitle>
        <CardDescription>
          Group people by the work they do, so Metrics and Artifacts can be read one team at a time. Put people on a
          team in the member list below. A person&apos;s first team takes all their past sessions; moving them later
          counts from the day you move them.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {error && <Alert>{error.message}</Alert>}
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void run(() => teamsApi.create(name)).then((ok) => ok && setName(''))
          }}
        >
          <Input
            className="max-w-[320px]"
            placeholder="Team name"
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
          <Button type="submit" disabled={busy || !name.trim()}>
            Add team
          </Button>
        </form>
        {rows && rows.length ? (
          <div className="divide-y divide-border rounded-control border border-border">
            {rows.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                {editing?.id === t.id ? (
                  <form
                    className="flex flex-1 gap-2"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void run(() => teamsApi.rename(t.id, editing.name)).then((ok) => ok && setEditing(null))
                    }}
                  >
                    <Input
                      className="max-w-[320px]"
                      value={editing.name}
                      maxLength={64}
                      autoFocus
                      onChange={(e) => setEditing({ id: t.id, name: e.target.value })}
                    />
                    <Button type="submit" size="sm" disabled={busy || !editing.name.trim()}>
                      Save
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </form>
                ) : (
                  <>
                    <div className="min-w-0 flex-1 truncate text-sm font-medium">{t.name}</div>
                    <div className="text-xs text-muted-fg">
                      {t.members} {t.members === 1 ? 'person' : 'people'}
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setEditing({ id: t.id, name: t.name })}
                    >
                      Rename
                    </Button>
                    <ConfirmButton
                      idle="Delete"
                      armed="Delete team?"
                      disabled={busy}
                      title="Its people and their sessions move to No team."
                      onConfirm={() => void run(() => teamsApi.remove(t.id))}
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        ) : rows ? (
          <p className="text-sm text-muted-fg">No teams yet.</p>
        ) : null}
      </CardBody>
    </Card>
  )
}
