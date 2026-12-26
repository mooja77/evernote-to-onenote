'use strict';

// Electron main process. Owns the window, the engine, and the IPC surface
// the renderer (the wizard GUI) talks to.

const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

// Set the ledger path before loading the engine, which reads it at startup.
const userDataDir = app.getPath('userData');
// Keep the runtime and import state outside the immutable packaged app.
fs.mkdirSync(userDataDir, { recursive: true });
process.env.E2O_PROGRESS_FILE = path.join(userDataDir, 'progress.json');

const auth = require('./auth-desktop');
const { OneNoteClient, runParallel, createGlobalBackoff } = require('evernote-onenote-engine');
const { runImport } = require('./import-runner');

let mainWindow = null;
let importCancelRequested = false;
let importing = false;
let closeAfterImport = false;
const sectionLinks = new Map();

function assertTrustedRenderer(event) {
  const expected = pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
  const actual = event.senderFrame && event.senderFrame.url;
  if (actual !== expected) throw new Error('Rejected IPC request from an untrusted renderer.');
}

// A bearer-token provider for the OneNote client + import runner. Silent only
// (the user has already signed in by the time this is used); MSAL refreshes
// an expired token from the cached refresh token automatically.
function oneNoteTokenProvider() {
  const getToken = auth.createDesktopTokenProvider({ noInteractive: true });
  return async () => {
    try {
      return await getToken();
    } finally {
      if (accountState.signedIn && accountState.storageWarning !== auth.getStorageWarning()) {
        setAccountState('signed-in', { account: accountState.account });
      }
    }
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 760,
    height: 824,
    minWidth: 680,
    minHeight: 660,
    title: 'Evernote to OneNote',
    backgroundColor: '#eef1f6',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.removeMenu();
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  const contents = mainWindow.webContents;
  contents.once('did-finish-load', () => {
    if (accountState.cleanupPending) contents.send('auth:changed', accountState);
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Guard against closing the window mid-import.
  mainWindow.on('close', (e) => {
    if (!importing) return;
    e.preventDefault();
    if (closeAfterImport) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['Keep importing', 'Stop and close'],
      defaultId: 0,
      cancelId: 0,
      title: 'Import in progress',
      message: 'An import is still running.',
      detail: 'The app will finish the current note before closing. To continue later, choose the same file and section.',
    });
    if (choice === 1) {
      closeAfterImport = true;
      importCancelRequested = true;
      mainWindow.webContents.send('import:progress', { phase: 'stopping' });
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.on('second-instance', () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Standard on Windows/Linux: quit when the last window closes.
  if (process.platform !== 'darwin') app.quit();
});

// ── IPC: authentication ──────────────────────────────────────────────────

// Finish any recorded cleanup before the first account lookup.
const startupCleanup = auth.hasPendingSignOut() ? auth.clearSavedSession() : {};
let accountState = {
  phase: 'signed-out', signedIn: false, cleanupPending: false, cleanupUnconfirmed: false, revision: 0, ...startupCleanup,
};
let signInRequest;
let cleanupRetry;

function scheduleCleanupRetry() {
  clearTimeout(cleanupRetry);
  cleanupRetry = accountState.cleanupPending ? setTimeout(retrySignOutCleanup, 5000).unref() : undefined;
}

function retrySignOutCleanup() {
  const cleanup = auth.clearSavedSession();
  if (cleanup.cleanupPending !== accountState.cleanupPending ||
      Boolean(cleanup.cleanupUnconfirmed) !== accountState.cleanupUnconfirmed) {
    setAccountState('signed-out', cleanup);
  } else {
    scheduleCleanupRetry();
  }
}

scheduleCleanupRetry();
app.on('before-quit', () => {
  clearTimeout(cleanupRetry);
  if (accountState.cleanupPending) auth.clearSavedSession();
});

function setAccountState(phase, { account, cleanupPending = false, cleanupUnconfirmed = false } = {}) {
  const signedIn = phase === 'signed-in';
  accountState = {
    phase, signedIn, account, cleanupPending, cleanupUnconfirmed,
    storageWarning: signedIn ? auth.getStorageWarning() : undefined,
    revision: accountState.revision + 1,
  };
  scheduleCleanupRetry();
  mainWindow?.webContents.send('auth:changed', accountState);
  return accountState;
}

ipcMain.handle('auth:status', async (event) => {
  assertTrustedRenderer(event);
  const previous = accountState;
  if (importing || previous.phase === 'signing-in' || previous.phase === 'signing-out' || previous.cleanupPending) {
    return previous;
  }
  let account;
  try {
    await auth.getAuthenticatedToken({ noInteractive: true });
    account = await auth.getSignedInAccount();
  } catch { /* No usable saved session. */ }
  if (previous !== accountState) return accountState;
  return setAccountState(account ? 'signed-in' : 'signed-out', { account });
});

// A second click reopens the existing Microsoft page.
ipcMain.handle('auth:signIn', async (event) => {
  assertTrustedRenderer(event);
  if (accountState.signedIn || accountState.phase === 'signing-out' || accountState.cleanupPending) {
    return accountState;
  }
  const active = signInRequest;
  if (active) {
    if (active.url) await shell.openExternal(active.url);
    return active.result;
  }

  const request = {};
  signInRequest = request;
  setAccountState('signing-in');
  request.result = (async () => {
    try {
      await auth.getAuthenticatedToken({
        openBrowser: async (url) => {
          if (signInRequest !== request) return;
          request.url = url;
          await shell.openExternal(url);
        },
      });
      if (signInRequest !== request) return { signedIn: false, superseded: true };
      const account = await auth.getSignedInAccount();
      if (signInRequest !== request) return { signedIn: false, superseded: true };
      return setAccountState(account ? 'signed-in' : 'signed-out', { account });
    } catch (err) {
      if (signInRequest !== request) return { signedIn: false, superseded: true };
      return { ...setAccountState('signed-out'), error: err.message };
    } finally {
      if (signInRequest === request) signInRequest = null;
    }
  })();
  return request.result;
});

ipcMain.handle('auth:signOut', async (event) => {
  assertTrustedRenderer(event);
  if (importing) return { ...accountState, error: 'Finish or stop the import before signing out.' };
  if (accountState.phase === 'signing-out') return accountState;
  signInRequest = null;
  sectionLinks.clear();
  setAccountState('signing-out');
  const cleanup = await auth.clearSavedSession();
  return setAccountState('signed-out', cleanup);
});

// Only open a section link received from Graph, never a renderer-supplied URL.
ipcMain.handle('app:openOneNote', async (event, sectionId) => {
  assertTrustedRenderer(event);
  const target = sectionLinks.get(sectionId) || 'https://www.onenote.com/notebooks';
  await shell.openExternal(target);
});

function rememberSectionLink(section) {
  const href = section.links?.oneNoteWebUrl?.href;
  if (!href) return;
  try {
    const url = new URL(href);
    if (url.protocol === 'https:' &&
        /(^|\.)(onenote\.com|sharepoint\.com|sharepoint\.us)$/.test(url.hostname)) {
      sectionLinks.set(section.id, url.href);
    }
  } catch { /* an unavailable web link falls back to the notebook list */ }
}

// External destinations are fixed here rather than accepting an arbitrary URL
// from the renderer. This keeps the sandboxed help surface useful without
// turning it into a general-purpose navigation bridge.
const RESOURCE_URLS = Object.freeze({
  exportGuide: 'https://help.evernote.com/hc/en-us/articles/209005557-Export-Notes-and-Notebooks-as-ENEX-or-HTML',
  help: 'https://github.com/mooja77/evernote-to-onenote/blob/main/docs/HELP.md',
  cli: 'https://github.com/mooja77/evernote-to-onenote/tree/main/packages/cli#readme',
  example: 'https://raw.githubusercontent.com/mooja77/evernote-to-onenote/main/examples/safe-example.enex',
  support: 'https://github.com/mooja77/evernote-to-onenote/issues/new?template=bug_report.md',
  feature: 'https://github.com/mooja77/evernote-to-onenote/issues/new?template=feature_request.md',
  walkthrough: 'https://github.com/mooja77/evernote-to-onenote/blob/main/docs/WALKTHROUGH.md',
});

ipcMain.handle('app:openResource', async (event, key) => {
  assertTrustedRenderer(event);
  const url = RESOURCE_URLS[key];
  if (!url) throw new Error('Unknown help destination.');
  await shell.openExternal(url);
  return { opened: true };
});

// ── IPC: file picker ─────────────────────────────────────────────────────

ipcMain.handle('files:pickEnex', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your Evernote export',
    properties: ['openFile'],
    filters: [{ name: 'Evernote export', extensions: ['enex'] }],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  const filePath = res.filePaths[0];
  let sizeBytes = 0;
  try { sizeBytes = fs.statSync(filePath).size; } catch { /* ignore */ }
  return { path: filePath, name: path.basename(filePath), sizeBytes };
});

// ── IPC: OneNote notebooks/sections ──────────────────────────────────────

ipcMain.handle('onenote:notebooks', async () => {
  const client = new OneNoteClient({ getToken: oneNoteTokenProvider() });
  const notebooks = await client.listNotebooks();
  // Fetch each notebook's sections in parallel (bounded concurrency). Done
  // sequentially this is one API call per notebook and can take a minute on
  // a large account — the step-3 spinner looked frozen.
  const backoff = createGlobalBackoff();
  const sectionLists = await runParallel(notebooks, 5, backoff, async (nb) => {
    try {
      return await client.listSections(nb.id);
    } catch {
      return null;
    }
  });
  return notebooks.map((nb, i) => ({
    id: nb.id,
    name: nb.displayName || '(untitled notebook)',
    sectionsUnavailable: sectionLists[i] === null,
    sections: (sectionLists[i] || []).map((s) => {
      rememberSectionLink(s);
      return { id: s.id, name: s.displayName || '(untitled section)' };
    }),
  }));
});

// Create a new section in a notebook — so a user whose notebook has no
// sections (or who simply wants a fresh one) is not stuck.
ipcMain.handle('onenote:createSection', async (event, args = {}) => {
  assertTrustedRenderer(event);
  const { notebookId, name } = args;
  if (typeof notebookId !== 'string' || !notebookId.trim()) throw new Error('A valid notebook is required.');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 50) {
    throw new Error('Section name must be between 1 and 50 characters.');
  }
  const client = new OneNoteClient({ getToken: oneNoteTokenProvider() });
  const cleanName = name.trim();
  try {
    const sec = await client.createSection(notebookId, cleanName, { reportExisting: true });
    return { id: sec.id, name: sec.displayName || cleanName, alreadyExists: sec.alreadyExists === true };
  } catch (error) {
    if ([400, 401, 403, 404, 422, 429].includes(error.httpStatus)) return { refused: true };
    throw error;
  }
});

// ── IPC: the import ──────────────────────────────────────────────────────

ipcMain.handle('import:start', async (event, args = {}) => {
  assertTrustedRenderer(event);
  const { enexPath, sectionId } = args;
  if (importing) return { ok: false, error: 'An import is already running.' };
  if (accountState.phase === 'signing-out') {
    return { ok: false, error: 'Wait for sign-out to finish before starting an import.' };
  }
  if (!accountState.signedIn) return { ok: false, error: 'Sign in to Microsoft before starting an import.' };
  if (typeof enexPath !== 'string' || path.extname(enexPath).toLowerCase() !== '.enex' || !fs.existsSync(enexPath)) {
    return { ok: false, error: 'Choose a valid Evernote .enex export file.' };
  }
  if (typeof sectionId !== 'string' || !sectionId.trim()) {
    return { ok: false, error: 'Choose a valid OneNote section.' };
  }
  importCancelRequested = false;
  importing = true;
  try {
    const summary = await runImport({
      enexPath,
      sectionId,
      copyKey: typeof args.copyKey === 'string' ? args.copyKey : undefined,
      getToken: oneNoteTokenProvider(),
      shouldCancel: () => importCancelRequested,
      onProgress: (evt) => {
        if (mainWindow) mainWindow.webContents.send('import:progress', evt);
      },
    });
    return { ok: true, summary };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    importing = false;
    if (closeAfterImport) {
      closeAfterImport = false;
      mainWindow?.close();
    }
  }
});

ipcMain.handle('import:cancel', async () => {
  importCancelRequested = true;
  return { cancelling: true };
});
