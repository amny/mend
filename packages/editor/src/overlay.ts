// Hover frame and element label, and the frame of the block the block operations act on (Phase 3), drawn in the
// parent page on top of the iframe (V-03, V-04). Nothing is added to the iframe DOM.

export interface Overlay {
  /**
   * `rect` is in the iframe viewport's coordinates. The label covers the text above the frame, so it can wait for
   * `labelDelayMs`; every call starts the wait again.
   */
  readonly show: (rect: DOMRectReadOnly, label: string, labelDelayMs?: number) => void
  /** Hides the label (shown or waiting) and keeps the frame. */
  readonly hideLabel: () => void
  readonly hide: () => void
}

const ACCENT = '#2FA39A'

/** 'hover': the element under the mouse; 'block': the chosen block (dashed, no fill, no label). */
export type OverlayKind = 'hover' | 'block'

export function createOverlay(
  layer: HTMLElement,
  frame: HTMLIFrameElement,
  kind: OverlayKind = 'hover',
): Overlay {
  const doc = layer.ownerDocument
  const box = doc.createElement('div')
  box.dataset.mendOverlay = kind
  Object.assign(box.style, {
    position: 'absolute',
    display: 'none',
    border: `1.5px ${kind === 'block' ? 'dashed' : 'solid'} ${ACCENT}`,
    borderRadius: '3px',
    background: kind === 'block' ? 'transparent' : 'rgba(47, 163, 154, 0.06)',
    pointerEvents: 'none',
    boxSizing: 'border-box',
  })
  const label = doc.createElement('div')
  Object.assign(label.style, {
    position: 'absolute',
    left: '-1.5px',
    bottom: '100%',
    padding: '1px 6px',
    font: '11px/16px ui-monospace, SFMono-Regular, Menlo, monospace',
    color: '#FFFFFF',
    background: ACCENT,
    borderRadius: '3px 3px 0 0',
    whiteSpace: 'nowrap',
  })
  // The status bar already names the chosen block.
  if (kind === 'hover') box.append(label)
  layer.append(box)

  let timer: number | undefined
  const hideLabel = (): void => {
    doc.defaultView?.clearTimeout(timer)
    label.style.display = 'none'
  }
  const showLabel = (): void => {
    label.style.display = 'block'
  }

  return {
    show: (rect, text, labelDelayMs = 0) => {
      const x = frame.offsetLeft + frame.clientLeft + rect.left
      const y = frame.offsetTop + frame.clientTop + rect.top
      Object.assign(box.style, {
        display: 'block',
        left: `${x - 2}px`,
        top: `${y - 2}px`,
        width: `${rect.width + 4}px`,
        height: `${rect.height + 4}px`,
      })
      // Put the label inside the box when there is no room above it.
      label.style.bottom = y < 18 ? '' : '100%'
      label.style.top = y < 18 ? '0' : ''
      label.textContent = text
      hideLabel()
      if (labelDelayMs > 0) timer = doc.defaultView?.setTimeout(showLabel, labelDelayMs)
      else showLabel()
    },
    hideLabel,
    hide: () => {
      hideLabel()
      box.style.display = 'none'
    },
  }
}
