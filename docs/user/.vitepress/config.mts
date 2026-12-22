import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitepress'

const rawBase = process.env.DOCS_BASE || '/docs/'
const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`

// Where the docs are published (tuneloop.io proxies /docs/ to GitHub Pages). Every page
// declares this as its canonical URL, so search engines index tuneloop.io/docs/... rather
// than the github.io copy or any other address that serves the same HTML.
const siteUrl = 'https://tuneloop.io/docs/'

export default defineConfig({
  lang: 'en-US',
  title: 'Tuneloop Docs',
  titleTemplate: ':title — Tuneloop Docs',
  description:
    'Open-source, self-hosted model gateway for coding agents. Evaluate models via session replay, deploy turn-level auto model routing, and track engineering metrics.',
  base,
  cleanUrls: true,
  ignoreDeadLinks: 'localhostLinks',
  srcExclude: ['**/README.md'],
  lastUpdated: false,

  vite: {
    resolve: {
      alias: [
        {
          find: /^.*\/VPNavBarTitle\.vue$/,
          replacement: fileURLToPath(new URL('./theme/NavBarTitle.vue', import.meta.url)),
        },
      ],
    },
  },

  sitemap: {
    hostname: siteUrl,
  },

  transformPageData(pageData) {
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')
    pageData.frontmatter.head ??= []
    pageData.frontmatter.head.push(['link', { rel: 'canonical', href: `${siteUrl}${path}` }])
  },

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Tuneloop Docs' }],
    ['meta', { property: 'og:image', content: 'https://tuneloop.io/og.png' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: 'https://tuneloop.io/og.png' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    [
      'link',
      {
        href: 'https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,400..600&family=JetBrains+Mono:wght@400;500;600&display=swap',
        rel: 'stylesheet',
      },
    ],
  ],

  themeConfig: {
    nav: [
      {
        text: 'Getting Started',
        link: '/getting-started/overview',
        activeMatch: '/getting-started/',
      },
      {
        text: 'Integrations',
        link: '/integrations/overview',
        activeMatch: '/integrations/',
      },
      {
        text: 'Features',
        link: '/features/model-gateway',
        activeMatch: '/features/',
      },
    ],

    sidebar: [
      {
        text: 'Getting Started',
        items: [
          { text: 'Overview', link: '/getting-started/overview' },
          { text: 'Docker Compose', link: '/getting-started/docker' },
          { text: 'Kubernetes', link: '/getting-started/kubernetes' },
          { text: 'Providers & Configuration', link: '/getting-started/configuration' },
        ],
      },
      {
        text: 'Integrations',
        items: [
          { text: 'Overview', link: '/integrations/overview' },
          { text: 'Claude Code', link: '/integrations/claude-code' },
          { text: 'Codex', link: '/integrations/codex' },
          { text: 'OpenCode', link: '/integrations/opencode' },
          { text: 'pi', link: '/integrations/pi' },
          { text: 'Antigravity', link: '/integrations/antigravity' },
          { text: 'GitHub', link: '/integrations/github' },
          { text: 'Jira', link: '/integrations/jira' },
        ],
      },
      {
        text: 'Features',
        items: [
          { text: 'Model Gateway', link: '/features/model-gateway' },
          { text: 'Session Replay', link: '/features/session-replay' },
          { text: 'Auto Model Routing', link: '/features/auto-routing' },
          { text: 'Spend Attribution', link: '/features/spend-attribution' },
          { text: 'Engineering Metrics', link: '/features/engineering-metrics' },
          { text: 'Sessions & Transcripts', link: '/features/sessions' },
        ],
      },
    ],

    search: {
      provider: 'local',
    },

    outline: {
      level: [2, 3],
      label: 'On this page',
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/tuneloop/tuneloop' },
    ],

    editLink: {
      pattern: 'https://github.com/tuneloop/tuneloop/edit/main/docs/user/:path',
      text: 'Edit this page on GitHub',
    },

    footer: {
      message: 'Released under the Apache 2.0 License.',
      copyright: 'Tuneloop',
    },
  },
})
