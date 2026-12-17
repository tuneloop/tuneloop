# User-Facing Documentation (`docs/user`)

This directory contains Tuneloop's user-facing documentation site, built with [VitePress](https://vitepress.dev/) and served at `https://tuneloop.io/docs/`.

*(Internal engineering design and UX records live in [`../internal/`](../internal/).)*

## Local Development

Requires Node.js 22+ and `pnpm`:

```sh
cd docs/user
pnpm install
pnpm dev
```

Open `http://localhost:5173/docs/`.

To verify the production static build (including dead-link checks across every page):

```sh
pnpm build
pnpm preview
```

## How `tuneloop.io/docs` Serves This Site

1. On pushes to `main` touching `docs/user/**`, `.github/workflows/docs.yml` builds the static site (`base: '/docs/'`, output in `docs/user/.vitepress/dist`) and deploys it to GitHub Pages (`https://tuneloop.github.io/tuneloop-router/`).
2. On `tuneloop.io`'s nginx reverse proxy, `/docs` forwards directly to the GitHub Pages origin while keeping `/docs/` as the public path:

```nginx
location = /docs {
    return 301 /docs/;
}

location ^~ /docs/ {
    proxy_pass https://tuneloop.github.io/tuneloop-router/;
    proxy_ssl_server_name on;
    proxy_set_header Host tuneloop.github.io;
    proxy_redirect https://tuneloop.github.io/tuneloop-router/ /docs/;
    proxy_redirect /tuneloop-router/ /docs/;
}
```

Because the site is built with `base: '/docs/'` and `cleanUrls: true`, all HTML links, assets (`/docs/assets/...`), and local search chunks resolve cleanly under `https://tuneloop.io/docs/...` without rebuilding the main website.

To build for a different base path (for example, browsing GitHub Pages directly without the `tuneloop.io` proxy), override `DOCS_BASE`:

```sh
DOCS_BASE=/tuneloop-router/ pnpm build
```
