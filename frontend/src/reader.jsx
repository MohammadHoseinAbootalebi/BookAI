import { useCallback, useEffect, useRef, useState } from 'react'
import 'pdfjs-dist/web/pdf_viewer.css'

const RANGE_SIZE = 256 * 1024
const MAX_ZOOM = 3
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

function getStoredAnnotations() {
  try { return JSON.parse(localStorage.getItem('bookreader-annotations') || '{}') } catch { return {} }
}

function getStoredTheme() {
  try { return localStorage.getItem('bookreader-theme') === 'dark' ? 'dark' : 'light' } catch { return 'light' }
}

function buildTextWordIndex(layer) {
  const words = []
  const nodes = new WeakMap()
  const walker = window.document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) {
    const matches = [...node.textContent.matchAll(/\S+/g)]
    nodes.set(node, { firstWord: words.length, matches })
    for (const match of matches) words.push({ node, start: match.index, length: match[0].length })
  }
  return { words, nodes }
}

function getWordIndexAtPoint(index, node, offset) {
  const entry = index?.nodes.get(node)
  if (!entry) return 0
  return entry.firstWord + entry.matches.filter((match) => match.index + match[0].length <= offset).length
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
  const [theme, setTheme] = useState(getStoredTheme)
  const [annotations, setAnnotations] = useState(getStoredAnnotations)
  const [hasSelection, setHasSelection] = useState(false)
  const [selectedText, setSelectedText] = useState('')
  const [selectedRects, setSelectedRects] = useState([])
  const [selectionAction, setSelectionAction] = useState(null)
  const [activeWordRect, setActiveWordRect] = useState(null)
  const [kokoroAvailable, setKokoroAvailable] = useState(null)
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
  const audioUrlsRef = useRef(new Set())
  const pageTextRef = useRef('')
  const textWordIndexRef = useRef(null)
  const loadTokenRef = useRef(0)
  const speechGenerationRef = useRef(0)
  const selectedWordIndexRef = useRef(0)
  const activeWordIndexRef = useRef(-1)

  const refreshBooks = useCallback(async () => {
    try {
      const response = await fetch('/api/books')
      if (!response.ok) throw new Error('Could not list books.')
      setBooks(await response.json())
    } catch { setBooks([]) }
  }, [])

  useEffect(() => { refreshBooks() }, [refreshBooks])

  useEffect(() => {
    fetch('/api/health').then((response) => response.ok ? response.json() : null)
      .then((health) => { if (health) setKokoroAvailable(Boolean(health.kokoro_available)) })
      .catch(() => setKokoroAvailable(false))
  }, [])

  useEffect(() => {
    window.document.documentElement.dataset.theme = theme
    try { localStorage.setItem('bookreader-theme', theme) } catch { /* storage is optional */ }
  }, [theme])

  useEffect(() => {
    try { localStorage.setItem('bookreader-annotations', JSON.stringify(annotations)) } catch { /* storage is optional */ }
  }, [annotations])

  useEffect(() => {
    const updateSelection = () => {
      const selection = window.getSelection()
      const text = selection?.toString().trim() || ''
      const page = documentRef.current && window.document.querySelector('.page-wrap')
      if (!text || !selection?.rangeCount || !page || !textLayerRef.current?.contains(selection.anchorNode)) {
        setHasSelection(false)
        setSelectedText('')
        setSelectedRects([])
        setSelectionAction(null)
        return
      }
      const range = selection.getRangeAt(0)
      const pageRect = page.getBoundingClientRect()
      const clientRects = [...range.getClientRects()]
      const rects = clientRects.map((rect) => ({
        x: (rect.left - pageRect.left) / pageRect.width,
        y: (rect.top - pageRect.top) / pageRect.height,
        width: rect.width / pageRect.width,
        height: rect.height / pageRect.height,
      })).filter((rect) => rect.width > 0 && rect.height > 0)
      setHasSelection(rects.length > 0)
      setSelectedText(text)
      setSelectedRects(rects)
      const startWordIndex = getWordIndexAtPoint(textWordIndexRef.current, range.startContainer, range.startOffset)
      selectedWordIndexRef.current = startWordIndex
      const firstRect = clientRects.find((rect) => rect.width > 0 && rect.height > 0)
      const action = firstRect ? (() => {
        const halfWidth = Math.max(0, Math.min(160, (pageRect.width - 16) / 2))
        const center = firstRect.left - pageRect.left + firstRect.width / 2
        const above = firstRect.top - pageRect.top >= 46
        return {
          left: Math.max(halfWidth + 8, Math.min(pageRect.width - halfWidth - 8, center)),
          top: above ? firstRect.top - pageRect.top - 8 : firstRect.bottom - pageRect.top + 8,
          below: !above,
        }
      })() : null
      setSelectionAction(action)
    }
    window.document.addEventListener('selectionchange', updateSelection)
    return () => window.document.removeEventListener('selectionchange', updateSelection)
  }, [])

  useEffect(() => {
    const updateFullscreen = () => setFullscreen(Boolean(window.document.fullscreenElement))
    window.document.addEventListener('fullscreenchange', updateFullscreen)
    return () => window.document.removeEventListener('fullscreenchange', updateFullscreen)
  }, [])

  const stopSpeech = useCallback(() => {
    speechGenerationRef.current += 1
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
    audioUrlsRef.current.forEach(URL.revokeObjectURL)
    audioUrlsRef.current.clear()
    setPlaying(false)
    setSpeechStatus('')
    textLayerRef.current?.querySelectorAll('.speaking').forEach((element) => element.classList.remove('speaking'))
    if (window.CSS?.highlights) window.CSS.highlights.delete('bookreader-current-word')
    activeWordIndexRef.current = -1
    setActiveWordRect(null)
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
    textWordIndexRef.current = null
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
        if (!cancelled) textWordIndexRef.current = buildTextWordIndex(layer)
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

  const addAnnotation = (type) => {
    if (!activeName || !selectedText || !selectedRects.length) return
    const note = type === 'note' ? window.prompt('Add a note for this passage:')?.trim() : ''
    if (type === 'note' && !note) return
    const key = activeName
    const annotation = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      page: pageNumber,
      type,
      text: selectedText,
      note,
      rects: selectedRects,
      color: type === 'highlight' ? 'gold' : 'sage',
    }
    setAnnotations((current) => ({ ...current, [key]: [...(current[key] || []), annotation] }))
    window.getSelection()?.removeAllRanges()
    setHasSelection(false)
    setSelectedText('')
    setSelectedRects([])
    setSelectionAction(null)
  }

  const removeAnnotation = (id) => {
    setAnnotations((current) => ({ ...current, [activeName]: (current[activeName] || []).filter((annotation) => annotation.id !== id) }))
  }

  const pageAnnotations = annotations[activeName]?.filter((annotation) => annotation.page === pageNumber) || []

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

  const deleteBook = async (name) => {
    if (!window.confirm(`Remove “${name}” and its saved speech audio?`)) return
    try {
      const response = await fetch(`/api/books/${encodeURIComponent(name)}`, { method: 'DELETE' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.detail || 'Could not remove this book.')
      if (activeName === name) closeDocument()
      await refreshBooks()
    } catch (err) { setError(err.message || 'Could not remove this book.') }
  }

  const showActiveWord = (wordIndex) => {
    if (activeWordIndexRef.current === wordIndex) return
    const range = window.document.createRange()
    const word = textWordIndexRef.current?.words[wordIndex]
    if (!word) return
    range.setStart(word.node, word.start)
    range.setEnd(word.node, word.start + word.length)
    const rect = range.getBoundingClientRect()
    const pageRect = textLayerRef.current?.parentElement?.getBoundingClientRect()
    if (!pageRect || !rect.width || !rect.height) return
    activeWordIndexRef.current = wordIndex
    setActiveWordRect({
      left: rect.left - pageRect.left,
      top: rect.top - pageRect.top,
      width: rect.width,
      height: rect.height,
    })
    word.node.parentElement?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  const readPage = async (startWordIndex = 0, fromSelection = false) => {
    if (playing && !fromSelection) { stopSpeech(); return }
    if (fromSelection) stopSpeech()
    const fullText = pageTextRef.current
    if (!fullText) { setSpeechStatus('This page has no selectable text to read.'); return }
    const pageWordOffsets = [...fullText.matchAll(/\S+/g)].map((match) => match.index)
    const startIndex = Math.max(0, Math.min(pageWordOffsets.length - 1, startWordIndex))
    const startChar = pageWordOffsets[startIndex] || 0
    const text = fullText.slice(startChar)
    setError('')
    setSpeechStatus(speechMode === 'browser' ? 'Reading this page…' : 'Preparing page audio…')
    activeWordIndexRef.current = -1
    setActiveWordRect(null)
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
        showActiveWord(startIndex + before)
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
      const generation = ++speechGenerationRef.current
      speechRequestRef.current = controller
      // Smaller sentence groups make the first sound arrive earlier; the next
      // group is fetched while the current one plays to retain page order.
      const sentences = text.match(/[^.!?]+[.!?]+["'”’)]*|[^.!?]+$/g)?.map((part) => part.trim()).filter(Boolean) || [text]
      const chunks = sentences.flatMap((sentence) => {
        if (sentence.length <= 420) return [sentence]
        const parts = []
        let part = ''
        for (const word of sentence.split(/\s+/)) {
          if (part && part.length + word.length + 1 > 420) {
            parts.push(part)
            part = ''
          }
          part = part ? `${part} ${word}` : word
        }
        if (part) parts.push(part)
        return parts
      })
      const grouped = []
      let group = ''
      for (const sentence of chunks) {
        if (group && group.length + sentence.length + 1 > 420) {
          grouped.push(group)
          group = ''
        }
        group = group ? `${group} ${sentence}` : sentence
      }
      if (group) grouped.push(group)
      const audioUrls = new Set()
      audioUrlsRef.current = audioUrls
      const fetchAudio = async (index) => {
        const response = await fetch('/api/speech', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: grouped[index], voice: 'af_sarah', speed: 1, book: activeName, page: pageNumber, chunk: index }),
          signal: controller.signal,
        })
        if (!response.ok) {
          const result = await response.json().catch(() => ({}))
          throw new Error(result.detail || 'Speech generation failed.')
        }
        const url = URL.createObjectURL(await response.blob())
        audioUrls.add(url)
        let timings = []
        const timingResponse = await fetch('/api/speech/timings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: grouped[index], voice: 'af_sarah', speed: 1, book: activeName, page: pageNumber, chunk: index }),
          signal: controller.signal,
        })
        if (timingResponse.ok) timings = await timingResponse.json().catch(() => [])
        return { url, timings }
      }
      const findWord = (wordIndex) => {
        showActiveWord(startIndex + wordIndex)
      }
      const pageWords = text.match(/\S+/g) || []
      const chunkWordOffsets = grouped.map((_, index) => grouped.slice(0, index).join(' ').match(/\S+/g)?.length || 0)
      const playChunk = async (index, chunk) => {
        const { url, timings } = chunk
        if (generation !== speechGenerationRef.current || controller.signal.aborted) { URL.revokeObjectURL(url); return }
        const audio = new Audio(url)
        audioRef.current = audio
        const chunkWords = grouped[index].match(/\S+/g) || []
        let nextAudio = index + 1 < grouped.length
          ? fetchAudio(index + 1).then((value) => ({ value }), (error) => ({ error }))
          : null
        let wordBoundaries = timings.length === chunkWords.length ? timings : null
        const estimateWordBoundaries = () => {
          if (wordBoundaries || !Number.isFinite(audio.duration) || audio.duration <= 0) return
          const weights = chunkWords.map((word) => Math.max(1, [...word].filter((character) => /[\p{L}\p{N}]/u.test(character)).length) + (/[,;:]$/.test(word) ? 2 : /[.!?]$/.test(word) ? 4 : 0))
          const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
          let elapsed = 0
          wordBoundaries = weights.map((weight) => {
            const start = elapsed
            elapsed += audio.duration * weight / totalWeight
            return { start, end: elapsed }
          })
        }
        audio.onloadedmetadata = estimateWordBoundaries
        let lastWord = -1
        let frameId = 0
        const syncHighlight = () => {
          if (generation !== speechGenerationRef.current || audio.paused || audio.ended) return
          estimateWordBoundaries()
          if (!wordBoundaries?.length) { frameId = requestAnimationFrame(syncHighlight); return }
          const currentTime = audio.currentTime
          let low = 0
          let high = wordBoundaries.length
          while (low < high) {
            const middle = (low + high) >> 1
            if (wordBoundaries[middle].end <= currentTime) low = middle + 1
            else high = middle
          }
          const word = Math.max(0, Math.min(chunkWords.length - 1, low))
          if (word !== lastWord) {
            lastWord = word
            findWord(Math.min(pageWords.length - 1, chunkWordOffsets[index] + word))
          }
          frameId = requestAnimationFrame(syncHighlight)
        }
        audio.onplay = () => { cancelAnimationFrame(frameId); frameId = requestAnimationFrame(syncHighlight) }
        audio.onpause = () => cancelAnimationFrame(frameId)
        audio.onended = async () => {
          cancelAnimationFrame(frameId)
          URL.revokeObjectURL(url)
          audioUrls.delete(url)
          if (generation !== speechGenerationRef.current || controller.signal.aborted) return
          if (nextAudio) {
            const result = await nextAudio
            if (result.error) {
              if (result.error.name !== 'AbortError') { speechRequestRef.current = null; setPlaying(false); setError(result.error.message) }
            } else await playChunk(index + 1, result.value)
          } else {
            audioRef.current = null
            speechRequestRef.current = null
            audioUrls.forEach(URL.revokeObjectURL)
            setPlaying(false)
            setSpeechStatus('Page finished.')
          }
        }
        audio.onerror = () => {
          cancelAnimationFrame(frameId)
          URL.revokeObjectURL(url)
          audioUrls.delete(url)
          if (generation !== speechGenerationRef.current) return
          controller.abort()
          speechRequestRef.current = null
          audioRef.current = null
          setPlaying(false)
          setSpeechStatus('Audio playback failed.')
        }
        await audio.play()
        setSpeechStatus('Reading this page…')
      }
      const firstChunk = await fetchAudio(0)
      if (generation !== speechGenerationRef.current) { URL.revokeObjectURL(firstChunk.url); return }
      await playChunk(0, firstChunk)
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
            <div key={book.name} className={`book-row ${activeName === book.name ? 'active' : ''}`}>
              <button className="book-item" onClick={() => openBook(book.name)}>
                <span className="book-cover"><span>PDF</span></span>
                <span className="book-meta"><strong>{book.name.replace(/\.pdf$/i, '')}</strong><small>{formatSize(book.size)}</small></span>
              </button>
              <button className="book-remove" onClick={() => deleteBook(book.name)} aria-label={`Remove ${book.name}`} title="Remove book">×</button>
            </div>
          ))}
          {!books.length && <p className="empty-library">Your next chapter starts here.<br />Add a PDF to begin.</p>}
        </div>
        <div className="sidebar-note"><span className="privacy-dot" />Your books stay on this device.</div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="breadcrumbs"><span>Library</span><span className="crumb-slash">/</span><strong>{activeName ? activeName.replace(/\.pdf$/i, '') : 'Reading room'}</strong></div>
          {document && <div className="top-actions"><button className="quiet-button" onClick={() => { setScale((s) => Math.max(.75, +(s - .1).toFixed(2))); stopSpeech() }} aria-label="Zoom out">−</button><span className="zoom-label">{Math.round(scale * 100)}%</span><button className="quiet-button" onClick={() => { setScale((s) => Math.min(MAX_ZOOM, +(s + .1).toFixed(2))); stopSpeech() }} aria-label="Zoom in" title={`Zoom in (maximum ${MAX_ZOOM * 100}%)`}>+</button><span className="action-divider" /><button className="quiet-button fullscreen-button" onClick={toggleFullscreen}>{fullscreen ? '↙' : '⛶'}<span>{fullscreen ? 'Exit focus' : 'Focus mode'}</span></button></div>}
          <button className="theme-toggle" onClick={() => setTheme((current) => current === 'light' ? 'dark' : 'light')} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}><span aria-hidden="true">{theme === 'light' ? '☾' : '☀'}</span><span className="theme-label">{theme === 'light' ? 'Dark' : 'Light'}</span></button>
        </header>

        {error && <div className="error-banner" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}

        {document ? (
          <div className="reader-view" ref={viewerRef}>
            <div className="reader-heading"><div><span className="eyebrow">NOW READING</span><h1>{activeName.replace(/\.pdf$/i, '')}</h1><p>{pageCount.toLocaleString()} pages <span>·</span> Pick up where you left off</p></div><div className="read-controls"><select value={speechMode} onChange={(event) => { stopSpeech(); setSpeechMode(event.target.value) }} aria-label="Speech engine"><option value="browser">Browser voice</option><option value="kokoro">Kokoro voice{kokoroAvailable === false ? ' · models missing' : ''}</option></select><button className={`listen-button ${playing ? 'is-playing' : ''}`} onClick={readPage} disabled={busy || (!speechReady && !playing) || (speechMode === 'kokoro' && kokoroAvailable === false)}>{playing ? <><span className="pause-icon">Ⅱ</span> Stop reading</> : <><span>▶</span> Read this page</>}</button></div></div>
            {speechStatus && <div className="speech-status" aria-live="polite"><span className={playing ? 'status-wave' : ''}>{playing ? '♫' : '✓'}</span>{speechStatus}</div>}
            {speechMode === 'kokoro' && kokoroAvailable === false && <div className="kokoro-notice" role="status">Kokoro is not installed. Add <code>kokoro-v1.0.onnx</code> and <code>voices-v1.0.bin</code> to <code>./models</code>, then reload BookReader.</div>}
            <div className="annotation-tools" aria-label="PDF annotations">
              <span className="annotation-label">ANNOTATE</span>
              <button onClick={() => addAnnotation('highlight')} disabled={!hasSelection} title="Select text on the page, then add a highlight">✳ <span>Highlight selection</span></button>
              <button onClick={() => addAnnotation('note')} disabled={!hasSelection} title="Select text on the page, then add a note">▤ <span>Add note</span></button>
              <span className="annotation-hint">Select text on the page to annotate</span>
            </div>
          <div className="page-stage" ref={stageRef}>
              {busy && <div className="loading-state"><span className="spinner" />Opening your book…</div>}
              <div className="page-wrap" style={{ display: busy ? 'none' : 'block' }}><canvas ref={canvasRef} /><div ref={textLayerRef} className="textLayer" />{activeWordRect && <span className="active-word-overlay" aria-hidden="true" style={activeWordRect} />}{selectionAction && hasSelection && <div className={`selection-play${selectionAction.below ? ' below' : ''}`} role="toolbar" aria-label="Selected text actions" style={{ left: selectionAction.left, top: selectionAction.top }} onMouseDown={(event) => event.preventDefault()}><button type="button" onClick={() => { const wordIndex = selectedWordIndexRef.current; setSelectionAction(null); readPage(wordIndex, true) }}>▶ Play</button><span>{selectedText.length > 36 ? `${selectedText.slice(0, 36)}…` : selectedText}</span></div>}{pageAnnotations.map((annotation) => annotation.rects.map((rect, index) => <span key={`${annotation.id}-${index}`} className={`annotation-mark ${annotation.color}`} style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }} title={annotation.note || annotation.text} />))}</div>
            </div>
            {pageAnnotations.length > 0 && <div className="annotation-list" aria-label="Annotations on this page"><span className="annotation-list-title">ON THIS PAGE <small>{pageAnnotations.length}</small></span>{pageAnnotations.map((annotation) => <article className="annotation-card" key={annotation.id}><span className={`annotation-card-mark ${annotation.color}`}>{annotation.type === 'highlight' ? '✳' : '▤'}</span><div><p>“{annotation.text}”</p>{annotation.note && <small>{annotation.note}</small>}</div><button onClick={() => removeAnnotation(annotation.id)} aria-label="Delete annotation" title="Delete annotation">×</button></article>)}</div>}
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