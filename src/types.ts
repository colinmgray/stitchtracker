import type { PDFDocumentProxy } from 'pdfjs-dist'

export type PatternSource = {
  name: string
  document: PDFDocumentProxy
  bundled: boolean
}

export type StitchOccurrence = {
  id: string
  key: string
  x: number
  y: number
  width: number
  height: number
  glyph: string
  fontName: string
  cell?: { left: number; top: number; size: number }
}

export type StitchSymbol = {
  key: string
  label: string
  count: number
  sample: StitchOccurrence
  webGlyph: string | null
  color?: string
}

export type WholeChart = {
  width: number
  height: number
  parts: Array<{
    page: number
    left: number
    top: number
    width: number
    height: number
    sourceLeft: number
    sourceTop: number
  }>
}

export type PatternData = {
  occurrences: StitchOccurrence[]
  symbols: StitchSymbol[]
  tiled?: {
    tiles: Map<number, StitchOccurrence[]>
    referencePages: Array<{ page: number; label: string }>
    legendPage: number
    whole: WholeChart
  }
}
