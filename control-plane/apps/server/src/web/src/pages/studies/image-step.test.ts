import { describe, expect, it } from 'vitest'
import { imageStep } from './progress'

describe("a study's first step, its repos' sandbox images (AL-289), in words the user approved", () => {
  it('names the repos the recipe agent is writing for', () => {
    expect(imageStep({ state: 'writing', repos: ['tuneloop/tuneloop-router'] })).toEqual({
      label: 'Preparing the sandbox image',
      line: 'Working out which tools and versions tuneloop/tuneloop-router needs. Sessions are prepared once the image is built.',
    })
    expect(imageStep({ state: 'writing', repos: ['acme/a', 'acme/b', 'acme/c'] }).line).toMatch(
      /^Working out which tools and versions acme\/a, acme\/b and acme\/c need\. /,
    )
  })

  it('then says the image is being built, or that it was not', () => {
    expect(imageStep({ state: 'building', repos: ['acme/a'] })).toEqual({
      label: 'Preparing the sandbox image',
      line: 'Building the image with those tools.',
    })
    expect(imageStep({ state: 'failed', repos: ['acme/a'] })).toEqual({
      label: 'Sandbox image not built',
      line:
        'It couldn’t be built, so these sessions use the default image and install their own tools. Details are ' +
        'under Sandbox image on the Session Replay page.',
    })
  })
})
