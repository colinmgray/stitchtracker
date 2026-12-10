import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy, PageViewport } from 'pdfjs-dist'
import { MIN_WHOLE_ZOOM, PatternViewer } from './components/PatternViewer'
import { SymbolPanel } from './components/SymbolPanel'
import { TransferDialog } from './components/TransferDialog'
import {
  extractPattern,
  buildHighResolutionGlyphs,
  extractFallbackGlyphs,
  extractSymbolColors,
  loadBundledPattern,
  loadUploadedPattern,
} from './pdf/pattern'
import type { PatternData, PatternSource, StitchOccurrence } from './types'
import {
  loadProgress, restoreCompletedCells, saveProgress, serializeCompletedCells, type CompletedCells,
} from './storage/progress'
import { loadProjects, saveProject, type SavedProject } from './storage/projects'

type LoadState = 'loading' | 'ready' | 'error'
type SaveState = 'saved' | 'saving' | 'error'

const EMPTY_PATTERN: PatternData = { occurrences: [], symbols: [] }
const NO_STITCHES: StitchOccurrence[] = []
const WHOLE_CHART_PAGE = 0
const DEFAULT_ZOOM = 1.25
const BUNDLED_PROJECT = 'bundled'

export default function App() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const viewerFrameRef = useRef<HTMLDivElement>(null)
  const sourceDocumentRef = useRef<PDFDocumentProxy | null>(null)
  const bundledProgressKeyRef = useRef('')
  const ingestionRef = useRef(0)
  const pendingSaveRef = useRef<(() => void) | null>(null)
  const saveQueueRef = useRef(Promise.resolve())
  const symbolImagesBuiltRef = useRef(false)
  const symbolColorsBuiltRef = useRef(false)
  const [source, setSource] = useState<PatternSource | null>(null)
  const [projects, setProjects] = useState<Map<string, SavedProject>>(new Map())
  const [projectId, setProjectId] = useState(BUNDLED_PROJECT)
  const [projectNotice, setProjectNotice] = useState('')
  const [pattern, setPattern] = useState<PatternData>(EMPTY_PATTERN)
  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [error, setError] = useState('')
  const [visibleSymbols, setVisibleSymbols] = useState<Set<string>>(new Set())
  const [activeSymbolKey, setActiveSymbolKey] = useState<string | null>(null)
  const [completedCells, setCompletedCells] = useState<CompletedCells>(new Map())
  const [progressStorageKey, setProgressStorageKey] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [paintEnabled, setPaintEnabled] = useState(true)
  const [showCompleted, setShowCompleted] = useState(true)
  const [lowPerformance, setLowPerformance] = useState(false)
  const [symbolImages, setSymbolImages] = useState<Map<string, string>>(new Map())
  const [symbolImageVersion, setSymbolImageVersion] = useState<0 | 1>(0)
  const [symbolColors, setSymbolColors] = useState<Map<string, string>>(new Map())
  const [symbolsInView, setSymbolsInView] = useState<Set<string>>(new Set())
  const [pageNumber, setPageNumber] = useState(1)
  const [zoom, setZoom] = useState(DEFAULT_ZOOM)
  const [transferOpen, setTransferOpen] = useState(false)

  async function ingest(nextSource: Promise<PatternSource>, file?: File, savedProject?: SavedProject) {
    const ingestion = ++ingestionRef.current
    pendingSaveRef.current?.()
    setTransferOpen(false)
    setLoadState('loading')
    setError('')
    setProjectNotice('')
    let loaded: PatternSource | undefined
    try {
      loaded = await nextSource
      const extracted = await extractPattern(loaded.document)
      const fingerprint = loaded.document.fingerprints?.[0] ?? loaded.name
      const storageKey = `stitchtracker:progress:${fingerprint}`
      const bundled = loaded.bundled || storageKey === bundledProgressKeyRef.current
      if (loaded.bundled) bundledProgressKeyRef.current = storageKey
      const nextProjectId = bundled ? BUNDLED_PROJECT : storageKey
      const validIds = new Set(extracted.occurrences.map((item) => item.id))
      const validSymbolKeys = new Set(extracted.symbols.map((symbol) => symbol.key))
      await saveQueueRef.current
      const saved = await loadProgress(storageKey)
      if (ingestion !== ingestionRef.current) return
      let name = bundled ? 'Birds on a branch' : savedProject?.name ?? loaded.name
      if (!bundled && file && extracted.tiled) {
        const metadata = await loaded.document.getMetadata().catch(() => null)
        const title = (metadata?.info as { Title?: unknown } | undefined)?.Title
        if (typeof title === 'string' && title.trim()) name = title.trim()
      }
      if (ingestion !== ingestionRef.current) return
      if (file && !bundled) {
        const project = { id: nextProjectId, name, file }
        let notice = ''
        try {
          await saveProject(project)
        } catch {
          notice = 'This browser could only keep this PDF until you close or refresh the page.'
        }
        setProjects((current) => new Map(current).set(project.id, project))
        if (ingestion !== ingestionRef.current) return
        setProjectNotice(notice)
      }
      const savedCells = restoreCompletedCells(saved?.completed ?? [], validIds, saved?.completedAt)
      const savedColors = new Map(
        Object.entries(saved?.symbolColors ?? {})
          .filter(([key, color]) => validSymbolKeys.has(key) && /^#[0-9a-f]{6}$/i.test(color)),
      )
      for (const symbol of extracted.symbols) {
        if (symbol.color) savedColors.set(symbol.key, symbol.color)
      }
      const savedImages = new Map(
        Object.entries(saved?.symbolImages ?? {})
          .filter(([key, image]) => (
            validSymbolKeys.has(key) && image.startsWith('data:image/png;base64,')
          )),
      )
      const previousDocument = sourceDocumentRef.current
      sourceDocumentRef.current = loaded.document
      setSource({ ...loaded, name, bundled })
      setProjectId(nextProjectId)
      if (previousDocument) void previousDocument.loadingTask.destroy().catch(() => {})
      setPattern(extracted)
      setVisibleSymbols(new Set())
      setActiveSymbolKey(null)
      setCompletedCells(savedCells)
      setProgressStorageKey(storageKey)
      setSaveState('saved')
      const savedImageVersion = saved?.symbolImageVersion === 1 ? 1 : 0
      symbolImagesBuiltRef.current = (
        savedImageVersion === 1 && savedImages.size === extracted.symbols.length
      )
      symbolColorsBuiltRef.current = savedColors.size === extracted.symbols.length
      setSymbolImages(savedImages)
      setSymbolImageVersion(savedImageVersion)
      setSymbolColors(savedColors)
      setSymbolsInView(new Set(extracted.symbols.map((symbol) => symbol.key)))
      setPageNumber(extracted.tiled ? WHOLE_CHART_PAGE : 1)
      setZoom(DEFAULT_ZOOM)
      setLoadState('ready')
    } catch (reason) {
      if (ingestion !== ingestionRef.current) return
      const message = reason instanceof Error ? reason.message : 'The pattern could not be opened.'
      setError(message)
      setLoadState('error')
    } finally {
      if (loaded && loaded.document !== sourceDocumentRef.current) {
        void loaded.document.loadingTask.destroy().catch(() => {})
      }
    }
  }

  useEffect(() => {
    void ingest(loadBundledPattern())
    let active = true
    void loadProjects().then((saved) => {
      if (active) setProjects((current) => new Map([
        ...saved.map((project) => [project.id, project] as const),
        ...current,
      ]))
    }).catch(() => {})
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!progressStorageKey || loadState !== 'ready') return
    setSaveState('saving')
    let active = true
    const save = () => {
      pendingSaveRef.current = null
      saveQueueRef.current = saveQueueRef.current
        .then(() => saveProgress(progressStorageKey, {
          version: 1,
          ...serializeCompletedCells(completedCells),
          symbolColors: Object.fromEntries(symbolColors),
          symbolImages: Object.fromEntries(symbolImages),
          symbolImageVersion: symbolImageVersion || undefined,
          updatedAt: new Date().toISOString(),
        }))
        .then(() => { if (active) setSaveState('saved') })
        .catch(() => { if (active) setSaveState('error') })
    }
    pendingSaveRef.current = save
    const timer = window.setTimeout(save, 250)
    return () => {
      active = false
      window.clearTimeout(timer)
      if (pendingSaveRef.current === save) pendingSaveRef.current = null
    }
  }, [
    completedCells,
    loadState,
    progressStorageKey,
    symbolColors,
    symbolImages,
    symbolImageVersion,
  ])

  useEffect(() => {
    if (!source || !pattern.tiled || symbolImagesBuiltRef.current) return
    const { document } = source
    symbolImagesBuiltRef.current = true
    void buildHighResolutionGlyphs(document, pattern.symbols, pattern.tiled.legendPage)
      .then((images) => {
        if (sourceDocumentRef.current !== document) return
        setSymbolImages(images)
        setSymbolImageVersion(1)
      })
      .catch(() => {
        if (sourceDocumentRef.current === document) symbolImagesBuiltRef.current = false
      })
  }, [pattern, source])

  async function handleUpload(file: File | undefined) {
    if (!file) return
    await ingest(loadUploadedPattern(file), file)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function chooseProject(id: string) {
    if (id === projectId && loadState === 'ready') return
    if (id === BUNDLED_PROJECT) {
      void ingest(loadBundledPattern())
      return
    }
    const project = projects.get(id)
    if (project) void ingest(loadUploadedPattern(project.file), undefined, project)
  }

  function toggleSymbol(key: string) {
    setVisibleSymbols((current) => {
      const next = new Set(current)
      if (!next.has(key)) {
        next.add(key)
        setActiveSymbolKey(key)
      } else if (activeSymbolKey === key) {
        next.delete(key)
        setActiveSymbolKey(null)
      } else {
        setActiveSymbolKey(key)
      }
      return next
    })
  }

  const completedBySymbol = useMemo(() => {
    const counts = new Map<string, number>()
    for (const occurrence of pattern.occurrences) {
      if (completedCells.has(occurrence.id)) {
        counts.set(occurrence.key, (counts.get(occurrence.key) ?? 0) + 1)
      }
    }
    return counts
  }, [completedCells, pattern.occurrences])

  const activeSymbol = pattern.symbols.find((symbol) => symbol.key === activeSymbolKey)
  const wholeChart = pageNumber === WHOLE_CHART_PAGE ? pattern.tiled?.whole : undefined
  const pageOccurrences = wholeChart ? pattern.occurrences : pattern.tiled?.tiles.get(pageNumber) ?? (
    !pattern.tiled && pageNumber === 1 ? pattern.occurrences : undefined
  )
  const paletteSymbols = pageOccurrences
    ? pattern.symbols.filter((symbol) => symbolsInView.has(symbol.key))
    : pattern.symbols
  const selectedStitchCount = pattern.symbols
    .filter((symbol) => visibleSymbols.has(symbol.key))
    .reduce((total, symbol) => total + symbol.count, 0)
  const totalProgress = pattern.occurrences.length
    ? Math.round((completedCells.size / pattern.occurrences.length) * 100)
    : 0

  function paintCell(id: string, completed: boolean) {
    const timestamp = completed ? new Date().toISOString() : null
    setCompletedCells((current) => {
      if (current.has(id) === completed) return current
      const next = new Map(current)
      if (completed) next.set(id, timestamp)
      else next.delete(id)
      return next
    })
  }

  function clearSelection() {
    setVisibleSymbols(new Set())
    setActiveSymbolKey(null)
  }

  function selectTilePage(nextPage: number) {
    const stitches = nextPage === WHOLE_CHART_PAGE
      ? pattern.occurrences
      : pattern.tiled?.tiles.get(nextPage) ?? NO_STITCHES
    setSymbolsInView(new Set(stitches.map(({ key }) => key)))
    viewerFrameRef.current?.scrollTo(0, 0)
    if (wholeChart) setZoom(DEFAULT_ZOOM)
    setPageNumber(nextPage)
  }

  const fitChart = useCallback(() => {
    const frame = viewerFrameRef.current
    if (!frame || !wholeChart) return
    const { paddingLeft, paddingRight, paddingTop, paddingBottom } = getComputedStyle(frame)
    const width = frame.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
    const height = frame.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom)
    const scale = Math.min(width / wholeChart.width, height / wholeChart.height, DEFAULT_ZOOM)
    setZoom(Math.max(MIN_WHOLE_ZOOM, scale))
  }, [wholeChart])

  useLayoutEffect(fitChart, [fitChart])

  const updateSymbolsInView = useCallback((next: Set<string>) => {
    setSymbolsInView((current) => {
      if (current.size === next.size && Array.from(next).every((key) => current.has(key))) {
        return current
      }
      return next
    })
  }, [])

  const handlePageRendered = useCallback((
    renderedPageNumber: number,
    canvas: HTMLCanvasElement,
    viewport: PageViewport,
  ) => {
    if (pattern.tiled) return
    if (renderedPageNumber === 1 && !symbolImagesBuiltRef.current) {
      symbolImagesBuiltRef.current = true
      const fallbackImages = extractFallbackGlyphs(canvas, viewport, pattern.symbols)
      const sourceDocument = source?.document
      setSymbolImages(fallbackImages)
      if (sourceDocument) {
        window.setTimeout(() => {
          void buildHighResolutionGlyphs(sourceDocument, pattern.symbols)
            .then((highResolutionImages) => {
              if (sourceDocumentRef.current !== sourceDocument) return
              setSymbolImages(new Map([
                ...fallbackImages,
                ...highResolutionImages,
              ]))
              setSymbolImageVersion(1)
            }).catch(() => {})
        }, 0)
      }
    }

    const isColorSource = renderedPageNumber === 2 || source?.document.numPages === 1
    if (isColorSource && !symbolColorsBuiltRef.current) {
      symbolColorsBuiltRef.current = true
      setSymbolColors(extractSymbolColors(canvas, viewport, pattern))
    }
  }, [pattern, source])

  return (
    <div className="app-shell">
      <header className="app-header">
        <a className="brand" href="./" aria-label="StitchTracker home">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
          </span>
          <span>
            <strong>StitchTracker</strong>
            <small>Pattern companion</small>
          </span>
        </a>

        <div className="header-actions">
          <span className="privacy-note">
            <span className="privacy-dot" /> Stays on this device
          </span>
          <select
            className="secondary-button project-picker"
            aria-label="Project"
            value={loadState === 'error' ? '' : projectId}
            disabled={loadState === 'loading'}
            onChange={(event) => chooseProject(event.target.value)}
          >
            {loadState === 'error' && <option value="" disabled>Choose a project</option>}
            <option value={BUNDLED_PROJECT}>Birds on a branch</option>
            {[...projects.values()].map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            onChange={(event) => void handleUpload(event.target.files?.[0])}
          />
          <button
            className="secondary-button transfer-button"
            type="button"
            onClick={() => setTransferOpen(true)}
            disabled={loadState !== 'ready'}
          >
            Transfer progress
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={loadState === 'loading'}
          >
            Add PDF
          </button>
        </div>
      </header>

      {loadState === 'loading' && <LoadingScreen />}

      {loadState === 'error' && (
        <main className="message-screen">
          <div className="message-card error-card">
            <span className="message-icon">!</span>
            <p className="eyebrow">Ingestion stopped</p>
            <h1>We couldn’t read this pattern</h1>
            <p>{error}</p>
            <button
              type="button"
              className="primary-button"
              onClick={() => void ingest(loadBundledPattern())}
            >
              Return to bundled pattern
            </button>
          </div>
        </main>
      )}

      {loadState === 'ready' && source && (
        <main className="workspace">
          <SymbolPanel
            symbols={paletteSymbols}
            totalSymbolCount={pattern.symbols.length}
            visibleSymbols={visibleSymbols}
            symbolImages={symbolImages}
            symbolColors={symbolColors}
            activeSymbolKey={activeSymbolKey}
            completedBySymbol={completedBySymbol}
            totalCompleted={completedCells.size}
            totalStitches={pattern.occurrences.length}
            selectedSymbolCount={visibleSymbols.size}
            selectedStitchCount={selectedStitchCount}
            onToggle={toggleSymbol}
            onClear={clearSelection}
          />

          <section className="viewer-column">
            <div className="pattern-toolbar">
              <div className="pattern-title">
                <p className="eyebrow">Current pattern</p>
                <h1>{source.name}</h1>
                <span>
                  {pattern.occurrences.length.toLocaleString()} stitches ·{' '}
                  {pattern.symbols.length} colors
                </span>
                {projectNotice && <p role="status" className="project-notice">{projectNotice}</p>}
              </div>

              <div className="toolbar-controls">
                <div className="segmented-control" aria-label="Interaction mode">
                  <button
                    type="button"
                    className={paintEnabled ? 'active' : ''}
                    onClick={() => setPaintEnabled(true)}
                  >
                    Paint
                  </button>
                  <button
                    type="button"
                    className={!paintEnabled ? 'active' : ''}
                    onClick={() => setPaintEnabled(false)}
                  >
                    Navigate
                  </button>
                </div>

                <button
                  type="button"
                  className={`completed-toggle${showCompleted ? ' active' : ''}`}
                  aria-pressed={showCompleted}
                  onClick={() => setShowCompleted((value) => !value)}
                >
                  Completed
                </button>

                <button
                  type="button"
                  className={`completed-toggle${lowPerformance ? ' active' : ''}`}
                  aria-pressed={lowPerformance}
                  onClick={() => setLowPerformance((value) => !value)}
                  title="Render only the visible portion of the pattern"
                >
                  Low performance
                </button>

                {pattern.tiled ? (
                  <select
                    className="tile-picker"
                    aria-label="Chart tile"
                    value={pageNumber}
                    onChange={(event) => selectTilePage(Number(event.target.value))}
                  >
                    <option value={WHOLE_CHART_PAGE}>Whole chart</option>
                    <optgroup label="Chart tiles">
                      {[...pattern.tiled.tiles.keys()].map((page, index) => (
                        <option key={page} value={page}>Tile {index + 1} of {pattern.tiled?.tiles.size}</option>
                      ))}
                    </optgroup>
                    <optgroup label="Reference pages">
                      {pattern.tiled.referencePages.map(({ page, label }) => (
                        <option key={page} value={page}>{label}</option>
                      ))}
                    </optgroup>
                  </select>
                ) : (
                  <div className="segmented-control" aria-label="Pattern view">
                    <button
                      type="button"
                      className={pageNumber === 1 ? 'active' : ''}
                      onClick={() => setPageNumber(1)}
                    >
                      Pattern
                    </button>
                    <button
                      type="button"
                      className={pageNumber === 2 ? 'active' : ''}
                      onClick={() => setPageNumber(2)}
                      disabled={source.document.numPages < 2}
                    >
                      Color chart
                    </button>
                  </div>
                )}

                <div className="zoom-control" aria-label="Zoom controls">
                  <button
                    type="button"
                    aria-label="Zoom out"
                    onClick={() => setZoom((value) => wholeChart
                      ? Math.max(MIN_WHOLE_ZOOM, value * 0.8)
                      : Math.max(0.75, value - 0.25))}
                  >
                    −
                  </button>
                  <span>{Math.round(zoom * 100)}%</span>
                  <button
                    type="button"
                    aria-label="Zoom in"
                    onClick={() => setZoom((value) => Math.min(5, wholeChart ? value * 1.25 : value + 0.25))}
                  >
                    +
                  </button>
                </div>
                {wholeChart && (
                  <button className="fit-chart" type="button" onClick={fitChart}>Fit chart</button>
                )}
              </div>
            </div>

            <div className="viewer-frame" ref={viewerFrameRef}>
              <PatternViewer
                key={pattern.tiled ? pageNumber : undefined}
                document={source.document}
                pageNumber={pageNumber}
                wholeChart={wholeChart}
                chartPage={Boolean(pageOccurrences)}
                occurrences={pageOccurrences ?? NO_STITCHES}
                visibleSymbols={visibleSymbols}
                symbolColors={symbolColors}
                completedCells={completedCells}
                activeSymbolKey={activeSymbolKey}
                showCompleted={showCompleted}
                paintEnabled={paintEnabled}
                lowPerformance={lowPerformance}
                zoom={zoom}
                onPaintCell={paintCell}
                onZoomChange={setZoom}
                onVisibleSymbolsChange={updateSymbolsInView}
                onPageRendered={handlePageRendered}
              />
            </div>

            <footer className="viewer-footer">
              <span>
                {activeSymbol ? (
                  <>
                    <kbd>Paint</kbd> {activeSymbol.label}:{' '}
                    {(completedBySymbol.get(activeSymbol.key) ?? 0).toLocaleString()} of{' '}
                    {activeSymbol.count.toLocaleString()} complete
                  </>
                ) : (
                  <>Choose a color on the left, then paint completed stitches</>
                )}
              </span>
              <span>
                {completedCells.size.toLocaleString()} of {pattern.occurrences.length.toLocaleString()}{' '}
                complete · {totalProgress}% ·{' '}
                {saveState === 'saving'
                  ? 'Saving…'
                  : saveState === 'error'
                    ? 'Could not save'
                    : 'Saved locally'}
              </span>
            </footer>
          </section>
        </main>
      )}

      {transferOpen && loadState === 'ready' && source && (
        <TransferDialog
          patternName={source.name}
          patternKey={progressStorageKey}
          completedCells={completedCells}
          symbolColors={symbolColors}
          symbolImages={symbolImages}
          symbolImageVersion={symbolImageVersion}
          validCellIds={new Set(pattern.occurrences.map((occurrence) => occurrence.id))}
          validSymbolKeys={new Set(pattern.symbols.map((symbol) => symbol.key))}
          totalStitches={pattern.occurrences.length}
          onImport={(importedCells, importedColors, importedImages, importedImageVersion) => {
            setCompletedCells(importedCells)
            if (importedColors.size) {
              setSymbolColors(importedColors)
              symbolColorsBuiltRef.current = importedColors.size === pattern.symbols.length
            }
            if (importedImages.size) {
              setSymbolImages(importedImages)
              setSymbolImageVersion(importedImageVersion)
              symbolImagesBuiltRef.current = (
                importedImageVersion === 1 && importedImages.size === pattern.symbols.length
              )
            }
          }}
          onClose={() => setTransferOpen(false)}
        />
      )}
    </div>
  )
}

function LoadingScreen() {
  return (
    <main className="message-screen">
      <div className="message-card">
        <span className="loading-glyph" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        <p className="eyebrow">Preparing your chart</p>
        <h1>Reading stitch colors…</h1>
        <p>The PDF stays in your browser while we map each color to its chart positions.</p>
      </div>
    </main>
  )
}
