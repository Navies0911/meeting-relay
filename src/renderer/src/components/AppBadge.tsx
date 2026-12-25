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
  variant?: 'pill' | 'plain'
}

function getAppIconColorClass(kind: ReturnType<typeof getAppVisual>['iconKind']): string {
  switch (kind) {
    case 'feishu':
      return 'text-sky-600 dark:text-sky-400'
    case 'wecom':
      return 'text-teal-600 dark:text-teal-400'
    case 'wechat':
      return 'text-emerald-600 dark:text-emerald-400'
    case 'tencent':
      return 'text-blue-600 dark:text-blue-400'
    case 'dingtalk':
      return 'text-cyan-600 dark:text-cyan-400'
    case 'zoom':
      return 'text-indigo-600 dark:text-indigo-400'
    case 'teams':
      return 'text-violet-600 dark:text-violet-400'
    case 'browser':
      return 'text-amber-600 dark:text-amber-400'
    case 'import':
      return 'text-purple-600 dark:text-purple-400'
    case 'manual':
    default:
      return 'text-slate-500 dark:text-slate-400'
  }
}

export function AppBadge({
  appId,
  appName,
  locale,
  size = 'xs',
  variant = 'pill'
}: AppBadgeProps) {
  const meta = getAppVisual(appId, appName)
  const label =
    meta.iconKind === 'manual' && appName
      ? appName
      : locale === 'zh-CN'
        ? meta.shortLabelZh
        : meta.shortLabelEn

  const iconCls = size === 'xs' ? 'h-3 w-3' : 'h-3.5 w-3.5'
  const iconColor = getAppIconColorClass(meta.iconKind)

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

  if (variant === 'plain') {
    return (
      <span
        className={`inline-flex max-w-full items-center gap-1 font-medium whitespace-nowrap text-[#475569] dark:text-slate-300 ${
          size === 'xs' ? 'text-[11px] leading-tight' : 'text-xs'
        }`}
      >
        <span className={`shrink-0 ${iconColor}`}>{renderIcon()}</span>
        <span className="truncate">{label}</span>
      </span>
    )
  }

  return (
    <span
      className={`inline-flex max-w-full items-center gap-1.5 rounded-md border border-[#E5E8EF] bg-[#F8F9FB] font-medium whitespace-nowrap text-[#334155] dark:border-white/[0.09] dark:bg-white/[0.05] dark:text-slate-200 ${
        size === 'xs' ? 'px-1.5 py-0.5 text-[11px] leading-tight' : 'px-2 py-0.5 text-[11.5px]'
      }`}
    >
      <span className={`shrink-0 ${iconColor}`}>{renderIcon()}</span>
      <span className="truncate">{label}</span>
    </span>
  )
}
