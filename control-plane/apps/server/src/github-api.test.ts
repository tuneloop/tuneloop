/** GitHub's REST lists as the defect trace reads them: followed page to page, and no further than asked. */
import { describe, expect, it } from 'vitest'
import { githubApi } from './github-api'

/** Two pages of numbers, linked by `rel="next"`. */
function pages() {
  const asked: string[] = []
  const fetchImpl = (async (url: string) => {
    asked.push(url)
    const second = url.includes('page=2')
    return new Response(JSON.stringify(second ? [3, 4] : [1, 2]), {
      status: 200,
      headers: second ? {} : { link: '<https://api.github.test/items?page=2>; rel="next"' },
    })
  }) as unknown as typeof fetch
  return { asked, gh: githubApi('t', { api: 'https://api.github.test', fetchImpl }) }
}

describe('githubApi.paged', () => {
  it('follows rel="next" to the last page', async () => {
    const { asked, gh } = pages()
    expect(await gh.paged<number>('/items')).toEqual([1, 2, 3, 4])
    expect(asked).toHaveLength(2)
  })

  it('stops after the page that has what was wanted', async () => {
    const { asked, gh } = pages()
    expect(await gh.paged<number>('/items', { stop: (page) => page.includes(2) })).toEqual([1, 2])
    expect(asked).toHaveLength(1)
  })
})
