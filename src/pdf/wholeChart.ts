import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { WholeChart } from '../types'

type Rect = { left: number; top: number; width: number; height: number }

export async function renderWholeChart(
  document: PDFDocumentProxy,
  chart: WholeChart,
  context: CanvasRenderingContext2D,
  region: Rect,
  zoom: number,
  outputScale: number,
  signal: AbortSignal,
) {
  const scratch = context.canvas.ownerDocument.createElement('canvas')
  const scratchContext = scratch.getContext('2d', { alpha: false })
  if (!scratchContext) return
  const ratio = zoom * outputScale
  const offsetX = region.left * outputScale
  const offsetY = region.top * outputScale
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, context.canvas.width, context.canvas.height)

  try {
    for (const part of chart.parts) {
      if (signal.aborted) return
      const left = Math.max(0, Math.round(part.left * ratio - offsetX))
      const top = Math.max(0, Math.round(part.top * ratio - offsetY))
      const right = Math.min(context.canvas.width, Math.round((part.left + part.width) * ratio - offsetX))
      const bottom = Math.min(context.canvas.height, Math.round((part.top + part.height) * ratio - offsetY))
      if (right <= left || bottom <= top) continue

      const page = await document.getPage(part.page)
      if (signal.aborted) return
      const viewport = page.getViewport({ scale: ratio })
      const [sourceX, sourceY] = viewport.convertToViewportPoint(part.sourceLeft, part.sourceTop)
      scratch.width = right - left
      scratch.height = bottom - top
      const task = page.render({
        canvas: scratch,
        canvasContext: scratchContext,
        viewport,
        transform: [
          1, 0, 0, 1,
          part.left * ratio - offsetX - left - sourceX,
          part.top * ratio - offsetY - top - sourceY,
        ],
      })
      const cancel = () => task.cancel()
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await task.promise
        if (!signal.aborted) context.drawImage(scratch, left, top)
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    }
  } finally {
    scratch.width = 1
    scratch.height = 1
  }
}
