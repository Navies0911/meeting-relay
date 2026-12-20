import {
  Globe,
  MessageSquare,
  Mic,
  PhoneCall,
  Upload,
  Video
} from 'lucide-react'
import type { LocaleCode } from '../../../shared/types'
import { getAppVisual } from '../lib/format'

interface AppBadgeProps {
  appId: string
  appName?: string
  locale: LocaleCode
  size?: 'xs' | 'sm'
}

export function AppBadge({ appId, appName, locale, size = 'xs' }: AppBadgeProps) {
  const meta = getAppVisual(appId, appName)
  const label =
    meta.iconKind === 'manual' && appName
      ? appName
      : locale === 'zh-CN'
        ? meta.shortLabelZh
        : meta.shortLabelEn

  const iconCls = size === 'xs' ? 'h-3 w-3' : 'h-3.5 w-3.5'

  const renderIcon = () => {
    switch (meta.iconKind) {
      case 'wechat':
        return <MessageSquare className={iconCls} />
      case 'feishu':
      case 'wecom':
      case 'dingtalk':
        return <PhoneCall className={iconCls} />
      case 'tencent':
      case 'zoom':
      case 'teams':
        return <Video className={iconCls} />
      case 'browser':
        return <Globe className={iconCls} />
      case 'import':
        return <Upload className={iconCls} />
      case 'manual':
      default:
        return <Mic className={iconCls} />
    }
  }

  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 rounded-md border font-medium whitespace-nowrap ${
        size === 'xs' ? 'px-1.5 py-0.5 text-[11px] leading-tight' : 'px-2 py-0.5 text-xs'
      } ${meta.badgeClass}`}
    >
      <span className="shrink-0">{renderIcon()}</span>
      <span className="truncate">{label}</span>
    </span>
  )
}
