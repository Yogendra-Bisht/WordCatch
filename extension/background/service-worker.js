/**
 * WordCatch Service Worker (MV3 background context)
 *
 * Responsibilities (SRS §3.1):
 *   ✓ All fetch() calls to the backend
 *   ✓ JWT custody — stored in chrome.storage.local, never sent to content script
 *   ✓ Token attachment on outbound requests
 *   ✓ Handle 401s — clear token, signal re-auth
 *   ✓ Message routing from content script, popup, and integrated PDF viewer
 *   ✓ Automatic PDF interception (DNR + Content-Type + file://)
 *   ✗ MUST NOT assume module-scope variables survive between events (NFR-8)
 *
 * Every invocation reads auth/settings state fresh from chrome.storage (§3.4).
 */

const API_BASE = 'https://wordcatch.onrender.com'; // DEV: swap to http://localhost:3000 for local dev

const AUTO_PDF_KEY = 'wc_auto_pdf';
const DNR_REDIRECT_RULE_ID = 1001;
const DNR_BYPASS_RULE_ID   = 1002;

// ── Storage helpers ───────────────────────────────────────────────────────────

async function getToken() {
  const { wc_token } = await chrome.storage.local.get('wc_token');
  return wc_token ?? null;
}

async function setToken(token) {
  await chrome.storage.local.set({ wc_token: token });
}

async function clearToken() {
  await chrome.storage.local.remove('wc_token');
}

async function isAutoPdfEnabled() {
  const { wc_auto_pdf } = await chrome.storage.local.get(AUTO_PDF_KEY);
  return wc_auto_pdf !== false; // enabled by default
}

function buildViewerUrl(targetUrl) {
  const base = chrome.runtime.getURL('viewer/viewer.html');
  return targetUrl ? `${base}#wc_url=${targetUrl}` : base;
}

function isPdfPath(url) {
  return /\.pdf([?#].*)?$/i.test(url);
}

function isBypassedUrl(url) {
  return !url || url.includes('wc_native=1') || url.startsWith('chrome-extension://') || url.startsWith('extension://');
}

// ── Automatic PDF Interception (DNR + webRequest + file:// tabs) ──────────────

async function syncPdfRedirectRules() {
  try {
    const enabled = await isAutoPdfEnabled();
    const viewerBase = chrome.runtime.getURL('viewer/viewer.html');

    const removeRuleIds = [DNR_REDIRECT_RULE_ID, DNR_BYPASS_RULE_ID];
    const addRules = enabled
      ? [
          {
            id: DNR_BYPASS_RULE_ID,
            priority: 2,
            action: { type: 'allow' },
            condition: {
              urlFilter: 'wc_native=1',
              resourceTypes: ['main_frame'],
            },
          },
          {
            id: DNR_REDIRECT_RULE_ID,
            priority: 1,
            action: {
              type: 'redirect',
              redirect: {
                regexSubstitution: `${viewerBase}#wc_url=\\0`,
              },
            },
            condition: {
              regexFilter: '^https?://[^?#]+\\.[pP][dD][fF]([?#].*)?$',
              resourceTypes: ['main_frame'],
            },
          },
        ]
      : [];

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  } catch (e) {
    console.warn('[WordCatch SW] Failed to sync PDF redirect rules:', e);
  }
}

function setupContextMenus() {
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'wc-open-pdf-link',
        title: 'Open PDF in WordCatch Reader',
        contexts: ['link'],
        targetUrlPatterns: ['*://*/*.pdf', '*://*/*.PDF', '*://*/*.pdf?*', '*://*/*.PDF?*'],
      });
      chrome.contextMenus.create({
        id: 'wc-open-pdf-page',
        title: 'Open in WordCatch PDF Reader',
        contexts: ['page', 'frame'],
      });
    });
  } catch (e) {
    console.warn('[WordCatch SW] Failed to register context menus:', e);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  syncPdfRedirectRules();
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  syncPdfRedirectRules();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'wc-open-pdf-link' && info.linkUrl) {
    chrome.tabs.create({ url: buildViewerUrl(info.linkUrl) });
    return;
  }
  if (info.menuItemId === 'wc-open-pdf-page') {
    const targetUrl = info.frameUrl || info.pageUrl || tab?.url || '';
    if (targetUrl && !targetUrl.startsWith(chrome.runtime.getURL(''))) {
      chrome.tabs.create({ url: buildViewerUrl(targetUrl) });
    } else {
      chrome.tabs.create({ url: buildViewerUrl('') });
    }
  }
});

// Catch extensionless URLs that return Content-Type: application/pdf
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return;
    if (isBypassedUrl(details.url)) return;

    const headers = details.responseHeaders || [];
    let isPdfMime = false;
    let isAttachment = false;

    for (const h of headers) {
      const name = h.name?.toLowerCase();
      const val  = h.value?.toLowerCase() || '';
      if (name === 'content-type' && val.includes('application/pdf')) {
        isPdfMime = true;
      } else if (name === 'content-disposition' && val.trim().startsWith('attachment')) {
        isAttachment = true;
      }
    }

    if (!isPdfMime || isAttachment) return;

    (async () => {
      if (!(await isAutoPdfEnabled())) return;
      try {
        await chrome.tabs.update(details.tabId, { url: buildViewerUrl(details.url) });
      } catch (e) {
        console.warn('[WordCatch SW] Failed to redirect PDF response:', e);
      }
    })();
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] },
  ['responseHeaders']
);

// Catch local file:///*.pdf tabs (when user enables "Allow access to file URLs")
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (changeInfo.status === 'loading' ? tab?.url : '');
  if (!url || !url.startsWith('file://') || isBypassedUrl(url) || !isPdfPath(url)) {
    return;
  }

  (async () => {
    if (!(await isAutoPdfEnabled())) return;
    try {
      await chrome.tabs.update(tabId, { url: buildViewerUrl(url) });
    } catch (e) {
      console.warn('[WordCatch SW] Failed to redirect local PDF tab:', e);
    }
  })();
});

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function ok(data) {
  return { ok: true, data };
}

function err(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * Authenticated fetch wrapper.
 * Attaches Bearer token, parses JSON response envelope,
 * handles 401 by clearing token and returning NO_TOKEN error.
 */
async function apiFetch(path, options = {}) {
  const token = await getToken();

  if (!token) {
    return err('NO_TOKEN', 'You are not logged in. Please sign in via the WordCatch popup.');
  }

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    ...(options.headers ?? {}),
  };

  let response;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    response = await fetch(`${API_BASE}${path}`, { ...options, headers, signal: controller.signal });
    clearTimeout(timeoutId);
  } catch (e) {
    return err('NETWORK_ERROR', 'Could not reach the WordCatch server. Ensure npm run dev is running.');
  }

  // Handle 401 — clear token, signal re-auth (FR-6.4)
  if (response.status === 401) {
    await clearToken();
    return err('NO_TOKEN', 'Session expired. Please sign in again.');
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return err('PARSE_ERROR', 'Unexpected response from server.');
  }

  return body; // already in { ok, data/error } envelope shape
}

/**
 * Unauthenticated fetch — used only for login / register.
 */
async function publicFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers ?? {}) };
  let response;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    response = await fetch(`${API_BASE}${path}`, { ...options, headers, signal: controller.signal });
    clearTimeout(timeoutId);
  } catch {
    return err('NETWORK_ERROR', 'Could not reach the WordCatch server. Ensure npm run dev is running.');
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return err('PARSE_ERROR', 'Unexpected response from server.');
  }
  return body;
}

// ── Message handlers ──────────────────────────────────────────────────────────

async function handleLookup({ word, sentence, url }) {
  if (!word) return err('MISSING_WORD', 'No word provided.');
  return apiFetch('/api/words/lookup', {
    method: 'POST',
    body: JSON.stringify({ word, sentence, url }),
  });
}

async function handleSave({ word, wordId, capturedForm, sentence, url, dateKey }) {
  return apiFetch('/api/words/save', {
    method: 'POST',
    body: JSON.stringify({ word, wordId, capturedForm, sentenceContext: sentence, sourceUrl: url, dateKey }),
  });
}

async function handleGetVocab({ from, to } = {}) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  const qs = params.toString();
  return apiFetch(`/api/words${qs ? `?${qs}` : ''}`);
}

async function handleDeleteEntry({ id }) {
  if (!id) return err('MISSING_ID', 'No entry ID provided.');
  return apiFetch(`/api/words/${id}`, { method: 'DELETE' });
}

async function handleLogin({ email, password }) {
  if (!email || !password) return err('MISSING_FIELDS', 'Email and password are required.');
  const result = await publicFetch('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  if (result.ok && result.data?.token) {
    await setToken(result.data.token);
  }
  return result;
}

async function handleRegister({ email, password }) {
  if (!email || !password) return err('MISSING_FIELDS', 'Email and password are required.');
  const result = await publicFetch('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  if (result.ok && result.data?.token) {
    await setToken(result.data.token);
  }
  return result;
}

async function handleLogout() {
  await clearToken();
  return ok({ loggedOut: true });
}

async function handleGetAuthStatus() {
  const token = await getToken();
  return ok({ isLoggedIn: !!token });
}

async function handleGetPdfSettings() {
  const autoPdf = await isAutoPdfEnabled();
  const fileAccessAllowed = await chrome.extension.isAllowedFileSchemeAccess();
  return ok({ autoPdf, fileAccessAllowed });
}

async function handleSetAutoPdf({ enabled }) {
  const next = Boolean(enabled);
  await chrome.storage.local.set({ [AUTO_PDF_KEY]: next });
  await syncPdfRedirectRules();
  return ok({ autoPdf: next });
}

async function handleOpenPdfViewer({ url, tabId } = {}) {
  const target = buildViewerUrl(url || '');
  if (tabId) {
    await chrome.tabs.update(tabId, { url: target });
  } else {
    await chrome.tabs.create({ url: target });
  }
  return ok({ opened: true });
}

// ── Message router ────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const dispatch = async () => {
    try {
      switch (message.type) {
        case 'LOOKUP':           return await handleLookup(message);
        case 'SAVE':             return await handleSave(message);
        case 'GET_VOCAB':        return await handleGetVocab(message);
        case 'DELETE_ENTRY':     return await handleDeleteEntry(message);
        case 'LOGIN':            return await handleLogin(message);
        case 'REGISTER':         return await handleRegister(message);
        case 'LOGOUT':           return await handleLogout();
        case 'GET_AUTH_STATUS':  return await handleGetAuthStatus();
        case 'GET_PDF_SETTINGS': return await handleGetPdfSettings();
        case 'SET_AUTO_PDF':     return await handleSetAutoPdf(message);
        case 'OPEN_PDF_VIEWER':  return await handleOpenPdfViewer(message);
        default:
          return err('UNKNOWN_TYPE', `Unknown message type: ${message.type}`);
      }
    } catch (e) {
      console.error('[WordCatch SW] Unhandled error:', e);
      return err('SERVER_ERROR', 'An unexpected error occurred in the extension.');
    }
  };

  // Return true to keep the message channel open for the async response
  dispatch().then(sendResponse);
  return true;
});
