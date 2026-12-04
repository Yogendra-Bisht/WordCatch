import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

// pdf_viewer.mjs expects globalThis.pdfjsLib at module evaluation time
globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

// Supersample canvas backing buffer to at least integer 2x so small newspaper/e-paper fonts render razor-sharp
if (pdfjsLib.OutputScale) {
  Object.defineProperty(pdfjsLib.OutputScale, 'pixelRatio', {
    get() {
      const dpr = globalThis.devicePixelRatio || 1;
      return Math.min(Math.max(Math.ceil(dpr), 2), 3);
    },
    configurable: true,
  });
}

const THEME_KEY     = 'wc_pdf_theme';
const BOOKMARKS_KEY = 'wc_pdf_bookmarks';
const LAST_PAGE_KEY = 'wc_pdf_last_page';

const ZOOM_STEPS = [0.35, 0.5, 0.67, 0.75, 0.85, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];
const MIN_SCALE = 0.35;
const MAX_SCALE = 3.5;

// ── DOM Elements ──────────────────────────────────────────────────────────────
const stageEl          = document.getElementById('stage');
const viewerContainer  = document.getElementById('viewerContainer');
const viewerEl         = document.getElementById('viewer');
const welcomeOverlay   = document.getElementById('welcome-overlay');
const statusOverlay    = document.getElementById('status-overlay');
const statusSpinner    = document.getElementById('status-spinner');
const statusTitle      = document.getElementById('status-title');
const statusMessage    = document.getElementById('status-message');
const statusActions    = document.getElementById('status-actions');
const errNativeBtn     = document.getElementById('err-native-btn');
const errFileBtn       = document.getElementById('err-file-btn');

const btnSidebar       = document.getElementById('btn-sidebar');
const sidebarEl        = document.getElementById('sidebar');
const btnOpenFile      = document.getElementById('btn-open-file');
const welcomeOpenBtn   = document.getElementById('welcome-open-btn');
const fileInput        = document.getElementById('file-input');
const fileAccessBanner = document.getElementById('file-access-banner');
const btnOpenExtSet    = document.getElementById('btn-open-ext-settings');

const btnPrev          = document.getElementById('btn-prev');
const btnNext          = document.getElementById('btn-next');
const pageNumInput     = document.getElementById('page-num');
const pageCountEl      = document.getElementById('page-count');

const btnZoomOut       = document.getElementById('btn-zoom-out');
const btnZoomIn        = document.getElementById('btn-zoom-in');
const btnZoomMenu      = document.getElementById('btn-zoom-menu');
const zoomLabel        = document.getElementById('zoom-label');
const zoomPopover      = document.getElementById('zoom-popover');
const zoomSlider       = document.getElementById('zoom-slider');
const zpValue          = document.getElementById('zp-value');
const zpReset          = document.getElementById('zp-reset');
const zoomToast        = document.getElementById('zoom-toast');

const btnFind          = document.getElementById('btn-find');
const btnSpread        = document.getElementById('btn-spread');
const btnRotate        = document.getElementById('btn-rotate');
const themeBtns        = document.querySelectorAll('.wc-theme-btn');
const btnBookmark      = document.getElementById('btn-bookmark');
const btnLinks         = document.getElementById('btn-links');
const btnDownload      = document.getElementById('btn-download');
const btnPrint         = document.getElementById('btn-print');
const btnNative        = document.getElementById('btn-native');

const noTextBanner     = document.getElementById('no-text-banner');
const btnOpenQuick     = document.getElementById('btn-open-quick-lookup');
const btnDismissNotice = document.getElementById('btn-dismiss-notice');
const selLookupPill    = document.getElementById('sel-lookup-pill');

const floatingHud      = document.getElementById('floating-hud');
const hudPage          = document.getElementById('hud-page');
const hudZoomOut       = document.getElementById('hud-zoom-out');
const hudZoomReset     = document.getElementById('hud-zoom-reset');
const hudZoomIn        = document.getElementById('hud-zoom-in');
const hudFitWidth      = document.getElementById('hud-fit-width');
const hudTop           = document.getElementById('hud-top');
const readProgress     = document.getElementById('read-progress');

const docTitleEl       = document.getElementById('doc-title');
const toggleAutoPdf    = document.getElementById('toggle-auto-pdf');
const liveStatus       = document.getElementById('live-status');

const findBar          = document.getElementById('find-bar');
const findInput        = document.getElementById('find-input');
const findCount        = document.getElementById('find-count');
const findPrev         = document.getElementById('find-prev');
const findNext         = document.getElementById('find-next');
const findHighlight    = document.getElementById('find-highlight');
const findCase         = document.getElementById('find-case');
const findClose        = document.getElementById('find-close');

const outlineList      = document.getElementById('outline-list');
const bookmarksList    = document.getElementById('bookmarks-list');
const btnAddBookmark   = document.getElementById('btn-add-bookmark');
const bmCurrentPageEl  = document.getElementById('bm-current-page');

const quickLookupForm  = document.getElementById('quick-lookup-form');
const quickWordInput   = document.getElementById('quick-word-input');
const quickLookupRes   = document.getElementById('quick-lookup-result');

// ── Viewer State ──────────────────────────────────────────────────────────────
let pdfjsViewer = null;
let eventBus = null;
let linkService = null;
let findController = null;
let pdfViewer = null;
let currentDoc = null;
let currentSourceUrl = '';
let currentDocKey = '';
let currentDisplayName = '';
let currentLocalBytes = null;
let currentScaleMode = '1'; // preset string or numeric scale
let noticeDismissedForDoc = false;
const renderedPagesHasText = new Map();
let zoomToastTimer = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

function announce(msg) {
  liveStatus.textContent = msg;
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseSourceFromLocation() {
  const hash = window.location.hash || '';
  if (hash.startsWith('#wc_url=')) {
    return hash.slice('#wc_url='.length);
  }
  const params = new URLSearchParams(window.location.search);
  return params.get('file') || '';
}

function extractInitialPage(url) {
  const match = url.match(/#(?:.*&)?page=(\d+)/i);
  return match ? Math.max(1, parseInt(match[1], 10)) : null;
}

function getFileNameFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    return decodeURIComponent(seg || u.hostname || 'document.pdf');
  } catch {
    return 'document.pdf';
  }
}

function buildNativeBypassUrl(url) {
  if (!url) return '';
  const [base, hashPart] = url.split('#');
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}wc_native=1${hashPart ? `#${hashPart}` : ''}`;
}

function getDateKey() {
  const d = new Date();
  const yr  = d.getFullYear();
  const mo  = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${yr}-${mo}-${day}`;
}

function setDisabled(el, disabled) {
  el.setAttribute('aria-disabled', disabled ? 'true' : 'false');
}

function isDisabled(el) {
  return el.getAttribute('aria-disabled') === 'true';
}

// ── Overlays & Progress ───────────────────────────────────────────────────────

function showWelcome() {
  statusOverlay.classList.add('hidden');
  floatingHud.classList.add('hidden');
  welcomeOverlay.classList.remove('hidden');
}

function showLoading(title, msg) {
  welcomeOverlay.classList.add('hidden');
  floatingHud.classList.add('hidden');
  statusOverlay.classList.remove('hidden');
  statusSpinner.classList.remove('hidden');
  statusActions.classList.add('hidden');
  statusTitle.textContent = title;
  statusMessage.textContent = msg;
}

function showError(title, msg, allowNative) {
  welcomeOverlay.classList.add('hidden');
  floatingHud.classList.add('hidden');
  statusOverlay.classList.remove('hidden');
  statusSpinner.classList.add('hidden');
  statusActions.classList.remove('hidden');
  errNativeBtn.classList.toggle('hidden', !allowNative);
  statusTitle.textContent = title;
  statusMessage.textContent = msg;
}

function hideOverlays() {
  welcomeOverlay.classList.add('hidden');
  statusOverlay.classList.add('hidden');
  floatingHud.classList.remove('hidden');
}

function updateReadingProgress() {
  if (!currentDoc) {
    readProgress.style.width = '0%';
    return;
  }
  const maxScroll = viewerContainer.scrollHeight - viewerContainer.clientHeight;
  if (maxScroll > 10) {
    const pct = Math.min(100, Math.max(0, (viewerContainer.scrollTop / maxScroll) * 100));
    readProgress.style.width = `${pct.toFixed(1)}%`;
  } else if (pdfViewer) {
    const pct = (pdfViewer.currentPageNumber / currentDoc.numPages) * 100;
    readProgress.style.width = `${pct.toFixed(1)}%`;
  }
}

// ── Zoom UI & Popover ─────────────────────────────────────────────────────────

function syncZoomDisplay(scale, scaleValue) {
  const pct = Math.round((scale || 1) * 100);
  const label = `${pct}%`;
  zoomLabel.textContent = label;
  zpValue.textContent = label;
  hudZoomReset.textContent = label;
  zoomSlider.value = String(Math.min(300, Math.max(35, pct)));

  if (scaleValue) currentScaleMode = String(scaleValue);
  else currentScaleMode = String(Number((scale || 1).toFixed(2)));

  zoomPopover.querySelectorAll('.wc-zp-btn').forEach((btn) => {
    const val = btn.dataset.zoom;
    const isPresetMatch = val === currentScaleMode || (!Number.isNaN(Number(val)) && Math.abs(Number(val) - (scale || 1)) < 0.006 && !['page-width', 'page-fit', 'auto'].includes(currentScaleMode));
    btn.classList.toggle('active', isPresetMatch);
  });

  const isFitWidth = currentScaleMode === 'page-width';
  hudFitWidth.classList.toggle('active', isFitWidth);
  hudFitWidth.setAttribute('aria-pressed', isFitWidth ? 'true' : 'false');
}

function showZoomToast(scale) {
  const pct = Math.round((scale || 1) * 100);
  zoomToast.textContent = `${pct}%`;
  zoomToast.classList.remove('hidden');
  clearTimeout(zoomToastTimer);
  zoomToastTimer = setTimeout(() => {
    zoomToast.classList.add('hidden');
  }, 1100);
}

function openZoomPopover() {
  const rect = btnZoomMenu.getBoundingClientRect();
  zoomPopover.style.top = `${rect.bottom + 8}px`;
  zoomPopover.style.left = `${Math.max(8, Math.min(window.innerWidth - 260, rect.left + rect.width / 2 - 124))}px`;
  zoomPopover.classList.remove('hidden');
  btnZoomMenu.setAttribute('aria-expanded', 'true');
}

function closeZoomPopover() {
  if (zoomPopover.classList.contains('hidden')) return;
  zoomPopover.classList.add('hidden');
  btnZoomMenu.setAttribute('aria-expanded', 'false');
}

function setPdfZoomValue(val, showToastFlag = false) {
  if (!pdfViewer || !currentDoc) return;
  currentScaleMode = String(val);
  pdfViewer.currentScaleValue = String(val);
  if (showToastFlag) showZoomToast(pdfViewer.currentScale);
}

function setPdfScaleExact(targetScale, showToastFlag = true) {
  if (!pdfViewer || !currentDoc) return;
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, targetScale));
  currentScaleMode = String(Number(clamped.toFixed(2)));
  pdfViewer.currentScale = clamped;
  if (showToastFlag) showZoomToast(clamped);
}

function zoomByStep(dir) {
  if (!pdfViewer || !currentDoc) return;
  const cur = pdfViewer.currentScale;
  const next = dir > 0
    ? (ZOOM_STEPS.find((s) => s > cur + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1])
    : ([...ZOOM_STEPS].reverse().find((s) => s < cur - 0.01) ?? ZOOM_STEPS[0]);
  setPdfScaleExact(next, true);
}

// ── Theme & Settings ──────────────────────────────────────────────────────────

async function loadInitialSettings() {
  try {
    const stored = await chrome.storage.local.get(THEME_KEY);
    const theme = stored[THEME_KEY] || 'light';
    applyPaperTheme(theme, false);

    const res = await chrome.runtime.sendMessage({ type: 'GET_PDF_SETTINGS' });
    if (res?.ok) {
      toggleAutoPdf.checked = res.data.autoPdf;
      if (!res.data.fileAccessAllowed) {
        fileAccessBanner.classList.remove('hidden');
      }
    }
  } catch (e) {
    console.warn('[WordCatch Viewer] Settings load warning:', e);
  }
}

function applyPaperTheme(theme, persist = true) {
  const valid = ['light', 'sepia', 'night'].includes(theme) ? theme : 'light';
  document.body.setAttribute('data-paper-theme', valid);
  themeBtns.forEach((btn) => {
    const active = btn.dataset.theme === valid;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  if (persist) {
    chrome.storage.local.set({ [THEME_KEY]: valid }).catch(() => {});
  }
}

// ── Bookmarks & Last-Read Page ────────────────────────────────────────────────

async function getAllBookmarks() {
  const data = await chrome.storage.local.get(BOOKMARKS_KEY);
  return data[BOOKMARKS_KEY] || {};
}

async function getDocBookmarks() {
  if (!currentDocKey) return [];
  const all = await getAllBookmarks();
  return all[currentDocKey] || [];
}

async function saveDocBookmarks(list) {
  if (!currentDocKey) return;
  const all = await getAllBookmarks();
  all[currentDocKey] = list;
  await chrome.storage.local.set({ [BOOKMARKS_KEY]: all });
}

async function renderBookmarks() {
  const list = await getDocBookmarks();
  const currentPage = pdfViewer?.currentPageNumber || 1;
  bmCurrentPageEl.textContent = String(currentPage);

  const isBookmarked = list.some((b) => b.page === currentPage);
  btnBookmark.setAttribute('aria-pressed', isBookmarked ? 'true' : 'false');

  if (list.length === 0) {
    bookmarksList.innerHTML = '<div class="wc-sidebar-empty">No bookmarks for this PDF yet.</div>';
    return;
  }

  bookmarksList.innerHTML = list
    .sort((a, b) => a.page - b.page)
    .map((b) => `
      <div class="wc-bm-item">
        <button type="button" class="wc-bm-jump" data-page="${b.page}">Page ${b.page}</button>
        <button type="button" class="wc-bm-del" data-page="${b.page}" title="Remove bookmark" aria-label="Remove bookmark for page ${b.page}">✕</button>
      </div>
    `).join('');

  bookmarksList.querySelectorAll('.wc-bm-jump').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = Number(btn.dataset.page);
      if (pdfViewer && p >= 1) pdfViewer.currentPageNumber = p;
    });
  });

  bookmarksList.querySelectorAll('.wc-bm-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = Number(btn.dataset.page);
      const next = (await getDocBookmarks()).filter((b) => b.page !== p);
      await saveDocBookmarks(next);
      renderBookmarks();
    });
  });
}

async function toggleBookmarkOnCurrentPage() {
  if (!currentDoc || !pdfViewer) return;
  const page = pdfViewer.currentPageNumber;
  const list = await getDocBookmarks();
  const exists = list.some((b) => b.page === page);
  const next = exists ? list.filter((b) => b.page !== page) : [...list, { page, addedAt: Date.now() }];
  await saveDocBookmarks(next);
  await renderBookmarks();
  announce(exists ? `Removed bookmark on page ${page}` : `Bookmarked page ${page}`);
}

async function saveLastPage(page) {
  if (!currentDocKey || !page) return;
  try {
    const data = await chrome.storage.local.get(LAST_PAGE_KEY);
    const map = data[LAST_PAGE_KEY] || {};
    map[currentDocKey] = page;
    const keys = Object.keys(map);
    if (keys.length > 60) delete map[keys[0]];
    await chrome.storage.local.set({ [LAST_PAGE_KEY]: map });
  } catch { /* ignore */ }
}

async function getLastPage(docKey) {
  if (!docKey) return null;
  try {
    const data = await chrome.storage.local.get(LAST_PAGE_KEY);
    return data[LAST_PAGE_KEY]?.[docKey] || null;
  } catch {
    return null;
  }
}

// ── Outline (Table of Contents) ───────────────────────────────────────────────

async function renderOutline(pdfDocument) {
  try {
    const outline = await pdfDocument.getOutline();
    if (!outline || outline.length === 0) {
      outlineList.innerHTML = '<div class="wc-sidebar-empty">No table of contents available.</div>';
      return;
    }

    outlineList.innerHTML = '';
    const appendItems = (items, depth) => {
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wc-outline-item';
        btn.style.paddingLeft = `${8 + depth * 14}px`;
        btn.textContent = item.title || 'Untitled section';
        btn.addEventListener('click', () => {
          if (item.dest) {
            linkService.goToDestination(item.dest);
          } else if (item.url) {
            window.open(item.url, '_blank', 'noopener');
          }
        });
        outlineList.appendChild(btn);
        if (item.items?.length) appendItems(item.items, depth + 1);
      }
    };
    appendItems(outline, 0);
  } catch {
    outlineList.innerHTML = '<div class="wc-sidebar-empty">Could not load table of contents.</div>';
  }
}

// ── Load PDF Document ─────────────────────────────────────────────────────────

function updatePageButtons() {
  if (!currentDoc || !pdfViewer) {
    setDisabled(btnPrev, true);
    setDisabled(btnNext, true);
    hudPage.textContent = '— / —';
    return;
  }
  const page = pdfViewer.currentPageNumber;
  const total = currentDoc.numPages;
  pageNumInput.value = String(page);
  pageCountEl.textContent = String(total);
  hudPage.textContent = `${page} / ${total}`;
  setDisabled(btnPrev, page <= 1);
  setDisabled(btnNext, page >= total);
  bmCurrentPageEl.textContent = String(page);
}

async function openPdf({ url = '', data = null, displayName = '' }) {
  currentSourceUrl = url;
  currentLocalBytes = data;
  currentDisplayName = displayName || (url ? getFileNameFromUrl(url) : 'Local PDF');
  currentDocKey = url ? url.split('#')[0] : `local:${currentDisplayName}`;

  // Tell content-script.js the real URL so saved words link back to the actual PDF
  window.__WORDCATCH_SOURCE_URL__ = url || '';

  docTitleEl.textContent = currentDisplayName;
  docTitleEl.title = url || currentDisplayName;
  document.title = `${currentDisplayName} — WordCatch PDF Reader`;
  btnNative.classList.toggle('hidden', !url);

  noticeDismissedForDoc = false;
  renderedPagesHasText.clear();
  noTextBanner.classList.add('hidden');
  selLookupPill.classList.add('hidden');
  showLoading('Loading PDF…', `Rendering "${currentDisplayName}" with selectable text layer…`);

  if (currentDoc) {
    await currentDoc.destroy();
    currentDoc = null;
  }

  const docParams = {
    cMapUrl: chrome.runtime.getURL('vendor/pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: chrome.runtime.getURL('vendor/pdfjs/standard_fonts/'),
    iccUrl: chrome.runtime.getURL('vendor/pdfjs/iccs/'),
    wasmUrl: chrome.runtime.getURL('vendor/pdfjs/wasm/'),
    useSystemFonts: true,
    disableFontFace: false,
    enableHWA: true,
    disableWorkerRendering: true,
    enableXfa: true,
  };

  if (data) {
    docParams.data = data;
  } else {
    docParams.url = url;
  }

  try {
    const loadingTask = pdfjsLib.getDocument(docParams);
    const pdfDocument = await loadingTask.promise;
    currentDoc = pdfDocument;

    pdfViewer.setDocument(pdfDocument);
    linkService.setDocument(pdfDocument, null);
    findController.setDocument(pdfDocument);

    pageNumInput.max = String(pdfDocument.numPages);
    pageCountEl.textContent = String(pdfDocument.numPages);
    setDisabled(btnSpread, pdfDocument.numPages < 2);
    updatePageButtons();
    hideOverlays();

    renderOutline(pdfDocument);
    await renderBookmarks();

    const explicitPage = url ? extractInitialPage(url) : null;
    const savedPage = explicitPage ?? (await getLastPage(currentDocKey));

    eventBus.on('pagesinit', () => {
      pdfViewer.currentScaleValue = 'page-width';
      syncZoomDisplay(pdfViewer.currentScale, 'page-width');
      if (savedPage && savedPage >= 1 && savedPage <= pdfDocument.numPages) {
        pdfViewer.currentPageNumber = savedPage;
      }
      updatePageButtons();
      renderBookmarks();
      updateReadingProgress();
    }, { once: true });
  } catch (err) {
    console.error('[WordCatch Viewer] Failed to load PDF:', err);
    const isFileUrl = url.startsWith('file://');
    const detail = isFileUrl
      ? 'Edge blocks local file:// access unless "Allow access to file URLs" is enabled in Extension Details — or you can pick the file directly below.'
      : (err?.message || 'Unable to load this PDF inside the extension viewer.');
    showError('Could not open PDF here', detail, Boolean(url));
  }
}

// ── Find in PDF ───────────────────────────────────────────────────────────────

function dispatchFind(type = '') {
  if (!eventBus || !currentDoc) return;
  const query = findInput.value;
  eventBus.dispatch('find', {
    source: window,
    type,
    query,
    caseSensitive: findCase.checked,
    entireWord: false,
    highlightAll: findHighlight.checked,
    findPrevious: false,
  });
}

function openFindBar() {
  findBar.classList.remove('hidden');
  btnFind.setAttribute('aria-pressed', 'true');
  findInput.focus();
  findInput.select();
}

function closeFindBar() {
  findBar.classList.add('hidden');
  btnFind.setAttribute('aria-pressed', 'false');
  findCount.textContent = '';
  eventBus?.dispatch('findbarclose', { source: window });
}

// ── Quick Lookup in Sidebar ───────────────────────────────────────────────────

async function runQuickLookup(word) {
  const clean = word.trim().replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
  if (!clean) return;
  quickLookupRes.innerHTML = '<span style="color:var(--muted)">Looking up…</span>';

  const res = await chrome.runtime.sendMessage({
    type: 'LOOKUP',
    word: clean,
    sentence: '',
    url: currentSourceUrl,
  });

  if (!res?.ok) {
    const msg = res?.error?.code === 'NO_TOKEN'
      ? 'Please sign in via the WordCatch popup first.'
      : (res?.error?.message ?? 'Lookup failed.');
    quickLookupRes.innerHTML = `<div class="wc-qr-err">${escHtml(msg)}</div>`;
    return;
  }

  const { found, meanings, wordId } = res.data;
  if (!found || !meanings?.length) {
    quickLookupRes.innerHTML = `<div class="wc-qr-word">${escHtml(clean)}</div><div class="wc-qr-err">No definition found.</div>`;
    return;
  }

  const m = meanings[0];
  const d = m.definitions?.[0];
  quickLookupRes.innerHTML = `
    <div class="wc-qr-word">${escHtml(clean)}</div>
    <div class="wc-qr-pos">${escHtml(m.partOfSpeech)}</div>
    <div class="wc-qr-def">${escHtml(d?.definition ?? '')}</div>
    ${d?.example ? `<div class="wc-qr-ex">"${escHtml(d.example)}"</div>` : ''}
    <button type="button" id="qr-save-btn" class="wc-btn-primary">Save to vocab</button>
    <div id="qr-save-status"></div>
  `;

  const saveBtn = document.getElementById('qr-save-btn');
  const saveStatus = document.getElementById('qr-save-status');
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    const saveRes = await chrome.runtime.sendMessage({
      type: 'SAVE',
      word: clean,
      wordId,
      capturedForm: clean,
      sentence: '',
      url: currentSourceUrl,
      dateKey: getDateKey(),
    });
    if (saveRes?.ok) {
      saveBtn.textContent = '✓ Saved';
      saveStatus.className = 'wc-qr-ok';
      saveStatus.textContent = 'Added to today\'s vocab!';
    } else {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Retry save';
      saveStatus.className = 'wc-qr-err';
      saveStatus.textContent = saveRes?.error?.message ?? 'Save failed.';
    }
  });
}

// ── Wire Toolbar & Events ─────────────────────────────────────────────────────

function wireControls() {
  // Sidebar toggle & tabs
  btnSidebar.addEventListener('click', () => {
    const isHidden = sidebarEl.classList.toggle('hidden');
    btnSidebar.setAttribute('aria-pressed', !isHidden ? 'true' : 'false');
    if (pdfViewer && currentScaleMode === 'page-width') {
      pdfViewer.currentScaleValue = 'page-width';
    }
  });

  document.querySelectorAll('.wc-stab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.wc-stab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.wc-stab-panel').forEach((p) => {
        p.classList.toggle('hidden', p.id !== `stab-${tab.dataset.stab}`);
      });
    });
  });

  // File picker & Drag/drop
  const triggerFilePicker = () => fileInput.click();
  btnOpenFile.addEventListener('click', triggerFilePicker);
  welcomeOpenBtn.addEventListener('click', triggerFilePicker);
  errFileBtn.addEventListener('click', triggerFilePicker);

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    openPdf({ data: buf, displayName: file.name });
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((ev) => {
    stageEl.addEventListener(ev, (e) => {
      e.preventDefault();
      stageEl.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    stageEl.addEventListener(ev, (e) => {
      e.preventDefault();
      stageEl.classList.remove('drag-over');
    });
  });
  stageEl.addEventListener('drop', async (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      return;
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    openPdf({ data: buf, displayName: file.name });
  });

  btnOpenExtSet.addEventListener('click', () => {
    chrome.tabs.create({ url: `edge://extensions/?id=${chrome.runtime.id}` });
  });

  // Page navigation (spread-aware via PDFViewer.previousPage/nextPage)
  btnPrev.addEventListener('click', () => {
    if (!isDisabled(btnPrev) && pdfViewer) pdfViewer.previousPage();
  });
  btnNext.addEventListener('click', () => {
    if (!isDisabled(btnNext) && pdfViewer) pdfViewer.nextPage();
  });
  pageNumInput.addEventListener('change', () => {
    if (!currentDoc || !pdfViewer) return;
    const val = Math.min(Math.max(1, parseInt(pageNumInput.value, 10) || 1), currentDoc.numPages);
    pdfViewer.currentPageNumber = val;
    pageNumInput.value = String(val);
  });

  // Zoom controls & Popover
  btnZoomIn.addEventListener('click', () => zoomByStep(1));
  btnZoomOut.addEventListener('click', () => zoomByStep(-1));
  hudZoomIn.addEventListener('click', () => zoomByStep(1));
  hudZoomOut.addEventListener('click', () => zoomByStep(-1));
  hudZoomReset.addEventListener('click', () => setPdfZoomValue('1', true));
  hudFitWidth.addEventListener('click', () => setPdfZoomValue('page-width', true));
  hudTop.addEventListener('click', () => viewerContainer.scrollTo({ top: 0, behavior: 'smooth' }));
  hudPage.addEventListener('click', () => {
    pageNumInput.focus();
    pageNumInput.select();
  });

  btnZoomMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    if (zoomPopover.classList.contains('hidden')) openZoomPopover();
    else closeZoomPopover();
  });

  zpReset.addEventListener('click', () => {
    setPdfZoomValue('1', false);
    closeZoomPopover();
  });

  zoomSlider.addEventListener('input', () => {
    const scale = Number(zoomSlider.value) / 100;
    zpValue.textContent = `${zoomSlider.value}%`;
    setPdfScaleExact(scale, false);
  });

  zoomPopover.querySelectorAll('.wc-zp-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setPdfZoomValue(btn.dataset.zoom, false);
      closeZoomPopover();
    });
  });

  document.addEventListener('click', (e) => {
    if (!zoomPopover.contains(e.target) && !btnZoomMenu.contains(e.target)) {
      closeZoomPopover();
    }
  });

  // Spread, Rotate, Paper Theme Pills, Bookmark, Links
  let scaleBeforeSpread = 'page-width';
  btnSpread.addEventListener('click', () => {
    if (!pdfViewer || !pdfjsViewer || isDisabled(btnSpread)) return;
    const enteringSpread = pdfViewer.spreadMode === pdfjsViewer.SpreadMode.NONE;
    if (enteringSpread) {
      scaleBeforeSpread = currentScaleMode || 'page-width';
      pdfViewer.spreadMode = pdfjsViewer.SpreadMode.ODD;
      setPdfZoomValue('page-width', true);
      btnSpread.setAttribute('aria-pressed', 'true');
      announce('Two-page spread view');
    } else {
      pdfViewer.spreadMode = pdfjsViewer.SpreadMode.NONE;
      setPdfZoomValue(scaleBeforeSpread || 'page-width', true);
      btnSpread.setAttribute('aria-pressed', 'false');
      announce('Single-page view');
    }
  });

  btnRotate.addEventListener('click', () => {
    if (!pdfViewer) return;
    pdfViewer.pagesRotation = (pdfViewer.pagesRotation + 90) % 360;
  });

  themeBtns.forEach((btn) => {
    btn.addEventListener('click', () => applyPaperTheme(btn.dataset.theme, true));
  });

  btnBookmark.addEventListener('click', toggleBookmarkOnCurrentPage);
  btnAddBookmark.addEventListener('click', toggleBookmarkOnCurrentPage);

  btnLinks.addEventListener('click', () => {
    const linksEnabled = !document.body.classList.toggle('wc-text-priority');
    btnLinks.setAttribute('aria-pressed', linksEnabled ? 'true' : 'false');
    announce(linksEnabled ? 'PDF links clickable' : 'Text selection priority enabled');
  });

  btnOpenQuick.addEventListener('click', () => {
    sidebarEl.classList.remove('hidden');
    btnSidebar.setAttribute('aria-pressed', 'true');
    document.querySelectorAll('.wc-stab').forEach((t) => {
      const active = t.dataset.stab === 'lookup';
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.wc-stab-panel').forEach((p) => {
      p.classList.toggle('hidden', p.id !== 'stab-lookup');
    });
    quickWordInput.focus();
  });

  btnDismissNotice.addEventListener('click', () => {
    noticeDismissedForDoc = true;
    noTextBanner.classList.add('hidden');
  });

  // Floating pill when user drag-selects a single word (helpful on kerned PDFs)
  let pendingPillDetail = null;
  let pillTimer = null;
  const hideSelPill = () => {
    clearTimeout(pillTimer);
    selLookupPill.classList.add('hidden');
    pendingPillDetail = null;
  };

  viewerContainer.addEventListener('dblclick', hideSelPill);

  viewerContainer.addEventListener('mouseup', (e) => {
    clearTimeout(pillTimer);
    if (e.detail >= 2) {
      hideSelPill();
      return;
    }
    pillTimer = setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        hideSelPill();
        return;
      }
      const raw = sel.toString().replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '').trim();
      if (!raw || /\s/.test(raw)) {
        hideSelPill();
        return;
      }
      const word = raw.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
      if (!word) {
        hideSelPill();
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideSelPill();
        return;
      }
      pendingPillDetail = { word, anchorRect: rect };
      selLookupPill.textContent = `Look up "${word}"`;
      selLookupPill.style.top  = `${Math.max(8, rect.top - 34)}px`;
      selLookupPill.style.left = `${Math.min(window.innerWidth - 180, Math.max(8, rect.left))}px`;
      selLookupPill.classList.remove('hidden');
    }, 180);
  });

  viewerContainer.addEventListener('scroll', () => {
    hideSelPill();
    updateReadingProgress();
  }, { passive: true });

  document.addEventListener('mousedown', (e) => {
    if (e.target !== selLookupPill) hideSelPill();
  });

  selLookupPill.addEventListener('click', () => {
    if (!pendingPillDetail) return;
    window.dispatchEvent(new CustomEvent('wordcatch:lookup', { detail: pendingPillDetail }));
    hideSelPill();
  });

  // Download, Print, Native Viewer
  btnDownload.addEventListener('click', () => {
    if (currentLocalBytes) {
      const blob = new Blob([currentLocalBytes], { type: 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = currentDisplayName || 'document.pdf';
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    } else if (currentSourceUrl) {
      const a = document.createElement('a');
      a.href = currentSourceUrl;
      a.download = currentDisplayName || 'document.pdf';
      a.click();
    }
  });

  btnPrint.addEventListener('click', () => window.print());

  const openNative = () => {
    if (!currentSourceUrl) return;
    window.location.href = buildNativeBypassUrl(currentSourceUrl);
  };
  btnNative.addEventListener('click', openNative);
  errNativeBtn.addEventListener('click', openNative);

  // Auto-open toggle
  toggleAutoPdf.addEventListener('change', async () => {
    await chrome.runtime.sendMessage({ type: 'SET_AUTO_PDF', enabled: toggleAutoPdf.checked });
    announce(toggleAutoPdf.checked ? 'Auto-open PDFs enabled' : 'Auto-open PDFs paused');
  });

  // Find bar events
  btnFind.addEventListener('click', () => {
    if (findBar.classList.contains('hidden')) openFindBar();
    else closeFindBar();
  });
  findClose.addEventListener('click', closeFindBar);
  findInput.addEventListener('input', () => dispatchFind(''));
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      eventBus?.dispatch('find', {
        source: window,
        type: 'again',
        query: findInput.value,
        caseSensitive: findCase.checked,
        entireWord: false,
        highlightAll: findHighlight.checked,
        findPrevious: e.shiftKey,
      });
    } else if (e.key === 'Escape') {
      closeFindBar();
    }
  });
  findNext.addEventListener('click', () => {
    eventBus?.dispatch('find', {
      source: window,
      type: 'again',
      query: findInput.value,
      caseSensitive: findCase.checked,
      entireWord: false,
      highlightAll: findHighlight.checked,
      findPrevious: false,
    });
  });
  findPrev.addEventListener('click', () => {
    eventBus?.dispatch('find', {
      source: window,
      type: 'again',
      query: findInput.value,
      caseSensitive: findCase.checked,
      entireWord: false,
      highlightAll: findHighlight.checked,
      findPrevious: true,
    });
  });
  findHighlight.addEventListener('change', () => dispatchFind('highlightallchange'));
  findCase.addEventListener('change', () => dispatchFind('casesensitivitychange'));

  // Quick Lookup form
  quickLookupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runQuickLookup(quickWordInput.value);
  });

  // Smooth continuous Ctrl+Scroll / trackpad pinch zoom (never clashes with browser zoom)
  let pendingWheelDelta = 0;
  let wheelRaf = 0;
  window.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    if (!pdfViewer || !currentDoc) return;
    pendingWheelDelta += e.deltaY;
    if (wheelRaf) return;
    wheelRaf = requestAnimationFrame(() => {
      wheelRaf = 0;
      const factor = Math.exp(-pendingWheelDelta * 0.0022);
      pendingWheelDelta = 0;
      setPdfScaleExact(pdfViewer.currentScale * factor, true);
    });
  }, { passive: false, capture: true });

  // Global keyboard shortcuts (capture phase so browser zoom shortcuts don't hijack Ctrl+Plus/Minus/0)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeZoomPopover();
    }
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'f') {
        e.preventDefault();
        openFindBar();
        return;
      }
      if (e.key === '=' || e.key === '+' || e.code === 'NumpadAdd') {
        e.preventDefault();
        zoomByStep(1);
        return;
      }
      if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') {
        e.preventDefault();
        zoomByStep(-1);
        return;
      }
      if (e.key === '0' || e.code === 'Numpad0') {
        e.preventDefault();
        setPdfZoomValue('1', true);
        return;
      }
    }
  }, { capture: true });
}

// ── Boot ──────────────────────────────────────────────────────────────────────

async function init() {
  pdfjsViewer = await import('../vendor/pdfjs/pdf_viewer.mjs');

  eventBus = new pdfjsViewer.EventBus();
  linkService = new pdfjsViewer.PDFLinkService({
    eventBus,
    externalLinkTarget: pdfjsViewer.LinkTarget.BLANK,
  });
  findController = new pdfjsViewer.PDFFindController({
    eventBus,
    linkService,
  });
  pdfViewer = new pdfjsViewer.PDFViewer({
    container: viewerContainer,
    viewer: viewerEl,
    eventBus,
    linkService,
    findController,
    imageResourcesPath: chrome.runtime.getURL('vendor/pdfjs/images/'),
    textLayerMode: 1,
    annotationEditorMode: -1,
    removePageBorders: true,
    maxCanvasPixels: 134217728,
    maxCanvasDim: 16384,
    capCanvasAreaFactor: -1,
    enableDetailCanvas: false,
  });
  linkService.setViewer(pdfViewer);

  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (!pdfViewer || !currentDoc || currentScaleMode !== 'page-width') return;
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      pdfViewer.currentScaleValue = 'page-width';
    });
  });

  const updateNoTextBanner = (pageNumber) => {
    if (noticeDismissedForDoc || !renderedPagesHasText.has(pageNumber)) return;
    noTextBanner.classList.toggle('hidden', renderedPagesHasText.get(pageNumber));
  };

  eventBus.on('textlayerrendered', ({ source, pageNumber }) => {
    const textDiv = source?.textLayer?.div;
    const hasText = Boolean(textDiv && textDiv.textContent.trim().length > 0);
    renderedPagesHasText.set(pageNumber, hasText);
    if (pageNumber === pdfViewer.currentPageNumber) {
      updateNoTextBanner(pageNumber);
    }
  });

  eventBus.on('pagechanging', ({ pageNumber }) => {
    updatePageButtons();
    renderBookmarks();
    saveLastPage(pageNumber);
    updateNoTextBanner(pageNumber);
    updateReadingProgress();
  });

  eventBus.on('scalechanging', ({ scaleValue, scale }) => {
    syncZoomDisplay(scale, scaleValue);
    updateReadingProgress();
  });

  eventBus.on('updatefindmatchescount', ({ matchesCount }) => {
    if (!findInput.value) {
      findCount.textContent = '';
      return;
    }
    findCount.textContent = matchesCount.total > 0
      ? `${matchesCount.current} / ${matchesCount.total}`
      : '0 matches';
  });

  eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => {
    if (!findInput.value) {
      findCount.textContent = '';
      return;
    }
    if (state === pdfjsViewer.FindState.NOT_FOUND) {
      findCount.textContent = '0 matches';
    } else if (matchesCount) {
      findCount.textContent = matchesCount.total > 0
        ? `${matchesCount.current} / ${matchesCount.total}`
        : '';
    }
  });

  wireControls();
  await loadInitialSettings();

  // Ensure the browser-level tab zoom stays at 100% so it never clashes with PDF zoom
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id) {
      const browserZoom = await chrome.tabs.getZoom(tab.id);
      if (Math.abs(browserZoom - 1) > 0.01) {
        await chrome.tabs.setZoom(tab.id, 1);
      }
    }
  } catch { /* ignore if tabs API unavailable */ }

  const initialUrl = parseSourceFromLocation();
  if (initialUrl) {
    await openPdf({ url: initialUrl });
  } else {
    showWelcome();
  }
}

init().catch((err) => {
  console.error('[WordCatch Viewer] Fatal initialization error:', err);
  showError('Failed to start PDF Reader', err?.message || 'Unexpected error.', false);
});
