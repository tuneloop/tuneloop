/**
 * The API client.
 *
 * One `request` so every call handles a refusal the same way: a non-2xx
 * becomes an `ApiError` carrying the status, the server's sentence, and the
 * per-field problems when the server sent any. Forms bind to `fields`; a
 * banner renders `message`.
 *
 * `credentials: 'same-origin'` is the default for same-origin fetch and is
 * written out anyway, because the session cookie is the entire authentication
 * story here and a future move to a different origin should fail loudly at
 * this line rather than quietly at the server.
 */
export interface FieldProblem {
  path: string
  message: string
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields: FieldProblem[] = [],
  ) {
    super(message)
    this.name = 'ApiError'
  }

  /** The problem for one field, for an inline message under an input. */
  field(path: string): string | undefined {
    return this.fields.find((f) => f.path === path)?.message
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof payload.error === 'string' ? payload.error : `request failed (${res.status})`,
      Array.isArray(payload.fields) ? (payload.fields as FieldProblem[]) : [],
    )
  }
  return payload as T
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
}

export type OrgRole = 'owner' | 'admin' | 'member'

export interface Me {
  user: { id: string; email: string; name: string | null; role: OrgRole }
  org: {
    id: string
    name: string
    slug: string
    activeConfigVersion: number | null
    routingSource: 'template' | 'forked'
  } | null
}

export interface Member {
  id: string
  email: string
  name: string | null
  role: OrgRole
  status: 'pending' | 'active'
  createdAt: string
  activatedAt: string | null
  inviteExpiresAt: string | null
}

export const auth = {
  me: () => api.get<Me>('/api/auth/me'),
  bootstrap: () => api.get<{ anyOrgs: boolean }>('/api/auth/bootstrap'),
  login: (email: string, password: string) => api.post<Me>('/api/auth/login', { email, password }),
  signup: (input: { email: string; password: string; orgName: string; name?: string }) =>
    api.post<Me>('/api/auth/signup', input),
  logout: () => api.post<{ ok: true }>('/api/auth/logout'),
}

export const members = {
  list: () => api.get<{ members: Member[] }>('/api/members'),
  invite: (email: string, role: OrgRole) =>
    api.post<{ userId: string; email: string; role: OrgRole; expiresAt: string; acceptUrl: string }>(
      '/api/members/invite',
      { email, role },
    ),
  revoke: (userId: string) => api.post<{ ok: true }>('/api/members/invite/revoke', { userId }),
  setRole: (userId: string, role: OrgRole) => api.post<{ ok: true }>('/api/members/role', { userId, role }),
  remove: (userId: string) => api.post<{ ok: true }>('/api/members/remove', { userId }),
}

export const invites = {
  preview: (token: string) =>
    api.get<{ email: string; role: OrgRole; orgName: string; expiresAt: string }>(
      `/api/invites/preview?token=${encodeURIComponent(token)}`,
    ),
  accept: (token: string, password: string, name?: string) =>
    api.post<{ user: { id: string } }>('/api/invites/accept', { token, password, name }),
}

export const org = {
  rename: (name: string) => api.post<{ ok: true }>('/api/org/name', { name }),
}

export const account = {
  rename: (name: string) => api.post<{ ok: true }>('/api/account/name', { name }),
  password: (currentPassword: string, newPassword: string) =>
    api.post<{ ok: true }>('/api/account/password', { currentPassword, newPassword }),
}
