import { describe, expect, it } from 'vitest'
import { formatMarkdownForExport, stripMarkdownTimestamps } from './markdown'

describe('shared/markdown timestamp stripping', () => {
  it('removes inline audio jump timestamps across single, HH:MM:SS, range, multi, wrapped, and chained forms', () => {
    expect(stripMarkdownTimestamps('已完成对齐 [02:10]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [00:12:34]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [5:08]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 【01:23】。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:23-02:45]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:23 ~ 02:45]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:23, 04:56]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:23、04:56]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐（[01:23]）。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 ([01:23])。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐（[01:20]、[02:35]）。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:20] [02:35]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:20]、[02:35]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:20][02:35]。')).toBe('已完成对齐。')
    expect(stripMarkdownTimestamps('已完成对齐 [01:20] / [02:35]')).toBe('已完成对齐')
  })

  it('cleans leading, list, checkbox, bold, blockquote, heading, and table timestamps cleanly', () => {
    expect(stripMarkdownTimestamps('[01:23] 讨论了方案')).toBe('讨论了方案')
    expect(stripMarkdownTimestamps('- [01:23] 讨论了方案')).toBe('- 讨论了方案')
    expect(stripMarkdownTimestamps('  - [01:23] 缩进子项')).toBe('  - 缩进子项')
    expect(stripMarkdownTimestamps('- [ ] **推进重构** — 后端团队 [18:10]。')).toBe(
      '- [ ] **推进重构** — 后端团队。'
    )
    expect(stripMarkdownTimestamps('  - [x] [05:12] 完成联调验收 [06:00]。')).toBe(
      '  - [x] 完成联调验收。'
    )
    expect(stripMarkdownTimestamps('> [01:23] 客户原话确认。')).toBe('> 客户原话确认。')
    expect(stripMarkdownTimestamps('### [01:23] 核心议题')).toBe('### 核心议题')
    expect(stripMarkdownTimestamps('**完成对齐 [02:10]**')).toBe('**完成对齐**')
    expect(stripMarkdownTimestamps('**[01:23]** 讨论了方案')).toBe('讨论了方案')
    expect(stripMarkdownTimestamps('**我**: [01:23] 收到，马上安排。')).toBe(
      '**我**: 收到，马上安排。'
    )
    expect(stripMarkdownTimestamps('We agreed [01:23] to ship on Friday.')).toBe(
      'We agreed to ship on Friday.'
    )
    expect(stripMarkdownTimestamps('| 确认报价 [02:10] | 张三 | [02:10] |')).toBe(
      '| 确认报价 | 张三 | |'
    )
  })

  it('preserves fenced code blocks, inline code spans, Markdown links/refs, task checkboxes, and real dates/clock times', () => {
    const input = [
      '# 会议纪要',
      '- 会议时间：2026年12月25日 14:32',
      '- 下午 14:00 评审，预计 15:30 结束',
      '- [ ] 保留复选框且移除末尾时间 [04:20]。',
      '- [x] 已完成事项',
      '- 保留行内代码 `[01:23]` 和 ``foo  [02:34]  bar`` 以及移除外面的 [03:45]。',
      '- 保留链接 [01:23](https://example.com/audio#83) 与 [详情][ref] 与 [01:23][audio-ref]。',
      '',
      '[01:23]: https://example.com/audio#83',
      '',
      '```text',
      '[01:23] 保持代码块内时间戳原样',
      '【02:45】 也保持原样',
      '```',
      '',
      '~~~bash',
      'echo "[00:10:20] untouched"',
      '~~~'
    ].join('\n')

    const expected = [
      '# 会议纪要',
      '- 会议时间：2026年12月25日 14:32',
      '- 下午 14:00 评审，预计 15:30 结束',
      '- [ ] 保留复选框且移除末尾时间。',
      '- [x] 已完成事项',
      '- 保留行内代码 `[01:23]` 和 ``foo  [02:34]  bar`` 以及移除外面的。',
      '- 保留链接 [01:23](https://example.com/audio#83) 与 [详情][ref] 与 [01:23][audio-ref]。',
      '',
      '[01:23]: https://example.com/audio#83',
      '',
      '```text',
      '[01:23] 保持代码块内时间戳原样',
      '【02:45】 也保持原样',
      '```',
      '',
      '~~~bash',
      'echo "[00:10:20] untouched"',
      '~~~'
    ].join('\n')

    expect(stripMarkdownTimestamps(input)).toBe(expected)
  })

  it('formatMarkdownForExport preserves original text when includeTimestamps is true and strips when false', () => {
    const sample = '## 一、核心概览\n已完成核心里程碑对齐 [02:10]。'
    expect(formatMarkdownForExport(sample, true)).toBe(sample)
    expect(formatMarkdownForExport(sample, false)).toBe('## 一、核心概览\n已完成核心里程碑对齐。')
    expect(formatMarkdownForExport('', false)).toBe('')
    expect(formatMarkdownForExport('', true)).toBe('')
  })
})
