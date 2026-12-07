import { describe, expect, it } from 'vitest'
import { canSuggest, parseChapterPoints } from './ai-tools'

describe('AI tools helpers', () => {
  it('converts seconds to unique millisecond offsets', () => {
    expect(parseChapterPoints('0, 12.5, 12.5, 100')).toEqual([0, 12500, 100000])
    expect(parseChapterPoints('1,')).toBeNull()
    expect(parseChapterPoints('1,2,3,4,5')).toBeNull()
    expect(parseChapterPoints('-1')).toBeNull()
  })
  it('never suggests using stale or rejected evidence', () => {
    const evidence = {
      fileId: 1,
      format: 'epub',
      status: 'match',
      detectedTitle: 'Dune',
      detectedAuthor: 'Frank Herbert',
      confidence: 0.95,
      reviewStatus: null,
      stale: false,
    }
    expect(canSuggest(evidence)).toBe(true)
    expect(canSuggest({ ...evidence, stale: true })).toBe(false)
    expect(canSuggest({ ...evidence, reviewStatus: 'false_positive' })).toBe(false)
  })
})
