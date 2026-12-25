import { describe, expect, it } from 'vitest'
import {
  EXTERNAL_TAG,
  INTERNAL_TAG,
  SCOPE_TAGS,
  applyMeetingTag,
  compareTagsPinyin,
  getOppositeScopeTag,
  isExternalTag,
  isInternalTag,
  isScopeTag,
  normalizeAndSortTags,
  removeMeetingTag,
  toggleMeetingTag
} from './tags'

describe('shared/tags domain logic', () => {
  it('exports canonical scope constants and detects internal/external tags (zh & en)', () => {
    expect(INTERNAL_TAG).toBe('内部')
    expect(EXTERNAL_TAG).toBe('外部')
    expect(SCOPE_TAGS).toEqual(['内部', '外部'])

    expect(isInternalTag('内部')).toBe(true)
    expect(isInternalTag('  【内部】  ')).toBe(true)
    expect(isInternalTag('Internal')).toBe(true)
    expect(isInternalTag('internal')).toBe(true)
    expect(isInternalTag('外部')).toBe(false)
    expect(isInternalTag('珞石')).toBe(false)

    expect(isExternalTag('外部')).toBe(true)
    expect(isExternalTag('[外部]')).toBe(true)
    expect(isExternalTag('External')).toBe(true)
    expect(isExternalTag('EXTERNAL')).toBe(true)
    expect(isExternalTag('内部')).toBe(false)

    expect(isScopeTag('内部')).toBe(true)
    expect(isScopeTag('外部')).toBe(true)
    expect(isScopeTag('Internal')).toBe(true)
    expect(isScopeTag('External')).toBe(true)
    expect(isScopeTag('客户')).toBe(false)
    expect(isScopeTag('')).toBe(false)

    expect(getOppositeScopeTag('内部')).toBe('外部')
    expect(getOppositeScopeTag('外部')).toBe('内部')
    expect(getOppositeScopeTag('Internal')).toBe('外部')
    expect(getOppositeScopeTag('External')).toBe('内部')
    expect(getOppositeScopeTag('珞石')).toBeNull()
  })

  it('sorts Chinese tags strictly by Pinyin order (NOT Unicode code-point order) with 内部/外部 first', () => {
    // Verify genuine Chinese Pinyin ordering:
    // Unicode codepoints would put 售(552E) < 客(5BA2) < 星(661F) < 测(6D4B) < 珞(73DE)
    // True Pinyin order: 北京擎天(B) < 测试(C) < 客户(K) < 珞石(L) < 售后(S) < 星动纪元(X)
    const unsorted = ['星动纪元', '售后', '珞石', '客户', '测试', '北京擎天']
    expect([...unsorted].sort(compareTagsPinyin)).toEqual([
      '北京擎天',
      '测试',
      '客户',
      '珞石',
      '售后',
      '星动纪元'
    ])

    expect(['星动纪元', '售后', '珞石', '客户', '测试'].sort(compareTagsPinyin)).toEqual([
      '测试',
      '客户',
      '珞石',
      '售后',
      '星动纪元'
    ])

    // Scope tags always precede all other tags regardless of pinyin (内部=N, 外部=W come before 阿坝=A)
    expect(['阿坝', '外部', '测试', '内部', '北京擎天'].sort(compareTagsPinyin)).toEqual([
      '内部',
      '外部',
      '阿坝',
      '北京擎天',
      '测试'
    ])
  })

  it('enforces 内部 ↔ 外部 mutual exclusivity and normalizes/dedups/sorts tags', () => {
    expect(normalizeAndSortTags(undefined)).toEqual([])
    expect(normalizeAndSortTags(null)).toEqual([])
    expect(normalizeAndSortTags([])).toEqual([])

    // Neither scope tag selected is allowed
    expect(normalizeAndSortTags(['星动纪元', '测试', '珞石', '售后'])).toEqual([
      '测试',
      '珞石',
      '售后',
      '星动纪元'
    ])

    // Strips whitespace & stray 【】/[] brackets, dedups case-insensitively
    expect(
      normalizeAndSortTags(['  【星动纪元】 ', '[测试]', '  ', '【】', 'VR', 'vr', 'AI', '售后'])
    ).toEqual(['测试', '售后', '星动纪元', 'AI', 'VR'])

    // Mutual exclusivity without preferTag: later-occurring scope tag wins
    expect(normalizeAndSortTags(['内部', '珞石', '外部'])).toEqual(['外部', '珞石'])
    expect(normalizeAndSortTags(['外部', '珞石', '内部'])).toEqual(['内部', '珞石'])
    expect(normalizeAndSortTags(['Internal', 'External', '测试'])).toEqual(['External', '测试'])
    expect(normalizeAndSortTags(['内部', 'External', '测试'])).toEqual(['External', '测试'])
    expect(normalizeAndSortTags(['External', '内部', '测试'])).toEqual(['内部', '测试'])

    // Mutual exclusivity WITH preferTag: preferTag wins regardless of array position
    expect(normalizeAndSortTags(['内部', '外部', '珞石'], { preferTag: '内部' })).toEqual([
      '内部',
      '珞石'
    ])
    expect(normalizeAndSortTags(['外部', '内部', '珞石'], { preferTag: '外部' })).toEqual([
      '外部',
      '珞石'
    ])
    expect(normalizeAndSortTags(['Internal', '外部', '珞石'], { preferTag: 'Internal' })).toEqual([
      'Internal',
      '珞石'
    ])

    // Same-scope duplicates collapse cleanly
    expect(normalizeAndSortTags(['Internal', '内部', '测试'])).toEqual(['内部', '测试'])
  })

  it('toggles, applies, and removes tags cleanly while keeping pinyin order & scope exclusivity', () => {
    // Adding 内部 when 外部 is active clears 外部 and puts 内部 first
    expect(toggleMeetingTag(['外部', '星动纪元', '测试'], '内部')).toEqual([
      '内部',
      '测试',
      '星动纪元'
    ])

    // Adding 外部 when 内部 is active clears 内部 and puts 外部 first
    expect(toggleMeetingTag(['内部', '星动纪元', '测试'], '外部')).toEqual([
      '外部',
      '测试',
      '星动纪元'
    ])

    // Toggling active 内部 removes it (allowing neither scope tag)
    expect(toggleMeetingTag(['内部', '星动纪元', '测试'], '内部')).toEqual(['测试', '星动纪元'])

    // Toggling non-scope tags inserts in pinyin position or removes case-insensitively
    expect(toggleMeetingTag(['内部', '星动纪元'], '北京擎天')).toEqual([
      '内部',
      '北京擎天',
      '星动纪元'
    ])
    expect(toggleMeetingTag(['内部', 'VR', '测试'], 'vr')).toEqual(['内部', '测试'])

    // applyMeetingTag is idempotent and enforces mutual exclusivity
    expect(applyMeetingTag(['外部', '售后'], '内部')).toEqual(['内部', '售后'])
    expect(applyMeetingTag(['内部', '售后'], '内部')).toEqual(['内部', '售后'])
    expect(applyMeetingTag(['星动纪元', '售后'], '测试')).toEqual(['测试', '售后', '星动纪元'])

    // removeMeetingTag removes scope or custom tags and preserves sorted order
    expect(removeMeetingTag(['内部', '星动纪元', '测试'], '内部')).toEqual(['测试', '星动纪元'])
    expect(removeMeetingTag(['Internal', '测试'], '内部')).toEqual(['测试'])
    expect(removeMeetingTag(['内部', '测试', '售后'], '测试')).toEqual(['内部', '售后'])
  })
})
