import { useCallback, useEffect, useRef, useState } from 'react'
import 'pdfjs-dist/web/pdf_viewer.css'

const RANGE_SIZE = 256 * 1024
let pdfjsLib
let TextLayer
let pdfjsPromise

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]).then(([library, worker]) => {
      pdfjsLib = library
      TextLayer = library.TextLayer
      library.GlobalWorkerOptions.workerSrc = worker.default
      return library
    })
  }
  return pdfjsPromise
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getStoredProgress(name) {
  try { return Number(localStorage.getItem(`bookreader-page:${name}`)) || 1 } catch { return 1 }
}

export default function App() {
  const [books, setBooks] = useState([])
  const [activeName, setActiveName] = useState('')
  const [document, setDocument] = useState(null)
  const [pageNumber, setPageNumber] = useState(1)
  const [pageCount, setPageCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [speechMode, setSpeechMode] = useState('browser')
  const [playing, setPlaying] = useState(false)
  const [speechStatus, setSpeechStatus] = useState('')
  const [speechReady, setSpeechReady] = useState(false)
  const [scale, setScale] = useState(1)
  const [fullscreen, setFullscreen] = useState(false)
  const canvasRef = useRef(null)
  const textLayerRef = useRef(null)
  const viewerRef = useRef(null)
  const stageRef = useRef(null)
  const renderTaskRef = useRef(null)
  const loadingTaskRef = useRef(null)
  const speechRequestRef = useRef(null)
  const documentRef = useRef(null)
  const utteranceRef = useRef(null)
  const audioRef = useRef(null)
  const pageTextRef = useRef('')
  const loadTokenRef = useRef(0)

  const refreshBooks = useCallback(async () => {
    try {
      const response = await fetch('/api/books')
      if (!response.ok) throw new Error('Could not list books.')
      setBooks(await response.json())
    } catch { setBooks([]) }
  }, [])

  useEffect(() => { refreshBooks() }, [refreshBooks])

  useEffect(() => {
    const updateFullscreen = () => setFullscreen(Boolean(window.document.fullscreenElement))
    window.document.addEventListener('fullscreenchange', updateFullscreen)
    return () => window.document.removeEventListener('fullscreenchange', updateFullscreen)
  }, [])

  const stopSpeech = useCallback(() => {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel()
    speechRequestRef.current?.abort()
    speechRequestRef.current = null
    utteranceRef.current = null
    if (audioRef.current) {
      const audioUrl = audioRef.current.src
      audioRef.current.pause()
      audioRef.current.src = ''
      if (audioUrl.startsWith('blob:')) URL.revokeObjectURL(audioUrl)
      audioRef.current = null
    }
    setPlaying(false)
    setSpeechStatus('')
    textLayerRef.current?.querySelectorAll('.speaking').forEach((element) => element.classList.remove('speaking'))
    if (window.CSS?.highlights) window.CSS.highlights.delete('bookreader-current-word')
  }, [])

  const closeDocument = useCallback(() => {
    loadTokenRef.current += 1
    stopSpeech()
    loadingTaskRef.current?.destroy().catch(() => {})
    loadingTaskRef.current = null
    renderTaskRef.current?.cancel()
    documentRef.current?.destroy().catch(() => {})
    documentRef.current = null
    setDocument(null)
    setPageCount(0)
    setActiveName('')
    setPageNumber(1)
    setError('')
  }, [stopSpeech])

  useEffect(() => () => {
    stopSpeech()
    loadingTaskRef.current?.destroy().catch(() => {})
    renderTaskRef.current?.cancel()
    documentRef.current?.destroy().catch(() => {})
  }, [stopSpeech])

  const openBook = useCallback(async (name) => {
    closeDocument()
    const token = ++loadTokenRef.current
    setBusy(true)
    setError('')
    setActiveName(name)
    let loadingTask
    try {
      const library = await loadPdfJs()
      if (token !== loadTokenRef.current) return
      loadingTask = library.getDocument({
        url: `/books/${encodeURIComponent(name)}`,
        rangeChunkSize: RANGE_SIZE,
        disableStream: true,
        disableAutoFetch: true,
        isEvalSupported: false,
      })
      loadingTaskRef.current = loadingTask
      const pdf = await loadingTask.promise
      if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null
      if (token !== loadTokenRef.current) { await pdf.destroy(); return }
      documentRef.current = pdf
      setDocument(pdf)
      setPageCount(pdf.numPages)
      setPageNumber(Math.min(getStoredProgress(name), pdf.numPages))
    } catch (err) {
      if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null
      if (token === loadTokenRef.current) {
        setActiveName('')
        setError(err?.message || 'This PDF could not be opened.')
      }
    } finally {
      if (token === loadTokenRef.current) setBusy(false)
    }
  }, [closeDocument])

  useEffect(() => {
    if (!document || !canvasRef.current || !textLayerRef.current) return
    let cancelled = false
    const canvas = canvasRef.current
    const context = canvas.getContext('2d', { alpha: false })
    const layer = textLayerRef.current
    layer.replaceChildren()
    pageTextRef.current = ''
    setSpeechReady(false)
    const renderPage = async () => {
      try {
        const page = await document.getPage(pageNumber)
        if (cancelled) return
        const baseViewport = page.getViewport({ scale: 1 })
        const availableWidth = Math.max(180, (stageRef.current?.clientWidth || 860) - 48)
        const fit = Math.min(1.5, availableWidth / baseViewport.width)
        const viewport = page.getViewport({ scale: fit * scale })
        const outputScale = Math.min(window.devicePixelRatio || 1, 1.5)
        canvas.width = Math.floor(viewport.width * outputScale)
        canvas.height = Math.floor(viewport.height * outputScale)
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`
        layer.style.width = `${Math.floor(viewport.width)}px`
        layer.style.height = `${Math.floor(viewport.height)}px`
        const renderTask = page.render({ canvasContext: context, viewport, transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null })
        renderTaskRef.current = renderTask
        await renderTask.promise
        if (cancelled) return
        const text = await page.getTextContent()
        if (cancelled) return
        pageTextRef.current = text.items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('').trim()
        setSpeechReady(Boolean(pageTextRef.current))
        const textLayer = new TextLayer({ textContentSource: text, container: layer, viewport })
        await textLayer.render()
      } catch (err) {
        if (!cancelled && err?.name !== 'RenderingCancelledException') setError(`Could not render page ${pageNumber}: ${err.message}`)
      }
    }
    renderPage()
    return () => {
      cancelled = true
      renderTaskRef.current?.cancel()
    }
  }, [document, pageNumber, scale])

  useEffect(() => {
    if (!activeName || !pageCount) return
    try { localStorage.setItem(`bookreader-page:${activeName}`, String(pageNumber)) } catch { /* storage is optional */ }
  }, [activeName, pageNumber, pageCount])

  const upload = async (file) => {
    if (!file) return
    setUploading(true)
    setError('')
    try {
      const form = new FormData()
      form.append('file', file)
      const response = await fetch('/api/books', { method: 'POST', body: form })
      const result = await response.json()
      if (!response.ok) throw new Error(result.detail || 'Upload failed.')
      await refreshBooks()
      openBook(result.name)
    } catch (err) { setError(err.message || 'Upload failed.') }
    finally { setUploading(false) }
  }

  const readPage = async () => {
    if (playing) { stopSpeech(); return }
    const text = pageTextRef.current
    if (!text) { setSpeechStatus('This page has no selectable text to read.'); return }
    setError('')
    setSpeechStatus(speechMode === 'browser' ? 'Reading this page…' : 'Preparing page audio…')
    setPlaying(true)
    if (speechMode === 'browser') {
      if (!('speechSynthesis' in window)) {
        setPlaying(false)
        setSpeechStatus('Browser speech is not available here. Try Kokoro if models are installed.')
        return
      }
      const words = text.match(/\S+/g) || []
      const utterance = new SpeechSynthesisUtterance(text)
      utterance.lang = 'en-US'
      utterance.rate = 1
      utteranceRef.current = utterance
      utterance.onboundary = (event) => {
        if (utteranceRef.current !== utterance || event.name !== 'word') return
        const before = text.slice(0, event.charIndex).match(/\S+/g)?.length || 0
        const word = words[before]
        if (!word) return
        const walker = window.document.createTreeWalker(textLayerRef.current, NodeFilter.SHOW_TEXT)
        let node
        let remaining = before
        while ((node = walker.nextNode())) {
          const count = (node.textContent.match(/\S+/g) || []).length
          if (remaining < count) {
            const target = node.parentElement
            const matches = [...node.textContent.matchAll(/\S+/g)]
            const match = matches[remaining]
            if (match && window.CSS?.highlights && window.Highlight) {
              const range = window.document.createRange()
              range.setStart(node, match.index)
              range.setEnd(node, match.index + match[0].length)
              window.CSS.highlights.set('bookreader-current-word', new window.Highlight(range))
            } else {
              target?.classList.add('speaking')
            }
            target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
            break
          }
          remaining -= count
        }
      }
      utterance.onend = () => { utteranceRef.current = null; setPlaying(false); setSpeechStatus('Page finished.') }
      utterance.onerror = (event) => {
        utteranceRef.current = null
        setPlaying(false)
        setSpeechStatus(event.error === 'canceled' ? '' : 'Browser speech stopped.')
      }
      window.speechSynthesis.cancel()
      window.speechSynthesis.speak(utterance)
      return
    }
    try {
      const controller = new AbortController()
      speechRequestRef.current = controller
      const response = await fetch('/api/speech', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice: 'af_sarah', speed: 1 }),
        signal: controller.signal,
      })
      if (speechRequestRef.current !== controller) return
      if (!response.ok) {
        const result = await response.json().catch(() => ({}))
        throw new Error(result.detail || 'Speech generation failed.')
      }
      const url = URL.createObjectURL(await response.blob())
      if (speechRequestRef.current !== controller) { URL.revokeObjectURL(url); return }
      speechRequestRef.current = null
      const audio = new Audio(url)
      audioRef.current = audio
      audio.ontimeupdate = () => {
        if (!textLayerRef.current || !audio.duration) return
        const elements = textLayerRef.current.querySelectorAll('span')
        const index = Math.floor((audio.currentTime / audio.duration) * elements.length)
        elements.forEach((element, i) => element.classList.toggle('speaking', i === index))
        elements[index]?.scrollIntoView({ block: 'nearest' })
      }
      audio.onended = () => { URL.revokeObjectURL(url); audioRef.current = null; setPlaying(false); setSpeechStatus('Page finished.') }
      audio.onerror = () => { URL.revokeObjectURL(url); audioRef.current = null; setPlaying(false); setSpeechStatus('Audio playback failed.') }
      await audio.play()
      setSpeechStatus('Reading this page…')
    } catch (err) {
      if (err.name === 'AbortError') return
      speechRequestRef.current = null
      setPlaying(false)
      setSpeechStatus('')
      setError(err.message)
    }
  }

  const movePage = (step) => {
    stopSpeech()
    setPageNumber((current) => Math.max(1, Math.min(pageCount, current + step)))
  }

  const toggleFullscreen = async () => {
    if (!window.document.fullscreenElement) {
      await viewerRef.current?.requestFullscreen?.()
      setFullscreen(true)
    } else {
      await window.document.exitFullscreen?.()
      setFullscreen(false)
    }
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#home" onClick={(event) => { event.preventDefault(); closeDocument() }}>
          <span className="brand-mark">b.</span><span>bookroom<small>A quieter kind of reading</small></span>
        </a>
        <div className="library-heading"><span>YOUR LIBRARY</span><span className="book-count">{books.length}</span></div>
        <label className={`add-book ${uploading ? 'disabled' : ''}`}>
          <input type="file" accept="application/pdf,.pdf" disabled={uploading} onChange={(event) => { upload(event.target.files?.[0]); event.target.value = '' }} />
          <span className="add-icon">{uploading ? '…' : '+'}</span><span>{uploading ? 'Adding book…' : 'Add a book'}</span>
        </label>
        <div className="book-list">
          {books.map((book) => (
            <button key={book.name} className={`book-item ${activeName === book.name ? 'active' : ''}`} onClick={() => openBook(book.name)}>
              <span className="book-cover"><span>PDF</span></span>
              <span className="book-meta"><strong>{book.name.replace(/\.pdf$/i, '')}</strong><small>{formatSize(book.size)}</small></span>
            </button>
          ))}
          {!books.length && <p className="empty-library">Your next chapter starts here.<br />Add a PDF to begin.</p>}
        </div>
        <div className="sidebar-note"><span className="privacy-dot" />Your books stay on this device.</div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="breadcrumbs"><span>Library</span><span className="crumb-slash">/</span><strong>{activeName ? activeName.replace(/\.pdf$/i, '') : 'Reading room'}</strong></div>
          {document && <div className="top-actions"><button className="quiet-button" onClick={() => { setScale((s) => Math.max(.75, +(s - .1).toFixed(2))); stopSpeech() }} aria-label="Zoom out">−</button><span className="zoom-label">{Math.round(scale * 100)}%</span><button className="quiet-button" onClick={() => { setScale((s) => Math.min(1.5, +(s + .1).toFixed(2))); stopSpeech() }} aria-label="Zoom in">+</button><span className="action-divider" /><button className="quiet-button fullscreen-button" onClick={toggleFullscreen}>{fullscreen ? '↙' : '⛶'}<span>{fullscreen ? 'Exit focus' : 'Focus mode'}</span></button></div>}
        </header>

        {error && <div className="error-banner" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}

        {document ? (
          <div className="reader-view" ref={viewerRef}>
            <div className="reader-heading"><div><span className="eyebrow">NOW READING</span><h1>{activeName.replace(/\.pdf$/i, '')}</h1><p>{pageCount.toLocaleString()} pages <span>·</span> Pick up where you left off</p></div><div className="read-controls"><select value={speechMode} onChange={(event) => { stopSpeech(); setSpeechMode(event.target.value) }} aria-label="Speech engine"><option value="browser">Browser voice</option><option value="kokoro">Kokoro voice</option></select><button className={`listen-button ${playing ? 'is-playing' : ''}`} onClick={readPage} disabled={busy || (!speechReady && !playing)}>{playing ? <><span className="pause-icon">Ⅱ</span> Stop reading</> : <><span>▶</span> Read this page</>}</button></div></div>
            {speechStatus && <div className="speech-status" aria-live="polite"><span className={playing ? 'status-wave' : ''}>{playing ? '♫' : '✓'}</span>{speechStatus}</div>}
          <div className="page-stage" ref={stageRef}>
              {busy && <div className="loading-state"><span className="spinner" />Opening your book…</div>}
              <div className="page-wrap" style={{ display: busy ? 'none' : 'block' }}><canvas ref={canvasRef} /><div ref={textLayerRef} className="textLayer" /></div>
            </div>
            <footer className="page-navigation"><button onClick={() => movePage(-1)} disabled={pageNumber <= 1}>← <span>Previous</span></button><div className="page-counter"><span>PAGE</span><input aria-label="Page number" type="number" min="1" max={pageCount} value={pageNumber} onChange={(event) => { const page = Number(event.target.value); if (page >= 1 && page <= pageCount) { stopSpeech(); setPageNumber(page) } }} /><span>of {pageCount}</span></div><button onClick={() => movePage(1)} disabled={pageNumber >= pageCount}><span>Next</span> →</button></footer>
          </div>
        ) : (
          <div className="welcome-view">
            <div className="welcome-copy"><span className="eyebrow">A LITTLE SPACE TO THINK</span><h1>Settle in.<br /><em>Your book is waiting.</em></h1><p>A calm place for your books. Open a PDF, find your page, and let the words take their time.</p><label className="primary-button"><input type="file" accept="application/pdf,.pdf" disabled={uploading} onChange={(event) => { upload(event.target.files?.[0]); event.target.value = '' }} />{uploading ? 'Adding your book…' : '＋  Choose a PDF'}<span>PDF files · private & local</span></label></div>
            <div className="welcome-art" aria-hidden="true"><div className="sun-disc" /><div className="book-art"><div className="book-page page-back" /><div className="book-page page-front"><div className="book-rule" /><div className="book-rule short" /><div className="book-flower">✳</div><div className="book-rule" /><div className="book-rule medium" /><div className="book-rule" /><div className="book-rule short" /></div><div className="book-spine" /></div><span className="art-caption">a moment for yourself</span></div>
          </div>
        )}
        <div className="bottom-note"><span>MADE FOR SLOWER DAYS</span><span>Books stay on your device <i>·</i> No accounts, no clutter</span></div>
      </section>
    </main>
  )
}