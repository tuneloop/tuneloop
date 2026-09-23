/**
 * The signed-out shell, matching enterprise's `.auth-card`.
 *
 * `Auth` and `AcceptInvite` had duplicated the centred container, and the two
 * had already drifted -- only one carried a wordmark. Both are the same screen
 * to whoever is looking at it.
 *
 * This is the one surface in either app that uses a shadow and the wide radius:
 * there is no page behind it to sit flat against.
 */
export function AuthShell({
  title,
  description,
  children,
  footer,
}: {
  title: string
  description: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
}) {
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-[420px]">
        <div className="rounded-card border border-border bg-surface px-8 py-9 shadow-[0_10px_40px_rgba(0,0,0,0.08)]">
          <div className="text-center font-heading text-[26px] font-semibold tracking-[-0.01em] text-primary">
            tuneloop
          </div>
          <div className="mt-0.5 text-center text-[13px] text-muted-fg">control plane</div>
          <h1 className="mt-7 text-center font-heading text-[19px] font-semibold">{title}</h1>
          <p className="mt-1 text-center text-[13px] text-muted-fg">{description}</p>
          <div className="mt-6">{children}</div>
        </div>
        {footer ? <div className="mt-5 text-center text-[13px] text-muted-fg">{footer}</div> : null}
      </div>
    </div>
  )
}
