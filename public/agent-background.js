/*
 * agent-background.js -- MV3 service worker.
 *
 *  * Holds the WebSocket to the reasoning server (the "brain").
 *  * Keeps itself alive: Chrome extends a service worker's life while a
 *    WebSocket exchanges messages inside every 30s window, so we ping at 20s.
 *  * Executes browser-level verbs (tabs, navigation, screenshots) and forwards
 *    page-level verbs to the content script.
 *  * Escalates to chrome.debugger (CDP) only for JavaScript dialogs.
 *
 * No site-specific logic lives here.
 */

// jsQR.js is a UMD bundle (self.jsQR = ...), not an ES module -- importing it
// for its side effect is the module-service-worker equivalent of the classic
// <script> tag offscreen.html uses for tesseract.min.js. It runs entirely
// synchronously, in-process, on pixels that never leave the device.
import './jsqr/jsQR.js'

// Bump this whenever this file changes. Chrome keeps running the OLD service
// worker until the extension is reloaded, and a stale worker reproduces bugs
// that were fixed on disk hours ago -- indistinguishable from a broken agent
// unless something says so out loud. The content script has carried a build id
// for exactly this reason; the worker had none, so every fix to tab resolution
// (which lives HERE) was unverifiable from the outside.
const AGENT_SW_BUILD = 'sw-b7-verified-screenshots'

const DEFAULT_SERVER = 'wss://browser-s-agent.onrender.com/ws/agent'
const KEEPALIVE_MS = 20000
const BACKOFF_MIN_MS = 1500
const BACKOFF_MAX_MS = 3000
// Slow sites are common; a navigation that takes 40s is slow, not broken.
const NAV_TIMEOUT_MS = 60000

let ws = null
let keepaliveTimer = null
let reconnectTimer = null
let sessionId = null
let connected = false

async function getAuthToken() {
  const stored = await chrome.storage.local.get('agentAuthToken')
  if (stored.agentAuthToken) return stored.agentAuthToken
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const token = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  await chrome.storage.local.set({ agentAuthToken: token })
  return token
}

/** Tab the agent is currently driving, and tabs the agent itself opened. */
let currentTabId = null
// Ordered newest-first: after a service-worker restart the agent must resume in
// the tab it was most recently driving, not the oldest one it ever opened.
const agentOwnedTabs = new Set()
async function rememberCurrentTab(tabId) {
  currentTabId = tabId
  try { await chrome.storage.session.set({ agentCurrentTab: tabId }) } catch (e) { /* ignore */ }
}
async function recallCurrentTab() {
  if (currentTabId != null) return currentTabId
  try {
    const v = await chrome.storage.session.get('agentCurrentTab')
    if (v && v.agentCurrentTab != null) currentTabId = v.agentCurrentTab
  } catch (e) { /* ignore */ }
  return currentTabId
}
const debuggerAttached = new Set()

// ---------------------------------------------------------------------------
// Session identity: a reconnect must look like the SAME session to the server.
// ---------------------------------------------------------------------------
async function getSessionId() {
  if (sessionId) return sessionId
  const stored = await chrome.storage.local.get('agentSessionId')
  if (stored.agentSessionId) {
    sessionId = stored.agentSessionId
  } else {
    sessionId = 'sess_' + Math.random().toString(16).slice(2, 10) + Date.now().toString(16)
    await chrome.storage.local.set({ agentSessionId: sessionId })
  }
  return sessionId
}

async function getServerUrl() {
  const stored = await chrome.storage.local.get('agentServerUrl')
  return stored.agentServerUrl || DEFAULT_SERVER
}

async function probeLocalModel() {
  let availability = 'unavailable'
  try {
    const lm = globalThis.LanguageModel || (globalThis.ai && globalThis.ai.languageModel)
    if (lm && lm.availability) {
      const avail = await lm.availability({
        expectedInputs: [{ type: 'image' }, { type: 'text', languages: ['en'] }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
      })
      availability = (typeof avail === 'object' && avail.available) ? avail.available : avail
    }
  } catch (e) {
    console.error('[agent] Error probing local model:', e)
  }

  if (availability === 'downloadable') {
    try {
      const lm = globalThis.LanguageModel || (globalThis.ai && globalThis.ai.languageModel)
      await lm.create({
        monitor: (m) => {
          m.addEventListener('downloadprogress', (e) => {
            console.log(`[agent] Download progress: ${e.loaded} / ${e.total}`)
          })
        },
      })
      availability = 'available'
    } catch (e) {
      console.error('[agent] Error downloading local model:', e)
      availability = 'unavailable'
    }
  }
  return availability
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
function envelope(type, payload, extra) {
  return Object.assign({
    v: 1,
    type: type,
    ts: new Date().toISOString(),
    task_id: null,
    step: 0,
    seq: 0,
    payload: payload || {},
  }, extra || {})
}

function send(type, payload, extra) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  ws.send(JSON.stringify(envelope(type, payload, extra)))
  return true
}

let connecting = false
async function connect() {
  if (connecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return
  connecting = true
  try {
    await openSocket()
  } finally {
    connecting = false
  }
}

async function openSocket() {
  const sid = await getSessionId()
  const authToken = await getAuthToken()
  const base = await getServerUrl()
  const separator = base.includes('?') ? '&' : '?'
  const url = base + separator + 'session_id=' + encodeURIComponent(sid)

  try {
    ws = new WebSocket(url, ['netrashield.v1', 'auth.' + authToken])
  } catch (e) {
    scheduleReconnect()
    return
  }

  const socket = ws
  socket.onopen = async () => {
    connected = true
    console.log('[agent] WS connected ->', base)
    send('WS_CONNECTED', {
      session_id: sid,
      user_agent: navigator.userAgent,
      extension_version: chrome.runtime.getManifest().version,
      sw_build: AGENT_SW_BUILD,
    })
    startKeepalive()
    setBadge('ON', '#0f766e')
    // Last: it may download a model for minutes, and the keepalive must already be running.
    chrome.storage.local.set({ local_model_status: await probeLocalModel() })
  }

  socket.onmessage = async (event) => {
    let msg
    try {
      msg = JSON.parse(event.data)
    } catch (e) {
      return
    }
    if (msg.type === 'PONG' || msg.type === 'PING') return
    if (msg.type === 'BRIDGE_REQUEST') {
      const { req_id } = msg.payload || {}
      let response
      try {
        response = await handleBridgeRequest(msg.payload)
      } catch (e) {
        response = { ok: false, error: String(e && e.message ? e.message : e) }
      }
      send('BRIDGE_RESPONSE', Object.assign({ req_id: req_id }, response), { task_id: msg.task_id || null })
    }
  }

  socket.onclose = () => {
    // A socket already replaced by a newer one must not mark that one as down.
    if (ws !== socket) return
    connected = false
    stopKeepalive()
    setBadge('', '#888888')
    scheduleReconnect()
  }

  socket.onerror = () => {
    // onclose always follows; reconnect is handled there.
  }
}

function startKeepalive() {
  stopKeepalive()
  // Chrome only keeps the SW alive while WS messages flow within each 30s
  // window. 20s gives comfortable margin.
  keepaliveTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      send('PING', { t: Date.now() })
    }
  }, KEEPALIVE_MS)
}

function stopKeepalive() {
  if (keepaliveTimer) clearInterval(keepaliveTimer)
  keepaliveTimer = null
}

function scheduleReconnect() {
  if (reconnectTimer) return
  const delay = BACKOFF_MIN_MS + Math.random() * (BACKOFF_MAX_MS - BACKOFF_MIN_MS)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, delay)
}

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text })
    chrome.action.setBadgeBackgroundColor({ color: color })
  } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Tab helpers
// ---------------------------------------------------------------------------
function isInjectable(url) {
  if (!url) return false
  if (url.indexOf('chrome-extension://') === 0) return false
  if (url.indexOf('localhost:8787/cockpit') !== -1 || url.indexOf('127.0.0.1:8787/cockpit') !== -1) return false
  return /^https?:\/\//.test(url)
}

async function resolveTabId(requested) {
  if (requested) return requested
  await recallCurrentTab()

  // 1. The tab this task has been working in, if it still exists and is usable.
  if (currentTabId != null) {
    try {
      const tab = await chrome.tabs.get(currentTabId)
      if (isInjectable(tab.url)) return currentTabId
    } catch (e) { /* the tab is gone */ }
    currentTabId = null
  }

  // 2. A tab the agent opened itself -- most recent first.
  for (const id of Array.from(agentOwnedTabs).reverse()) {
    try {
      const tab = await chrome.tabs.get(id)
      if (isInjectable(tab.url)) {
        await rememberCurrentTab(id)
        return id
      }
    } catch (e) {
      agentOwnedTabs.delete(id)
    }
  }

  // 3. The user's active tab, when an extension can actually run there.
  //
  // It very often cannot, and that is NOT a reason to give up: the agent's own
  // window is a chrome-extension:// page, and a task started from it makes that
  // window the last-focused one. Throwing here instead of falling through to
  // step 4 meant every task launched from the detached window died on "cannot
  // operate on this page" while the real web page sat open one tab away.
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (active && isInjectable(active.url)) {
    currentTabId = active.id
    return active.id
  }

  // 4. Any other ordinary web page, most recently looked at first -- that is
  // the one the user was last actually reading.
  const any = await chrome.tabs.query({})
  any.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
  const usable = any.find((t) => isInjectable(t.url))
  if (usable) {
    currentTabId = usable.id
    return usable.id
  }

  // Only now is there genuinely nowhere to work.
  const activeKind = active && active.url ? String(active.url).split('/')[0] + '//...' : ''
  throw new Error(
    'no ordinary web page is open for the agent to work in'
    + (activeKind ? ' (the page in front of you is ' + activeKind
        + ', which extensions cannot read)' : '')
    + '. Open any http(s) page and try again.'
  )
}

/**
 * Which page the agent WOULD work on, without deciding anything.
 *
 * resolveTabId commits: it records the tab as the one being driven. Calling it
 * from a status poll would let the popup quietly retarget a running task, so
 * this mirrors the same preference order and touches nothing.
 */
async function peekTargetTab() {
  const consider = async (id) => {
    try {
      const tab = await chrome.tabs.get(id)
      return isInjectable(tab.url) ? tab : null
    } catch (e) {
      return null
    }
  }

  if (currentTabId != null) {
    const tab = await consider(currentTabId)
    if (tab) return tab
  }
  for (const id of Array.from(agentOwnedTabs).reverse()) {
    const tab = await consider(id)
    if (tab) return tab
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (active && isInjectable(active.url)) return active

  const any = await chrome.tabs.query({})
  any.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
  return any.find((t) => isInjectable(t.url)) || null
}

async function ensureContentScript(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'AGENT_PING' })
    if (r && r.ok) return true
  } catch (e) { /* not injected yet */ }
  const tab = await chrome.tabs.get(tabId)
  if (!isInjectable(tab.url)) {
    throw new Error('cannot operate on this page (' + (tab.url || 'unknown') + '); chrome:// and store pages block extensions')
  }
  await chrome.scripting.executeScript({
    target: { tabId: tabId },
    files: ['agent-content.js'],
  })
  await new Promise((r) => setTimeout(r, 250))
  return true
}

async function callContent(tabId, message) {
  await ensureContentScript(tabId)
  return chrome.tabs.sendMessage(tabId, message)
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (status) => {
      if (done) return
      done = true
      chrome.tabs.onUpdated.removeListener(listener)
      clearTimeout(timer)
      resolve(status)
    }
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish('complete')
    }
    chrome.tabs.onUpdated.addListener(listener)
    const timer = setTimeout(() => finish('timeout'), timeoutMs || NAV_TIMEOUT_MS)
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === 'complete') finish('already-complete')
    }).catch(() => finish('gone'))
  })
}

const URL_EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

/** An address without anyone's email in it. Digits stay: they are page ids. */
function safeUrl(url) {
  return String(url || '').replace(URL_EMAIL, '[REDACTED:EMAIL]')
}

function scrub(text) {
  return LEAK_CHECK_PATTERNS.reduce((t, p) => t.replace(p.regex, '[REDACTED:' + p.type + ']'), String(text || ''))
}

async function listTabs() {
  const tabs = await chrome.tabs.query({})
  return tabs
    .filter((t) => isInjectable(t.url))
    .slice(0, 30)
    .map((t) => ({
      tab_id: t.id,
      url: safeUrl(t.url).slice(0, 300),
      title: scrub(t.title).slice(0, 120),
      active: !!t.active,
      agent_owned: agentOwnedTabs.has(t.id),
    }))
}

// ---------------------------------------------------------------------------
// On-device OCR: a redacted screenshot goes to the offscreen document (a
// hidden, tab-less page the extension itself controls), which runs
// Tesseract.js/WASM entirely from files bundled in the extension -- no CDN,
// no network call, works with the machine offline. Service workers cannot
// reliably host this: they can be torn down mid-task and lack the DOM
// surface WASM builds like this expect, which is exactly why MV3 ships the
// offscreen-document API for cases like this one.
// ---------------------------------------------------------------------------
let offscreenReady = null
async function ensureOffscreenDocument() {
  if (!chrome.offscreen) throw new Error('chrome.offscreen is unavailable in this Chrome build')
  if (offscreenReady) return offscreenReady
  offscreenReady = (async () => {
    try {
      if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return
    } catch (e) { /* hasDocument not available on every Chrome 116+ build; fall through */ }
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'run on-device OCR and CLIP vision grounding (Tesseract.js/ONNX Runtime Web, '
          + 'all WASM) so screenshot content never leaves the browser',
      })
    } catch (e) {
      // Chrome allows exactly one offscreen document; a second create() call
      // racing this one is not a real failure.
      if (!/only .*offscreen document|single offscreen/i.test(String((e && e.message) || ''))) throw e
    }
  })()
  offscreenReady.catch(() => { offscreenReady = null })
  return offscreenReady
}

async function runOcr(screenshotB64, maxRegions) {
  if (!screenshotB64) return { ok: false, error: 'no screenshot to read' }
  try {
    await ensureOffscreenDocument()
  } catch (e) {
    return { ok: false, error: 'could not start the offscreen OCR worker: ' + e.message }
  }
  try {
    // A worker that never answers must not hang every scan behind it forever.
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: 'AGENT_OCR', screenshot: screenshotB64, max_regions: maxRegions }),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'OCR worker did not answer in 20s' }), 20000)),
    ])
    return res || { ok: false, error: 'no response from offscreen OCR worker' }
  } catch (e) {
    return { ok: false, error: 'ocr bridge failed: ' + e.message }
  }
}

// ---------------------------------------------------------------------------
// VERIFY: the redaction wall's own fail-closed check. agent-content.js's
// sensitive_boxes are only ever as good as the DOM<->pixel scale math in
// captureRedacted() -- a rounding error, a zoomed page, or a box that never
// got reported at all would black out the WRONG rectangle and nobody would
// know. Re-reading the "redacted" image with OCR and re-checking it against
// PII shapes is an independent second opinion, on the actual pixels the
// server would have received, not on the DOM text a masking bug could not
// see wrong in the first place.
// ---------------------------------------------------------------------------
const LEAK_CHECK_PATTERNS = [
  { type: 'EMAIL', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { type: 'CARD', regex: /\b(?:\d[ -]*?){13,19}\b/g },
  { type: 'AADHAAR', regex: /\b[2-9]\d{3}\s?\d{4}\s?\d{4}\b/g },
  { type: 'PHONE', regex: /(?:\+?91[\s-]?)?[6-9](?:[\s-]?\d){9}\b/g },
  { type: 'PAN', regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g },
  { type: 'UPI', regex: /\b[\w.-]+@(?:upi|oksbi|okhdfcbank|okaxis|paytm|ibl|ybl|apl)\b/gi },
]

/**
 * Independently re-checks OCR text read off an ALREADY-REDACTED screenshot.
 * Any hit means the visual mask missed something -- the caller must then
 * withhold the screenshot itself (the pixels are the actual leak) and this
 * function has already scrubbed the offending words out of the OCR text so
 * they never reach obs.ocr_regions / the reasoner prompt either.
 */
function verifyRedaction(regions) {
  const leakKinds = new Set()
  const cleaned = (regions || []).map((r) => {
    let text = r.text
    for (const p of LEAK_CHECK_PATTERNS) {
      p.regex.lastIndex = 0
      if (p.regex.test(text)) {
        leakKinds.add(p.type)
        text = '[LEAK-REDACTED:' + p.type + ']'
      }
    }
    return text === r.text ? r : Object.assign({}, r, { text })
  })
  return { leaked: leakKinds.size > 0, kinds: Array.from(leakKinds), regions: cleaned }
}

/**
 * OCR the redacted screenshot and check it. Reads whole lines as well as words:
 * "4111 1111 1111 1111" is four harmless words and one very visible card number.
 */
async function verifyScreenshot(screenshot) {
  const ocr = await runOcr(screenshot)
  if (!ocr.ok) return { ocr: ocr, leaked: false, kinds: [], regions: [], problem: 'on-device OCR could not check the redaction (' + ocr.error + ')' }
  const words = verifyRedaction(ocr.regions)
  const lines = verifyRedaction(ocr.lines)
  const kinds = Array.from(new Set(words.kinds.concat(lines.kinds)))
  const leaked = kinds.length > 0
  return {
    ocr: ocr, leaked: leaked, kinds: kinds,
    // A number split over several words cannot be picked out again: drop the text.
    regions: lines.leaked ? [] : words.regions,
    problem: leaked ? 'redaction verify failed: on-device re-OCR read ' + kinds.join(', ') + ' off the "redacted" image' : null,
  }
}

// ---------------------------------------------------------------------------
// On-device CLIP grounding: scores the top DOM-ranked candidate elements by
// how well their cropped screenshot region visually matches a short text
// description of what the current plan step is looking for. This is a
// PERCEPTION signal added on top of the DOM-based eid the executor still
// uses to act -- it never invents a target from a pixel coordinate.
// ---------------------------------------------------------------------------
async function runClipScore(screenshotB64, elements, query, viewport) {
  if (!screenshotB64 || !query || !elements || !elements.length) {
    return { ok: true, scores: [], ms: 0 }
  }
  try {
    await ensureOffscreenDocument()
  } catch (e) {
    return { ok: false, error: 'could not start the offscreen CLIP worker: ' + e.message }
  }
  const candidates = elements.map((el) => ({ eid: el.eid, box: el.box }))
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'AGENT_CLIP_SCORE', screenshot: screenshotB64, candidates, query, viewport,
    })
    return res || { ok: false, error: 'no response from offscreen CLIP worker' }
  } catch (e) {
    return { ok: false, error: 'clip bridge failed: ' + e.message }
  }
}

// ---------------------------------------------------------------------------
// QR detection: a payment/UPI QR code is scannable PII that exists only as
// pixels -- no DOM-text regex in agent-content.js could ever see it. Runs on
// the RAW capture before any blackout, entirely synchronously, in this same
// process. Only the LOCATION is ever read off the result; the decoded
// content (jsQR's `.data`) is never touched, logged, or forwarded anywhere.
// ---------------------------------------------------------------------------
function detectQrBoxes(ctx, width, height) {
  try {
    if (typeof self.jsQR !== 'function') return []
    const img = ctx.getImageData(0, 0, width, height)
    const result = self.jsQR(img.data, width, height)
    if (!result || !result.location) return []
    const loc = result.location
    const xs = [loc.topLeftCorner.x, loc.topRightCorner.x, loc.bottomLeftCorner.x, loc.bottomRightCorner.x]
    const ys = [loc.topLeftCorner.y, loc.topRightCorner.y, loc.bottomLeftCorner.y, loc.bottomRightCorner.y]
    const x0 = Math.min.apply(null, xs)
    const y0 = Math.min.apply(null, ys)
    const x1 = Math.max.apply(null, xs)
    const y1 = Math.max.apply(null, ys)
    return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }]
  } catch (e) {
    return []
  }
}

// ---------------------------------------------------------------------------
// Screenshots: capture -> mask sensitive boxes -> jpeg base64.
// The canvas is used ONLY to black out regions; nothing is ever drawn.
// ---------------------------------------------------------------------------
function dataUrlToBlob(dataUrl) {
  // MV3 service workers can reject fetch(data:) with "Failed to fetch" even
  // though captureVisibleTab returned a valid image. Decode it locally; this
  // also makes it explicit that raw screenshot pixels never hit the network.
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('capture returned an invalid data URL')
  const header = dataUrl.slice(0, comma)
  const match = /^data:([^;,]+)(?:;[^,]*)?$/i.exec(header)
  const mime = match ? match[1] : 'image/jpeg'
  const encoded = dataUrl.slice(comma + 1)
  const binary = /;base64/i.test(header)
    ? atob(encoded)
    : decodeURIComponent(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/**
 * Text and QR codes INSIDE a picture (a certificate, a scanned ID card) have no
 * DOM text, so the page's own scanner cannot see them. Crop that picture out
 * of the visible tab and read it on-device: Tesseract for words, jsQR for
 * codes. Nothing leaves the machine; only word boxes go back to the page,
 * in CSS px relative to the picture's top-left corner.
 */
/**
 * Read a picture from its own bytes -- full resolution, nothing overlapping it,
 * and no need for the tab to be on screen. Boxes come back as fractions of the
 * picture (0..1) so the page can place them at whatever size it shows it.
 */
async function scanImageBytes(src) {
  const blob = dataUrlToBlob(src) // the page reads the bytes; this worker never fetches a host
  const bmp = await createImageBitmap(blob)
  // OCR cost grows with pixels; 1600px on the long side still reads card text.
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height))
  const w = Math.max(1, Math.round(bmp.width * scale))
  const h = Math.max(1, Math.round(bmp.height * scale))
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bmp, 0, 0, w, h)
  const frac = (x, y, bw, bh) => [x / w, y / h, bw / w, bh / h]
  // Decodable QR codes (jsQR) plus anything that only LOOKS like one -- a dense
  // or decorative code jsQR cannot read is still a code someone else could scan.
  const pixels = ctx.getImageData(0, 0, w, h)
  const qr = detectQrBoxes(ctx, w, h).map((q) => frac(q.x, q.y, q.w, q.h))
    .concat(qrLikeBoxes(pixels.data, w, h).map((q) => frac(q[0], q[1], q[2], q[3])))
  // Read it upright first; a photographed card is often sideways, so when few
  // words read confidently, try it turned a quarter each way and keep the best.
  let best = null
  for (const rotation of [0, 90, 270]) {
    const turned = rotation ? rotateCanvas(canvas, rotation) : canvas
    const ocr = await runOcr(await blobToBase64(await turned.convertToBlob({ type: 'image/jpeg', quality: 0.92 })), 400)
    if (!ocr || !ocr.ok) {
      if (!rotation) return { ok: false, error: 'ocr: ' + ((ocr && ocr.error) || 'no result'), qr, fraction: true }
      continue
    }
    if (!best || (ocr.strong || 0) > (best.ocr.strong || 0)) best = { ocr, rotation, tw: turned.width, th: turned.height }
    if ((ocr.strong || 0) >= UPRIGHT_ENOUGH) break
  }
  const back = (b) => unrotateFraction([b[0] / best.tw, b[1] / best.th, b[2] / best.tw, b[3] / best.th], best.rotation)
  const words = (best.ocr.regions || []).map((wd) => ({ text: wd.text, box: back(wd.box) }))
  const lines = (best.ocr.lines || []).map((ln) => ({ text: ln.text, box: back(ln.box) }))
  return { ok: true, words, lines, qr, rotation: best.rotation, ms: best.ocr.ms, fraction: true }
}

// Confident words that mean "this reads upright"; below it, try other turns.
const UPRIGHT_ENOUGH = 8

/** The canvas turned clockwise by 90 or 270 degrees. */
function rotateCanvas(src, degrees) {
  const out = new OffscreenCanvas(src.height, src.width)
  const ctx = out.getContext('2d')
  ctx.translate(out.width / 2, out.height / 2)
  ctx.rotate((degrees * Math.PI) / 180)
  ctx.drawImage(src, -src.width / 2, -src.height / 2)
  return out
}

/**
 * A box given as fractions of the picture turned clockwise by `rotation`,
 * back as fractions of the original, upright-as-stored picture.
 */
function unrotateFraction(b, rotation) {
  const [x, y, w, h] = b
  if (rotation === 90) return [y, 1 - x - w, h, w]
  if (rotation === 270) return [1 - y - h, x, h, w]
  return b
}

/**
 * Head boxes (fractions of the picture) from the offscreen person detector.
 * Its own request: the text masks must not wait on a vision model.
 */
async function scanFacesBytes(src, rotation) {
  const bmp = await createImageBitmap(dataUrlToBlob(src))
  const scale = Math.min(1, 1024 / Math.max(bmp.width, bmp.height))
  let canvas = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * scale)), Math.max(1, Math.round(bmp.height * scale)))
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height)
  // The person detector only knows upright people: use the turn OCR found.
  if (rotation === 90 || rotation === 270) canvas = rotateCanvas(canvas, rotation)
  const jpeg = await blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 }))
  await ensureOffscreenDocument()
  const res = await Promise.race([
    chrome.runtime.sendMessage({ type: 'AGENT_FACES', image: jpeg }),
    new Promise((resolve) => setTimeout(() => resolve(null), 30000)),
  ])
  if (res && res.ok) res.faces = (res.faces || []).map((f) => unrotateFraction(f, rotation))
  if (res) return res
  // Say WHERE it stuck -- the offscreen console is not visible to anyone.
  const stage = await chrome.runtime.sendMessage({ type: 'AGENT_FACE_STAGE' }).catch(() => null)
  return { ok: false, error: 'face detector did not answer in 30s (stuck at: ' + ((stage && stage.stage) || 'unknown') + ')' }
}

/**
 * QR-shaped regions, decodable or not: a near-square, densely filled block of
 * cells that are each about half dark with several black/white flips per row.
 * Text lines fail on shape (long and thin, gaps between lines); photos fail on
 * flips (smooth areas threshold to solid cells).
 * shortcut: one cell size, tuned for codes ~60-400px wide; add a second scale
 * if large poster-sized codes need catching.
 */
function qrLikeBoxes(data, w, h) {
  // A cell must span several modules for "about half dark" to mean anything.
  const CELL = Math.max(8, Math.min(24, Math.round(Math.min(w, h) / 32)))
  const cols = Math.floor(w / CELL)
  const rows = Math.floor(h / CELL)
  const hot = new Uint8Array(cols * rows)
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      let dark = 0
      let n = 0
      let flips = 0
      let lines = 0
      for (let y = cy * CELL; y < (cy + 1) * CELL; y += 2) {
        let prev = -1
        lines++
        for (let x = cx * CELL; x < (cx + 1) * CELL; x++) {
          const i = (y * w + x) * 4
          const d = data[i] + data[i + 1] + data[i + 2] < 384 ? 1 : 0
          dark += d
          n++
          if (prev !== -1 && d !== prev) flips++
          prev = d
        }
      }
      const ratio = dark / n
      // QR modules are ~50% dark; printed text inks only ~15-30% of its area.
      hot[cy * cols + cx] = ratio >= 0.3 && ratio <= 0.7 && flips / lines >= 0.5 ? 1 : 0
    }
  }
  const seen = new Uint8Array(cols * rows)
  const boxes = []
  for (let start = 0; start < hot.length; start++) {
    if (!hot[start] || seen[start]) continue
    let minX = cols
    let minY = rows
    let maxX = 0
    let maxY = 0
    let count = 0
    const stack = [start]
    seen[start] = 1
    while (stack.length) {
      const k = stack.pop()
      const x = k % cols
      const y = (k - x) / cols
      count++
      minX = Math.min(minX, x); maxX = Math.max(maxX, x)
      minY = Math.min(minY, y); maxY = Math.max(maxY, y)
      for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        const j = ny * cols + nx
        if (nx >= 0 && ny >= 0 && nx < cols && ny < rows && hot[j] && !seen[j]) { seen[j] = 1; stack.push(j) }
      }
    }
    const bw = maxX - minX + 1
    const bh = maxY - minY + 1
    const aspect = bw / bh
    if (bw >= 4 && bh >= 4 && aspect > 0.7 && aspect < 1.4 && count / (bw * bh) >= 0.6) {
      boxes.push([minX * CELL, minY * CELL, bw * CELL, bh * CELL])
    }
  }
  return boxes
}

/**
 * captureVisibleTab grabs whatever tab is showing in that window. Returns why
 * this tab is not the one, or ''. (A tab's own `active` flag can be stale.)
 */
async function notShowing(tab) {
  const [shown] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
  return shown && shown.id === tab.id ? ''
    : 'tab not visible (window ' + tab.windowId + ' shows tab ' + (shown && shown.id) + ', not ' + tab.id + ')'
}

async function scanImageForPii(tab, rect, viewport, src) {
  if (src) return scanImageBytes(src)
  if (!tab || !rect || !viewport || !viewport.w) return { ok: false, error: 'no tab or picture to read' }
  const hidden = await notShowing(tab)
  if (hidden) return { ok: false, error: hidden }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
  const bmp = await createImageBitmap(dataUrlToBlob(dataUrl))
  const sx = bmp.width / viewport.w
  const sy = bmp.height / viewport.h
  // Only the part of the picture that is on screen can be read.
  const x0 = Math.max(0, Math.round(rect[0] * sx))
  const y0 = Math.max(0, Math.round(rect[1] * sy))
  const x1 = Math.min(bmp.width, Math.round((rect[0] + rect[2]) * sx))
  const y1 = Math.min(bmp.height, Math.round((rect[1] + rect[3]) * sy))
  if (x1 - x0 < 20 || y1 - y0 < 20) return { ok: true, words: [], qr: [] }
  const canvas = new OffscreenCanvas(x1 - x0, y1 - y0)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bmp, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0)
  const toRel = (x, y, w, h) => [x / sx + x0 / sx - rect[0], y / sy + y0 / sy - rect[1], w / sx, h / sy]
  const qr = detectQrBoxes(ctx, x1 - x0, y1 - y0).map((q) => toRel(q.x, q.y, q.w, q.h))
  const ocr = await runOcr(await blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })), 400)
  if (!ocr || !ocr.ok) return { ok: false, error: 'ocr: ' + ((ocr && ocr.error) || 'no result'), qr }
  const words = ((ocr && ocr.regions) || []).map((w) => ({ text: w.text, box: toRel(w.box[0], w.box[1], w.box[2], w.box[3]) }))
  return { ok: true, words, qr, ms: ocr && ocr.ms }
}

async function captureRedacted(tabId, sensitiveBoxes, viewport) {
  const tab = await chrome.tabs.get(tabId)
  // The masks were measured on this tab; on any other they would cover the wrong
  // places and send that tab's contents as they are.
  const hidden = await notShowing(tab)
  if (hidden) return { ok: false, error: hidden }
  let dataUrl
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 })
  } catch (e) {
    return { ok: false, error: 'captureVisibleTab failed: ' + e.message }
  }
  try {
    const blob = dataUrlToBlob(dataUrl)
    const bmp = await createImageBitmap(blob)
    const canvas = new OffscreenCanvas(bmp.width, bmp.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bmp, 0, 0)

    // Find any QR code on the RAW capture, in bitmap pixel space, before a
    // single pixel is blacked out. sensitive_boxes (below) are in viewport
    // (CSS px) space and get scaled up to match; these are already in bitmap
    // space, so they black out directly with no extra conversion.
    const qrBoxes = detectQrBoxes(ctx, bmp.width, bmp.height)
    // jsQR finds nothing at all when a page shows two codes, so also cover whatever
    // looks like one. Those boxes snap to a grid: grow them by a cell (24px).
    const pixels = ctx.getImageData(0, 0, bmp.width, bmp.height)
    for (const [x, y, w, h] of qrLikeBoxes(pixels.data, bmp.width, bmp.height)) {
      const counted = qrBoxes.some((q) => q.x < x + w && x < q.x + q.w && q.y < y + h && y < q.y + q.h)
      if (!counted) qrBoxes.push({ x: x - 24, y: y - 24, w: w + 48, h: h + 48 })
    }

    // Measure the scale from the image we actually got, rather than trusting
    // devicePixelRatio. The captured bitmap regularly differs from
    // viewport * dpr -- browser chrome and scrollbars are not in it -- and a
    // mask computed from the wrong factor slides off the very text it exists
    // to cover, which is worse than no mask at all because it looks redacted.
    const scaleX = viewport && viewport.w ? bmp.width / viewport.w : 1
    const scaleY = viewport && viewport.h ? bmp.height / viewport.h : 1
    // A little bleed, so anti-aliased glyph edges cannot peek out.
    const pad = Math.max(2, Math.round(2 * scaleY))

    ctx.fillStyle = '#000000'
    for (const b of sensitiveBoxes || []) {
      if (!Array.isArray(b) || b.length < 4) continue
      ctx.fillRect(
        Math.round(b[0] * scaleX) - pad,
        Math.round(b[1] * scaleY) - pad,
        Math.round(b[2] * scaleX) + pad * 2,
        Math.round(b[3] * scaleY) + pad * 2,
      )
    }
    for (const q of qrBoxes) {
      ctx.fillRect(Math.round(q.x) - pad, Math.round(q.y) - pad, Math.round(q.w) + pad * 2, Math.round(q.h) + pad * 2)
    }
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 })
    return {
      ok: true, screenshot: await blobToBase64(out),
      masked_regions: (sensitiveBoxes || []).length + qrBoxes.length,
      qr_detected: qrBoxes.length,
      w: bmp.width, h: bmp.height,
    }
  } catch (e) {
    return { ok: false, error: 'redaction failed: ' + e.message }
  }
}

// ---------------------------------------------------------------------------
// chrome.debugger escalation -- JavaScript dialogs only.
// ---------------------------------------------------------------------------
async function handleJsDialog(tabId, accept) {
  const target = { tabId: tabId }
  try {
    if (!debuggerAttached.has(tabId)) {
      await chrome.debugger.attach(target, '1.3')
      debuggerAttached.add(tabId)
      await chrome.debugger.sendCommand(target, 'Page.enable')
    }
    await chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept: accept !== false })
    return { ok: true, result: { dialog_handled: true, accepted: accept !== false } }
  } catch (e) {
    return { ok: false, error: 'debugger dialog handling failed: ' + e.message }
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) debuggerAttached.delete(source.tabId)
})

async function attachDebugger(tabId) {
  if (debuggerAttached.has(tabId)) return
  await chrome.debugger.attach({ tabId: tabId }, '1.3')
  debuggerAttached.add(tabId)
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function waitForDownload(id, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (item) => {
      if (done) return
      done = true
      chrome.downloads.onChanged.removeListener(listener)
      clearTimeout(timer)
      resolve(item)
    }
    const check = async () => {
      const [item] = await chrome.downloads.search({ id: id })
      if (item && (item.state === 'complete' || item.state === 'interrupted')) finish(item)
    }
    const listener = (delta) => { if (delta.id === id) check() }
    chrome.downloads.onChanged.addListener(listener)
    const timer = setTimeout(() => finish({ state: 'timeout' }), timeoutMs || 120000)
    check()
  })
}

async function uploadFile(tabId, eid, filePath) {
  const target = { tabId: tabId }
  try {
    await attachDebugger(tabId)
    await chrome.debugger.sendCommand(target, 'DOM.enable')
    await chrome.debugger.sendCommand(target, 'Runtime.enable')

    // Resolve the element the agent chose into a CDP object handle.
    const evaled = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: `document.querySelector('[data-agent-eid="' + CSS.escape(${JSON.stringify(String(eid))}) + '"]')`,
      returnByValue: false,
    })
    const objectId = evaled && evaled.result && evaled.result.objectId
    if (!objectId) {
      return { ok: false, error: 'stale_element', detail: 'no element with eid ' + eid }
    }
    // By objectId: DOM.requestNode returns no nodeId until DOM.getDocument has
    // been called, which is why every upload failed to "resolve" the input.
    await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
      objectId: objectId,
      files: [filePath],
    })

    // Read back what the input now holds -- the honest confirmation.
    const readback = await chrome.debugger.sendCommand(target, 'Runtime.callFunctionOn', {
      objectId: objectId,
      functionDeclaration:
        'function(){ return this.files ? Array.from(this.files).map(f=>f.name+" ("+f.size+" bytes)").join(", ") : "not a file input" }',
      returnByValue: true,
    })
    const attached = readback && readback.result ? readback.result.value : ''
    return {
      ok: !!attached && attached !== 'not a file input',
      result: { attached_files: attached, path: filePath, via: 'CDP DOM.setFileInputFiles' },
      error: attached && attached !== 'not a file input' ? undefined
        : 'the element did not accept the file (is it an <input type="file">?)',
    }
  } catch (e) {
    return { ok: false, error: 'upload failed: ' + String((e && e.message) || e) }
  } finally {
    debuggerAttached.delete(tabId)
    chrome.debugger.detach(target).catch(() => { /* never attached */ })
  }
}

// ---------------------------------------------------------------------------
// BRIDGE REQUEST DISPATCH
// ---------------------------------------------------------------------------
const PAGE_VERBS = ['click', 'type', 'keypress', 'scroll', 'hover', 'focus', 'select', 'wait', 'extract', 'submit', 'paste_table', 'dismiss_overlay']

// Verbs whose whole point may be to leave the current page.
const CAN_NAVIGATE = ['click', 'submit', 'keypress']

// Ways Chrome reports "the document you were talking to is gone", all of which
// a navigation can cause the instant after the action was genuinely performed.
const NAVIGATION_RACE = /back\/forward cache|message channel is closed|message port closed|Receiving end does not exist|Extension context invalidated|The tab was closed|No tab with id/i

async function handleBridgeRequest(payload) {
  const op = payload.op
  const args = payload.args || {}

  switch (op) {
    case 'ping':
      return { ok: true, result: { pong: true, current_tab: currentTabId } }

    case 'new_task': {
      // Forget which tab the last task was working in. Without this a fresh
      // task silently resumes wherever the previous one finished -- so asking
      // about the page in front of you gets answered about whatever tab the
      // agent happened to leave open.
      const previous = currentTabId
      currentTabId = null
      try { await chrome.storage.session.remove('agentCurrentTab') } catch (e) { /* ignore */ }
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
      const activeIsReadable = active && isInjectable(active.url)
      const target = activeIsReadable ? active : await peekTargetTab()
      const startHere = target && target.id != null ? target.id : null
      if (startHere != null) await rememberCurrentTab(startHere)
      const activeKind = active && active.url ? String(active.url).split('/')[0] + '//...' : null
      // Our own chat window being focused is the normal case, not news.
      const ownWindow = !!(active && active.url && active.url.startsWith(chrome.runtime.getURL('')))
      return {
        ok: true,
        result: {
          released_tab: previous,
          starting_tab: startHere,
          starting_url: target && target.url ? safeUrl(target.url).slice(0, 120) : null,
          note: startHere == null
            ? 'no readable web page is open; open any http(s) page and try again'
            : activeIsReadable || ownWindow
              ? 'starting from ' + (target.url ? new URL(target.url).hostname : 'the open page')
              : 'the page you are looking at is ' + (activeKind || 'not a web page')
                + ', so the agent will use another open web page',
        },
      }
    }

    case 'tabs':
      return { ok: true, result: { tabs: await listTabs(), active_tab_id: await resolveTabId(null) } }

    case 'observe': {
      const tabId = await resolveTabId(args.tab_id)
      // Say plainly when the page the USER is looking at is not the page being
      // observed. A request like "summarise this page" made from a chrome://
      // tab must not be quietly answered about some other tab that happened to
      // be open -- that produces a confident answer about the wrong thing.
      let userTabNote = null
      try {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        if (active && active.id !== tabId) {
          userTabNote = isInjectable(active.url)
            ? 'the user is looking at a different tab (' + safeUrl(active.url).slice(0, 80) + ')'
            : 'the tab the user is looking at is ' + String(active.url || '').split('/')[0]
              + '//... which extensions cannot read at all, so this observation is of a '
              + 'DIFFERENT page. If the task refers to "this page", say you cannot read it.'
        }
      } catch (e) { /* ignore */ }
      const r = await callContent(tabId, {
        type: 'AGENT_OBSERVE',
        privacy_mode: args.privacy_mode || 'balanced',
        keep_terms: args.keep_terms || [],
        will_capture: !!args.screenshot,
      })
      if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'observe failed' }
      const obs = r.observation
      obs.tabs = await listTabs()
      obs.active_tab_id = tabId
      obs.user_tab_note = userTabNote
      if (args.screenshot) {
        const shot = await captureRedacted(tabId, obs.sensitive_boxes, obs.viewport)
        obs.screenshot = shot.ok ? shot.screenshot : null
        obs.screenshot_error = shot.ok ? null : shot.error
        obs.qr_detected = shot.ok ? shot.qr_detected : 0
        // OCR reads the ALREADY-REDACTED image -- sensitive_boxes are solid
        // black rectangles by this point, so nothing masked can be read back
        // out through the text layer.
        if (shot.ok) {
          const verify = await verifyScreenshot(shot.screenshot)
          const ocr = verify.ocr
          obs.ocr_regions = verify.regions
          obs.ocr_error = ocr.ok ? null : ocr.error
          obs.ocr_ms = ocr.ok ? ocr.ms : null
          obs.ocr_leak_detected = verify.leaked
          obs.ocr_leak_kinds = verify.kinds

          // Fail closed: the mask missed something, or nothing could check it.
          // There is no way to selectively re-black-out a JPEG that already
          // left the tab, and forwarding it "mostly redacted" is how a
          // leak becomes routine instead of an incident.
          if (verify.problem) {
            obs.screenshot = null
            obs.screenshot_error = verify.problem + '; screenshot withheld'
          }

          // interactive_elements is already sorted by the walker's own
          // on-screen/editable/role score (see agent-content.js), so taking
          // the front of the list is taking the DOM's own best candidates --
          // CLIP re-scores THOSE visually, it does not re-rank the whole page.
          const clip = await runClipScore(
            shot.screenshot, obs.interactive_elements, args.visual_query || '', obs.viewport,
          )
          obs.visual_scores = clip.ok
            ? Object.fromEntries(clip.scores.map((s) => [s.eid, s.score]))
            : {}
          obs.visual_error = clip.ok ? null : clip.error
          obs.visual_ms = clip.ok ? clip.ms : null
        } else {
          obs.ocr_regions = []
          obs.ocr_error = null
          obs.ocr_ms = null
          obs.visual_scores = {}
          obs.visual_error = null
          obs.visual_ms = null
        }
      }
      return { ok: true, result: obs }
    }

    case 'local_reason': {
      let availability = await probeLocalModel();
      if (availability !== 'available') {
        return { ok: false, error: 'Nano model not available (status: ' + availability + ')' };
      }
      
      const { observation, plan } = args;
      if (!observation) return { ok: false, error: 'No observation provided' };
      
      try {
        let textPart = `PLAN: ${plan}\n\n`;
        if (observation.interactive_elements) {
          textPart += `ELEMENTS:\n`;
          for (const el of observation.interactive_elements.slice(0, 45)) {
            textPart += `[${el.eid}] ${el.role}`;
            if (el.name) textPart += ` "${el.name}"`;
            textPart += `\n`;
          }
        }
        
        // Define ActionProposal JSON schema
        const schema = {
          "type": "object",
          "properties": {
            "action": {"type": "string"},
            "target": {
              "type": "object",
              "properties": {
                "element_id": {"type": ["string", "null"]},
                "tab_id": {"type": ["integer", "null"]}
              }
            },
            "params": {
              "type": "object",
              "properties": {
                "url": {"type": ["string", "null"]},
                "text": {"type": ["string", "null"]},
                "summary": {"type": ["string", "null"]},
                "error": {"type": ["string", "null"]},
                "expected": {
                  "type": ["object", "null"],
                  "properties": {
                    "element_gone": {"type": ["string", "null"]},
                    "element_appears": {"type": ["string", "null"]}
                  }
                },
                "purpose": {"type": ["string", "null"]}
              }
            },
            "reason": {"type": "string"},
            "confidence": {"type": "number"}
          },
          "required": ["action"]
        };
        
        const lm = globalThis.LanguageModel || (globalThis.ai && globalThis.ai.languageModel);
        const session = await lm.create({
          expectedInputs: [{ type: 'image' }, { type: 'text', languages: ['en'] }],
          expectedOutputs: [{ type: 'text', languages: ['en'] }]
        });

        const started = performance.now();
        const content = [{ type: 'text', value: textPart }];
        if (observation.screenshot) {
          content.push({ type: 'image', value: dataUrlToBlob('data:image/jpeg;base64,' + observation.screenshot) });
        }
        let resultJson;
        try {
          resultJson = JSON.parse(await session.prompt([{ role: 'user', content }], { responseConstraint: schema }));
        } finally {
          session.destroy();
        }

        const elapsed = Math.round(performance.now() - started);
        return { 
          ok: true, 
          result: { 
            proposal: resultJson,
            source: 'local-nano',
            ms: elapsed
          } 
        };
      } catch (e) {
        return { ok: false, error: 'Local reasoner failed: ' + e.message };
      }
    }
    
    case 'capture_any': {
      // A picture of a page an extension is not allowed to read.
      //
      // chrome://, the Web Store and Chrome's own PDF viewer are closed to
      // content scripts by the browser itself, so there is no DOM to walk and
      // no amount of retrying opens one. Capturing the pixels is the only way
      // left -- and it is exactly what a person looking at the same screen
      // would go on.
      //
      // Masking is best-effort here and USUALLY IMPOSSIBLE: locating sensitive
      // text needs the content script that this page will not run. The reply
      // says which happened, so nobody is told a page was redacted when it was
      // not.
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
      const tab = args.tab_id != null ? await chrome.tabs.get(args.tab_id) : active
      if (!tab) return { ok: false, error: 'there is no active tab to capture' }

      let boxes = []
      let viewport = null
      let masked = false
      if (isInjectable(tab.url)) {
        try {
          const r = await callContent(tab.id, {
            type: 'AGENT_OBSERVE',
            privacy_mode: args.privacy_mode || 'balanced',
            keep_terms: args.keep_terms || [],
            will_capture: true,
          })
          if (r && r.ok) {
            boxes = r.observation.sensitive_boxes || []
            viewport = r.observation.viewport
            masked = true
          }
        } catch (e) { /* no content script here; capture unmasked */ }
      }

      const shot = await captureRedacted(tab.id, boxes, viewport)
      if (!shot.ok) return { ok: false, error: shot.error }
      return {
        ok: true,
        result: {
          screenshot: shot.screenshot,
          url: tab.url || '',
          title: tab.title || '',
          masked: masked,
          masked_regions: boxes.length,
          mask_note: masked
            ? 'sensitive regions were located and blacked out before capture'
            : 'this page does not allow a content script, so no region could be '
              + 'located to black out; the capture is unredacted',
        },
      }
    }

    case 'fetch_document': {
      // The bytes come from the PAGE, not from here: a fetch in the service
      // worker would not carry the site's cookies, and a document behind a
      // login is the ordinary case, not the exception.
      const tabId = await resolveTabId(args.tab_id)
      const r = await callContent(tabId, {
        type: 'AGENT_FETCH_DOCUMENT',
        url: args.url || null,
      })
      if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'could not read the document' }
      return { ok: true, result: r }
    }

    case 'screenshot': {
      const tabId = await resolveTabId(args.tab_id)
      let boxes = args.sensitive_boxes
      let viewport = args.viewport
      if (!boxes) {
        const r = await callContent(tabId, { type: 'AGENT_OBSERVE', will_capture: true })
        if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'could not find what to redact' }
        boxes = r.observation.sensitive_boxes
        viewport = r.observation.viewport
      }
      const shot = await captureRedacted(tabId, boxes, viewport)
      if (!shot.ok) return { ok: false, error: shot.error }
      const { problem } = await verifyScreenshot(shot.screenshot)
      return problem ? { ok: false, error: problem + '; screenshot withheld' } : { ok: true, result: shot }
    }

    case 'navigate': {
      const tabId = await resolveTabId(args.tab_id)
      const url = args.url
      if (!url) return { ok: false, error: 'navigate requires params.url' }
      const before = (await chrome.tabs.get(tabId)).url
      await chrome.tabs.update(tabId, { url: url })
      const status = await waitForTabComplete(tabId, NAV_TIMEOUT_MS)
      const after = (await chrome.tabs.get(tabId)).url
      return { ok: true, result: { from: before, to: after, load: status, tab_id: tabId } }
    }

    case 'open_tab': {
      // Task start: work where the user already is. Reuse a tab already on that
      // site, else load the site in the user's own tab; a new tab is the last resort.
      if (args.reuse && args.url) {
        let origin = ''
        try { origin = new URL(args.url).origin } catch (e) { /* bad url: fall through */ }
        const [existing] = origin ? await chrome.tabs.query({ url: origin + '/*' }) : []
        if (existing) {
          await chrome.tabs.update(existing.id, { active: true })
          await chrome.windows.update(existing.windowId, { focused: true })
          await rememberCurrentTab(existing.id)
          return { ok: true, result: { tab_id: existing.id, url: existing.url, reused: true, agent_owned: false } }
        }
        if (currentTabId != null) {
          await chrome.tabs.update(currentTabId, { url: args.url, active: true })
          const status = await waitForTabComplete(currentTabId, NAV_TIMEOUT_MS)
          const fresh = await chrome.tabs.get(currentTabId)
          return { ok: true, result: { tab_id: fresh.id, url: fresh.url, load: status, in_user_tab: true, agent_owned: false } }
        }
      }
      const tab = await chrome.tabs.create({ url: args.url || 'about:blank', active: true })
      agentOwnedTabs.add(tab.id)
      await rememberCurrentTab(tab.id)
      const status = await waitForTabComplete(tab.id, NAV_TIMEOUT_MS)
      const fresh = await chrome.tabs.get(tab.id)
      return { ok: true, result: { tab_id: tab.id, url: fresh.url, load: status, agent_owned: true } }
    }

    case 'switch_tab': {
      const tabId = args.tab_id
      if (tabId == null) return { ok: false, error: 'switch_tab requires target.tab_id' }
      const tab = await chrome.tabs.get(tabId)
      await chrome.tabs.update(tabId, { active: true })
      await chrome.windows.update(tab.windowId, { focused: true })
      await rememberCurrentTab(tabId)
      return { ok: true, result: { tab_id: tabId, url: tab.url } }
    }

    case 'close_tab': {
      const tabId = args.tab_id
      if (tabId == null) return { ok: false, error: 'close_tab requires target.tab_id' }
      if (!agentOwnedTabs.has(tabId)) {
        return { ok: false, error: 'refusing to close a tab the agent did not open (tab ' + tabId + ')' }
      }
      await chrome.tabs.remove(tabId)
      agentOwnedTabs.delete(tabId)
      if (currentTabId === tabId) currentTabId = null
      return { ok: true, result: { closed: tabId } }
    }

    case 'back':
    case 'forward': {
      const tabId = await resolveTabId(args.tab_id)
      const before = (await chrome.tabs.get(tabId)).url
      if (op === 'back') await chrome.tabs.goBack(tabId)
      else await chrome.tabs.goForward(tabId)
      await waitForTabComplete(tabId, 8000)
      const after = (await chrome.tabs.get(tabId)).url
      return { ok: true, result: { from: before, to: after } }
    }

    case 'handle_dialog': {
      const tabId = await resolveTabId(args.tab_id)
      return handleJsDialog(tabId, args.accept)
    }

    case 'reload': {
      const tabId = await resolveTabId(args.tab_id)
      await chrome.tabs.reload(tabId)
      const status = await waitForTabComplete(tabId, NAV_TIMEOUT_MS)
      return { ok: true, result: { reloaded: true, load: status } }
    }

    case 'download': {
      const url = args.url
      if (!url) return { ok: false, error: 'download requires params.url' }
      const id = await chrome.downloads.download({ url: url })
      const done = await waitForDownload(id, 120000)
      return done.state === 'complete'
        ? { ok: true, result: { download_id: id, path: done.filename, bytes: done.fileSize, url: url } }
        : { ok: false, error: 'download did not complete: ' + (done.error || done.state) }
    }

    case 'list_downloads': {
      const query = { orderBy: ['-startTime'], limit: 20, state: 'complete' }
      if (args.filename_contains) query.filenameRegex = escapeRegex(args.filename_contains)
      const items = await chrome.downloads.search(query)
      return {
        ok: true,
        result: {
          downloads: items.map((d) => ({
            id: d.id, path: d.filename, bytes: d.fileSize,
            mime: d.mime, finished: d.endTime, source: (d.url || '').slice(0, 160),
          })),
        },
      }
    }

    case 'upload_file': {
      // A file input cannot be populated from page script -- the browser will
      // not let untrusted code hand a site a file off the user's disk. The
      // legitimate route is CDP's DOM.setFileInputFiles, which is exactly what
      // a human picking the file in the dialog would produce.
      const tabId = await resolveTabId(args.tab_id)
      const eid = args.element_id
      const filePath = args.file_path
      if (!eid) return { ok: false, error: 'upload_file requires target.element_id (the file input)' }
      if (!filePath) return { ok: false, error: 'upload_file requires params.file_path' }
      return uploadFile(tabId, eid, filePath)
    }

    case 'act': {
      const action = args.action || {}
      const verb = action.action
      if (PAGE_VERBS.indexOf(verb) === -1) {
        return { ok: false, error: 'not a page verb: ' + verb }
      }
      const tabId = await resolveTabId(action.target && action.target.tab_id)

      let r
      try {
        r = await callContent(tabId, { type: 'AGENT_EXECUTE', action: action })
      } catch (e) {
        const msg = String((e && e.message) || e)
        // A successful click is often indistinguishable from a failed one at
        // this layer: the click starts a navigation, Chrome tears the old
        // document down (or parks it in the back/forward cache), and the reply
        // never arrives. Reporting that as a failure makes the agent retry an
        // action it already performed -- which is how you get an agent
        // bouncing between two pages forever.
        //
        // So for verbs that can navigate, say honestly that the action went out
        // and the outcome is unknown. The verifier settles it from the next
        // real observation, which is the only trustworthy source anyway.
        if (NAVIGATION_RACE.test(msg) && CAN_NAVIGATE.indexOf(verb) !== -1) {
          await Promise.race([
            waitForTabComplete(tabId, 6000),
            new Promise((res) => setTimeout(res, 1500)),
          ])
          let landedOn = ''
          try { landedOn = (await chrome.tabs.get(tabId)).url } catch (e2) { /* gone */ }
          return {
            ok: true,
            result: {
              dispatched: true,
              outcome: 'unknown-navigation-raced-the-reply',
              detail: 'the page navigated before the content script could answer',
              landed_on: landedOn,
              channel_error: msg,
            },
          }
        }
        throw e
      }

      if (!r) return { ok: false, error: 'no response from content script' }
      // A click may start a navigation; give it a moment to settle.
      if (CAN_NAVIGATE.indexOf(verb) !== -1) {
        // Resolve as soon as the load finishes; only fall back to a short
        // fixed wait when the click started no navigation at all.
        await Promise.race([
          waitForTabComplete(tabId, 4000),
          new Promise((res) => setTimeout(res, 450)),
        ])
      }
      return r
    }

    default:
      return { ok: false, error: 'unknown bridge op: ' + op }
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => { connect() })
chrome.runtime.onStartup.addListener(() => { connect() })
chrome.tabs.onRemoved.addListener((tabId) => {
  agentOwnedTabs.delete(tabId)
  debuggerAttached.delete(tabId)
  if (currentTabId === tabId) currentTabId = null
})

// Popup / options can ask for status or point us at a different server.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false
  if (message.type === 'AGENT_STATUS') {
    Promise.all([getSessionId(), getAuthToken()]).then(([sid, authToken]) => {
      // Also say WHICH page the agent would work on right now. The popup shows
      // this before you type, because "there is no page to read" is something
      // you need to know while writing the command -- not thirty seconds later
      // when a plan has already been made and thrown away.
      peekTargetTab().then((tab) => sendResponse({
        connected: connected, session_id: sid, auth_token: authToken,
        current_tab: currentTabId, sw_build: AGENT_SW_BUILD,
        target_url: tab ? (tab.url || '') : '',
        target_title: tab ? (tab.title || '') : '',
      })).catch(() => sendResponse({
        connected: connected, session_id: sid, auth_token: authToken,
        current_tab: currentTabId, sw_build: AGENT_SW_BUILD,
        target_url: '', target_title: '',
      }))
    })
    return true
  }
  if (message.type === 'AGENT_SCAN_FACES') {
    scanFacesBytes(message.src, message.rotation)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }))
    return true
  }
  if (message.type === 'AGENT_SCAN_IMAGE') {
    scanImageForPii(_sender.tab, message.rect, message.viewport, message.src)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }))
    return true
  }
  if (message.type === 'AGENT_SET_SERVER') {
    chrome.storage.local.set({ agentServerUrl: message.url }).then(() => {
      if (ws) try { ws.close() } catch (e) { /* ignore */ }
      connect()
      sendResponse({ ok: true })
    })
    return true
  }
  if (message.type === 'AGENT_RECONNECT') {
    if (ws) try { ws.close() } catch (e) { /* ignore */ }
    connect()
    sendResponse({ ok: true })
    return true
  }
  return false
})

connect()
console.log('[agent] service worker booted')
