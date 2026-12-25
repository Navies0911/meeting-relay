import { describe, expect, it } from 'vitest'
import {
  buildStorageFileTitle,
  formatLocalDateTimeForTitle,
  getDisplayMeetingTitle,
  stripTitlePrefixes
} from './title'

describe('shared/title domain logic', () => {
  it('strips leading 【tag】/[tag] prefixes, leading timestamps, and trailing timestamps iteratively', () => {
    // Real-world legacy title patterns from user screenshots
    expect(stripTitlePrefixes('2026-12-25 14:32 艾欧智能新员工具身数据产品与技术培训')).toBe(
      '艾欧智能新员工具身数据产品与技术培训'
    )
    expect(stripTitlePrefixes('【内部】 2026-12-23 10:53 艾欧智能产品周会')).toBe(
      '艾欧智能产品周会'
    )
    expect(stripTitlePrefixes('【内部】【珞石】2026-12-23 10-53 艾欧智能产品周会')).toBe(
      '艾欧智能产品周会'
    )
    expect(stripTitlePrefixes('【珞石】 2026-12-23 09:29 具身智能算法对齐')).toBe(
      '具身智能算法对齐'
    )
    expect(stripTitlePrefixes('VR遥操作通信异常与回零后相机标定')).toBe(
      'VR遥操作通信异常与回零后相机标定'
    )

    // Various date/time separators and bracket styles
    expect(stripTitlePrefixes('[External] 2026/12/23 09:29 Client Kickoff')).toBe('Client Kickoff')
    expect(stripTitlePrefixes('2026-12-23 09:29 【内部】 具身智能讨论')).toBe('具身智能讨论')
    expect(stripTitlePrefixes('2026年12月25日 14:32 艾欧智能培训')).toBe('艾欧智能培训')
    expect(stripTitlePrefixes('2026年12月25日 14时32分 艾欧智能培训')).toBe('艾欧智能培训')
    expect(stripTitlePrefixes('2026-12-25 产品周会')).toBe('产品周会')
    expect(stripTitlePrefixes('2026-12-25T14:32:00Z 产品周会')).toBe('产品周会')
    expect(stripTitlePrefixes('20261225_1432 产品周会')).toBe('产品周会')

    // Trailing redundant timestamps
    expect(stripTitlePrefixes('产品方案同步 - 2026-12-25 14:32')).toBe('产品方案同步')
    expect(stripTitlePrefixes('产品方案同步 (2026-12-25 14:32)')).toBe('产品方案同步')
    expect(stripTitlePrefixes('产品方案同步（2026年12月25日 14:32）')).toBe('产品方案同步')
    expect(stripTitlePrefixes('产品方案同步 [2026-12-25 14:32]')).toBe('产品方案同步')
    expect(stripTitlePrefixes('产品方案同步 - 2026-12-25')).toBe('产品方案同步')
    expect(stripTitlePrefixes('【内部】 2026-12-25 14:32 产品方案同步 (2026-12-25 14:32)')).toBe(
      '产品方案同步'
    )

    // Preserves legitimate numbers, years, and version tags in topic titles
    expect(stripTitlePrefixes('2026年Q4产品规划')).toBe('2026年Q4产品规划')
    expect(stripTitlePrefixes('2026-12-25 100人发布会筹备')).toBe('100人发布会筹备')
    expect(stripTitlePrefixes('2026-12-25 2027年路线图对齐')).toBe('2027年路线图对齐')
    expect(stripTitlePrefixes('产品方案 (v2.1)')).toBe('产品方案 (v2.1)')

    // Only prefixes/timestamps -> empty string
    expect(stripTitlePrefixes('2026-12-25 14:32')).toBe('')
    expect(stripTitlePrefixes('【内部】 2026-12-25 14:32')).toBe('')
    expect(stripTitlePrefixes('【内部】')).toBe('')
    expect(stripTitlePrefixes('   ')).toBe('')
  })

  it('produces clean uniform display titles with localized non-duplicating app fallbacks', () => {
    expect(getDisplayMeetingTitle('【内部】 2026-12-23 10:53 艾欧培训', '飞书', 'zh-CN')).toBe(
      '艾欧培训'
    )
    expect(getDisplayMeetingTitle('2026-12-25 14:32', '飞书', 'zh-CN')).toBe('飞书会议')
    expect(getDisplayMeetingTitle('2026-12-25 14:32', '飞书 / Lark', 'zh-CN')).toBe('飞书会议')
    expect(getDisplayMeetingTitle('2026-12-25 14:32', '飞书 / Lark', 'en-US')).toBe('Lark Meeting')
    expect(getDisplayMeetingTitle('', '腾讯会议', 'zh-CN')).toBe('腾讯会议')
    expect(getDisplayMeetingTitle('', 'Feishu', 'en-US')).toBe('Feishu Meeting')
    expect(getDisplayMeetingTitle('', 'Feishu Meeting', 'en-US')).toBe('Feishu Meeting')
    expect(getDisplayMeetingTitle('', '手动录制', 'zh-CN')).toBe('手动录制')
    expect(getDisplayMeetingTitle('', 'Manual Recording', 'en-US')).toBe('Manual Recording')
    expect(getDisplayMeetingTitle('', undefined, 'zh-CN')).toBe('未命名会议')
    expect(getDisplayMeetingTitle('', undefined, 'en-US')).toBe('Untitled Meeting')
    expect(getDisplayMeetingTitle('【内部】 2026-12-25 14:32', undefined, 'zh-CN')).toBe(
      '未命名会议'
    )
  })

  it('formats local date/time and builds canonical timestamped + sorted-tag storage file titles without duplication', () => {
    expect(formatLocalDateTimeForTitle('2026-12-25T14:32:00', 'display')).toBe('2026-12-25 14:32')
    expect(formatLocalDateTimeForTitle('2026-12-25T14:32:00', 'filename')).toBe('2026-12-25 14-32')

    // Tags are normalized, deduplicated, mutually exclusive (内部 vs 外部), and sorted (scope first, then pinyin)
    expect(
      buildStorageFileTitle('2026-12-25T14:32:00', '艾欧智能培训', ['星动纪元', '测试', '内部'])
    ).toBe('【内部】【测试】【星动纪元】2026-12-25 14-32 艾欧智能培训')

    // Never duplicates legacy 【tag】 prefixes or timestamps
    expect(
      buildStorageFileTitle(
        '2026-12-23T10:53:00',
        '【外部】 2026-12-23 10:53 艾欧智能周会 - 2026-12-23 10:53',
        ['星动纪元', '外部', '内部', '珞石']
      )
    ).toBe('【内部】【珞石】【星动纪元】2026-12-23 10-53 艾欧智能周会')

    // Untagged storage file keeps timestamped title
    expect(buildStorageFileTitle('2026-12-25T09:05:00', '客户/报价:讨论*', [])).toBe(
      '2026-12-25 09-05 客户 报价 讨论'
    )

    // Empty topic falls back cleanly to date/time only
    expect(buildStorageFileTitle('2026-12-25T09:05:00', '【内部】 2026-12-25 09:05', ['内部'])).toBe(
      '【内部】2026-12-25 09-05'
    )
  })
})
