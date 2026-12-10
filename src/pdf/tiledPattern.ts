import { OPS, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import type { PatternData, StitchOccurrence, StitchSymbol, WholeChart } from '../types'

type TextItem = {
  str: string
  transform: number[]
  width: number
  fontName: string
}

type Cell = NonNullable<StitchOccurrence['cell']>
type Bounds = [left: number, bottom: number, right: number, top: number]
type Mark = {
  font: string
  glyph: string
  ink: string
  color?: string
  cell?: Cell
  x: number
  y: number
}

function symbolCode(font: string, glyph: string) {
  return `${font}/${glyph.codePointAt(0)}`
}

// Pattern Maker prints each symbol in its own text operation, even when
// PDF.js combines an entire row into one text item in getTextContent().
async function readPrintMarks(page: PDFPageProxy, fonts: Set<string>) {
  const { fnArray, argsArray } = await page.getOperatorList()
  const marks: Mark[] = []
  const horizontalLines: Bounds[] = []
  const verticalLines: Bounds[] = []
  let font = ''
  let fill = '#000000'
  let swatch: { bounds: Bounds; color: string } | undefined
  let x = 0
  let y = 0

  fnArray.forEach((op, index) => {
    const args = argsArray[index]
    switch (op) {
      case OPS.beginText:
        x = 0
        y = 0
        break
      case OPS.setFont:
        font = args[0]
        break
      case OPS.setFillRGBColor:
        fill = args[0]
        break
      case OPS.setLeadingMoveText:
      case OPS.moveText:
        x += args[0]
        y += args[1]
        break
      case OPS.setTextMatrix:
        x = args[4]
        y = args[5]
        break
      case OPS.constructPath: {
        if (!args[2]) break
        const bounds = Array.from(args[2]) as Bounds
        const [left, bottom, right, top] = bounds
        const width = right - left
        const height = top - bottom
        if (args[0] === OPS.fill && width > 2 && Math.abs(width - height) < 0.3) {
          swatch = { color: fill, bounds }
        }
        if (args[0] === OPS.stroke) {
          if (width > 200 && height < 0.01) horizontalLines.push(bounds)
          if (height > 200 && width < 0.01) verticalLines.push(bounds)
        }
        break
      }
      case OPS.showText: {
        if (!fonts.has(font)) break
        const glyph = args[0][0]?.unicode as string | undefined
        if (args[0].length !== 1 || !glyph?.trim()) break
        const mark: Mark = { font, glyph, ink: fill, x, y }
        if (swatch) {
          const [left, bottom, right, top] = swatch.bounds
          if (x >= left - 0.25 && x <= right && y >= bottom && y <= top) {
            mark.color = swatch.color
            mark.cell = { left, top, size: right - left }
          }
        }
        marks.push(mark)
        break
      }
    }
  })

  return { marks, horizontalLines, verticalLines }
}

function findGrid(
  ticks: { across: TextItem[]; down: TextItem[] },
  horizontalLines: Bounds[],
  verticalLines: Bounds[],
) {
  const across = ticks.across.sort((a, b) => Number(a.str) - Number(b.str))
  const down = ticks.down.sort((a, b) => Number(a.str) - Number(b.str))
  const center = (item: TextItem, axis: number) => item.transform[axis] + item.width / 2
  const pitch = (center(across[1], 4) - center(across[0], 4)) /
    (Number(across[1].str) - Number(across[0].str))
  if (!Number.isFinite(pitch) || pitch <= 0) return null

  // The repeated horizontal grid lines share their left and right endpoints.
  // The three-cell overlap can shorten those lines on the left of a tile.
  const spans = new Map<string, Bounds[]>()
  for (const line of horizontalLines) {
    const key = `${line[0].toFixed(1)}/${line[2].toFixed(1)}`
    const group = spans.get(key) ?? []
    group.push(line)
    spans.set(key, group)
  }
  const rows = [...spans.values()].sort((a, b) => b.length - a.length)[0]
  if (!rows || rows.length < 10) return null
  const top = Math.max(...rows.map((line) => line[1]))
  const bottom = Math.min(...rows.map((line) => line[1]))
  const right = rows[0][2]
  const columns = verticalLines.filter((line) => (
    Math.abs(line[1] - bottom) < 0.25 && line[3] <= top + 0.25 &&
    line[3] >= top - pitch * 4 && line[0] <= right
  ))
  if (columns.length < 10) return null
  const left = Math.min(...columns.map((line) => line[0]))
  const columnOffset = Math.round(Number(across[0].str) - (center(across[0], 4) - left) / pitch)
  const rowOffset = Math.round(Number(down[0].str) - (top - center(down[0], 5)) / pitch)
  const consistent = across.every((tick) => (
    Math.abs(Number(tick.str) - columnOffset - (center(tick, 4) - left) / pitch) < 0.1
  )) && down.every((tick) => (
    Math.abs(Number(tick.str) - rowOffset - (top - center(tick, 5)) / pitch) < 0.1
  ))
  if (!consistent) return null
  return {
    left, top, pitch, columnOffset, rowOffset,
    width: Math.round((right - left) / pitch),
    height: Math.round((top - bottom) / pitch),
  }
}

type TileGrid = NonNullable<ReturnType<typeof findGrid>> & { page: number }

function assembleChart(grids: TileGrid[], pitch: number): WholeChart {
  const parts = grids.map((grid) => {
    const leftNeighbor = grids.find((other) => (
      other.rowOffset === grid.rowOffset && other.columnOffset < grid.columnOffset &&
      other.columnOffset + other.width > grid.columnOffset
    ))
    const topNeighbor = grids.find((other) => (
      other.columnOffset === grid.columnOffset && other.rowOffset < grid.rowOffset &&
      other.rowOffset + other.height > grid.rowOffset
    ))
    // Keep the original symbols from the preceding page and crop the
    // gray copies out of the following page.
    const skipColumns = leftNeighbor ? leftNeighbor.columnOffset + leftNeighbor.width - grid.columnOffset : 0
    const skipRows = topNeighbor ? topNeighbor.rowOffset + topNeighbor.height - grid.rowOffset : 0
    return {
      page: grid.page,
      left: (grid.columnOffset + skipColumns) * pitch,
      top: (grid.rowOffset + skipRows) * pitch,
      width: (grid.width - skipColumns) * pitch,
      height: (grid.height - skipRows) * pitch,
      sourceLeft: grid.left + skipColumns * grid.pitch,
      sourceTop: grid.top - skipRows * grid.pitch,
    }
  })
  return {
    width: Math.max(...parts.map(({ left, width }) => left + width)),
    height: Math.max(...parts.map(({ top, height }) => top + height)),
    parts,
  }
}

async function readLegend(page: PDFPageProxy, items: TextItem[]) {
  const headingRows = items.filter((item) => /^Floss Used\b/i.test(item.str))
  const sections = headingRows.map((heading) => {
    const y = heading.transform[5]
    const line = items.filter((item) => Math.abs(item.transform[5] - y) < 0.1)
      .map((item) => item.str).join(' ')
    const kind = /\b(Full|Half)\s+Stitches\b/i.exec(line)?.[1].toLowerCase()
    return { y, kind }
  }).sort((a, b) => a.y - b.y)
  const sectionAt = (y: number) => sections.find((section) => y < section.y)
  const strandsColumn = items.find(({ str }) => str === 'Strands Type')?.transform[4] ?? 0
  const fonts = new Set(items.filter((item) => (
    Array.from(item.str.trim()).length === 1 &&
    sectionAt(item.transform[5])?.kind &&
    item.transform[4] < strandsColumn
  )).map((item) => item.fontName))
  const { marks } = await readPrintMarks(page, fonts)
  const byCode = new Map<string, StitchSymbol[]>()
  const otherSymbols = new Set<string>()
  for (const mark of marks) {
    const code = symbolCode(mark.font, mark.glyph)
    const section = sectionAt(mark.y)
    if (!section?.kind) {
      if (section) otherSymbols.add(code)
      continue
    }
    const { kind } = section
    if (!mark.color || !mark.cell) continue
    const threads = items.filter((item) => (
      /^DMC$/i.test(item.str) && Math.abs(item.transform[5] - mark.y) < 6
    )).map((brand) => {
      const number = items.find((item) => (
        item.transform[4] > brand.transform[4] &&
        Math.abs(item.transform[5] - brand.transform[5]) < 0.1
      ))
      return number?.str
    }).filter(Boolean)
    if (!threads.length) continue
    const key = `${kind}/${mark.glyph.codePointAt(0)}/${mark.color.slice(1)}`
    const symbol: StitchSymbol = {
      key,
      label: `DMC ${threads.join(' + ')} · ${kind === 'full' ? 'Full' : 'Half'}`,
      count: 0,
      color: mark.color,
      webGlyph: null,
      sample: {
        id: '', key, x: mark.x, y: mark.y, width: mark.cell.size,
        height: mark.cell.size, glyph: mark.glyph, fontName: mark.font, cell: mark.cell,
      },
    }
    const options = byCode.get(code) ?? []
    options.push(symbol)
    byCode.set(code, options)
  }
  return { fonts, byCode, otherSymbols }
}

export async function extractTiledPattern(document: PDFDocumentProxy): Promise<PatternData | null> {
  const pages = []
  for (let number = 1; number <= document.numPages; number++) {
    const page = await document.getPage(number)
    const { items } = await page.getTextContent({ disableNormalization: true })
    const text = items.flatMap((item) => 'str' in item && item.str.trim() ? [item] : [])
    pages.push({ page, text })
  }

  const legend = pages.find(({ text }) => (
    /Floss Used\s+for\s+(Full|Half)\s+Stitches:/i.test(text.map((item) => item.str).join(' '))
  ))
  if (!legend) return null

  const { fonts, byCode, otherSymbols } = await readLegend(legend.page, legend.text)
  const tiles = new Map<number, Map<string, StitchOccurrence>>()
  const grids: TileGrid[] = []
  const referencePages: NonNullable<PatternData['tiled']>['referencePages'] = []
  const canonical = new Map<string, StitchOccurrence>()
  const byPosition = new Map<string, StitchOccurrence[]>()
  const copies: Array<{
    position: string
    occurrence: Omit<StitchOccurrence, 'id' | 'key'>
    tile: Map<string, StitchOccurrence>
  }> = []
  const unrecognized = 'The tiled PDF has a stitch grid or symbol key that StitchTracker could not read.'

  for (const { page, text } of pages) {
    const numbers = text.filter((item) => /^\d+$/.test(item.str))
    const across = numbers.filter(({ transform }) => (
      transform[1] === 0 && transform[2] === 0 && transform[5] > page.view[3] * 0.9
    ))
    const down = numbers.filter(({ transform }) => (
      transform[0] === 0 && transform[3] === 0 && transform[4] < page.view[2] * 0.1
    ))
    if (across.length < 2 || down.length < 2) {
      const joined = text.map((item) => item.str).join(' ')
      if (page.pageNumber === 1 && !joined) {
        referencePages.push({ page: 1, label: 'Preview' })
      } else if (/Floss Used\b/i.test(joined)) {
        referencePages.push({
          page: page.pageNumber,
          label: page === legend.page ? 'Floss key' : 'Floss key (continued)',
        })
      } else if (/Usage Summary\b/i.test(joined)) {
        referencePages.push({ page: page.pageNumber, label: 'Usage summary' })
      }
      continue
    }

    const { marks, horizontalLines, verticalLines } = await readPrintMarks(page, fonts)
    const grid = findGrid({ across, down }, horizontalLines, verticalLines)
    if (!grid) throw new Error(unrecognized)
    const pitch = grids[0]?.pitch ?? grid.pitch
    if (Math.abs(grid.pitch - pitch) > 0.01) throw new Error(unrecognized)
    grids.push({ page: page.pageNumber, ...grid })
    const tile = new Map<string, StitchOccurrence>()
    tiles.set(page.pageNumber, tile)
    for (const mark of marks) {
      const column = Math.floor((mark.x - grid.left) / grid.pitch)
      const row = Math.floor((grid.top - mark.y) / grid.pitch)
      if (column < 0 || column >= grid.width || row < 0 || row >= grid.height) continue
      const code = symbolCode(mark.font, mark.glyph)
      const options = byCode.get(code)
      if (!options && otherSymbols.has(code)) continue
      if (!options) throw new Error(unrecognized)
      const occurrence = {
        x: mark.x, y: mark.y, width: grid.pitch, height: grid.pitch,
        glyph: mark.glyph, fontName: mark.font,
        cell: {
          left: grid.left + column * grid.pitch,
          top: grid.top - row * grid.pitch,
          size: grid.pitch,
        },
      }
      const chartColumn = column + grid.columnOffset
      const chartRow = row + grid.rowOffset
      const coordinates = `${chartColumn}/${chartRow}`
      const position = `${coordinates}/${code}`
      if (mark.ink !== '#000000') {
        copies.push({ position, occurrence, tile })
        continue
      }
      // Some full and half stitches reuse the same glyph. The symbol's
      // background swatch disambiguates those entries in the printed key.
      const symbol = options.length === 1 ? options[0] : options.find(({ color }) => color === mark.color)
      if (!symbol) throw new Error(unrecognized)
      const id = `stitch/${coordinates}/${symbol.key}`
      const entry = { ...occurrence, id, key: symbol.key }
      tile.set(id, entry)
      if (canonical.has(id)) continue
      canonical.set(id, {
        ...entry,
        cell: { left: chartColumn * pitch, top: -chartRow * pitch, size: pitch },
      })
      const matches = byPosition.get(position) ?? []
      matches.push(entry)
      byPosition.set(position, matches)
      symbol.count++
    }
  }

  if (tiles.size < 2) return null
  for (const { position, occurrence, tile } of copies) {
    // Overlap glyphs are gray and lose the original swatch color. Match
    // them to the already registered stitch on the adjoining tile.
    const matches = byPosition.get(position)
    if (matches?.length !== 1) throw new Error(unrecognized)
    const { id, key } = matches[0]
    if (!tile.has(id)) tile.set(id, { ...occurrence, id, key })
  }

  return {
    occurrences: [...canonical.values()],
    symbols: [...byCode.values()].flat().filter(({ count }) => count > 0)
      .sort((a, b) => b.count - a.count),
    tiled: {
      tiles: new Map([...tiles].map(([page, stitches]) => [page, [...stitches.values()]])),
      referencePages,
      legendPage: legend.page.pageNumber,
      whole: assembleChart(grids, grids[0].pitch),
    },
  }
}
