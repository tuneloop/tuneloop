import { useState } from 'react'
import { Button } from '@/components/ui/button'

export function CommandBlock({ label, text }: { label?: string; text: string }) {
  const [copied, setCopied] = useState(false)

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        {label ? <span className="text-[12.5px] font-medium text-muted-fg">{label}</span> : <span />}
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard?.writeText(text)
            setCopied(true)
            window.setTimeout(() => setCopied(false), 2000)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-control border border-border bg-muted/40 p-3 font-mono text-[12.5px] leading-relaxed text-fg">
        {text}
      </pre>
    </div>
  )
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}
