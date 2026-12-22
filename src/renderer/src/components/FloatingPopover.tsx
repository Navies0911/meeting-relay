import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

interface FloatingPopoverProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  align?: 'left' | 'right' | 'match-width'
  offset?: number
  minWidth?: number
  maxHeight?: number
  className?: string
  children: ReactNode
}

const VIEWPORT_PADDING = 10

/**
 * Portal-rendered floating popover/dropdown anchored to a trigger element.
 * Renders directly inside `document.body` with `position: fixed` and `z-[9999]`
 * so backdrop-blur headers, overflow containers, waveforms, or window zooming
 * can never clip or occlude the menu.
 */
export function FloatingPopover({
  open,
  anchorRef,
  onClose,
  align = 'right',
  offset = 6,
  minWidth,
  maxHeight = 360,
  className = '',
  children
}: FloatingPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{
    top: number
    left: number
    width?: number
    computedMaxHeight: number
    ready: boolean
  }>({
    top: 0,
    left: 0,
    computedMaxHeight: maxHeight,
    ready: false
  })

  useLayoutEffect(() => {
    if (!open) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev))
      return
    }

    const updatePosition = () => {
      const anchor = anchorRef.current
      if (!anchor) return

      const anchorRect = anchor.getBoundingClientRect()
      const popEl = popoverRef.current
      const popRect = popEl?.getBoundingClientRect()

      const vw = window.innerWidth
      const vh = window.innerHeight

      const desiredWidth =
        align === 'match-width'
          ? Math.max(anchorRect.width, minWidth ?? 0)
          : popRect?.width || minWidth || 240
      const clampedWidth = Math.min(desiredWidth, Math.max(160, vw - VIEWPORT_PADDING * 2))

      let left: number
      if (align === 'right') {
        left = anchorRect.right - clampedWidth
      } else {
        left = anchorRect.left
      }
      left = Math.max(VIEWPORT_PADDING, Math.min(left, vw - clampedWidth - VIEWPORT_PADDING))

      const spaceBelow = Math.max(0, vh - anchorRect.bottom - offset - VIEWPORT_PADDING)
      const spaceAbove = Math.max(0, anchorRect.top - offset - VIEWPORT_PADDING)
      const naturalHeight = popRect?.height || Math.min(maxHeight, 260)

      const openAbove = spaceBelow < Math.min(naturalHeight, 180) && spaceAbove > spaceBelow
      const availableVertical = openAbove ? spaceAbove : spaceBelow
      const computedMaxHeight = Math.max(120, Math.min(maxHeight, availableVertical))
      const effectiveHeight = Math.min(naturalHeight, computedMaxHeight)

      let top = openAbove
        ? anchorRect.top - offset - effectiveHeight
        : anchorRect.bottom + offset
      top = Math.max(VIEWPORT_PADDING, Math.min(top, vh - effectiveHeight - VIEWPORT_PADDING))

      setCoords({
        top: Math.round(top),
        left: Math.round(left),
        width: align === 'match-width' ? Math.round(clampedWidth) : undefined,
        computedMaxHeight: Math.round(computedMaxHeight),
        ready: true
      })
    }

    updatePosition()
    const rafId = window.requestAnimationFrame(updatePosition)

    const onViewportChange = () => updatePosition()
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)

    let resizeObs: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObs = new ResizeObserver(updatePosition)
      if (anchorRef.current) resizeObs.observe(anchorRef.current)
      if (popoverRef.current) resizeObs.observe(popoverRef.current)
    }

    return () => {
      window.cancelAnimationFrame(rafId)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
      resizeObs?.disconnect()
    }
  }, [open, anchorRef, align, offset, minWidth, maxHeight])

  useEffect(() => {
    if (!open) return

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (anchorRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      onClose()
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }

    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, anchorRef, onClose])

  if (!open || typeof document === 'undefined') {
    return null
  }

  return createPortal(
    <div
      ref={popoverRef}
      style={{
        position: 'fixed',
        top: coords.top,
        left: coords.left,
        width: coords.width,
        maxWidth: `calc(100vw - ${VIEWPORT_PADDING * 2}px)`,
        maxHeight: coords.computedMaxHeight,
        visibility: coords.ready ? 'visible' : 'hidden',
        zIndex: 9999
      }}
      className={`overflow-y-auto ${coords.ready ? 'animate-mr-fade-in' : ''} ${className}`}
    >
      {children}
    </div>,
    document.body
  )
}
