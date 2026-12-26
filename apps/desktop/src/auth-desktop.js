'use strict';

const fs = require('fs');
const path = require('path');
const { PublicClientApplication } = require('@azure/msal-node');
const { safeStorage } = require('electron');

// Desktop build: the Electron main process sets E2O_MSAL_CACHE to a path
// under app.getPath('userData'). Falls back to the package dir otherwise.
const CACHE_FILE = process.env.E2O_MSAL_CACHE || path.resolve(__dirname, '..', 'msal-cache.json');
const TOKEN_FILE = path.resolve(__dirname, '..', '.access-token');
let session = {};

const SCOPES = ['Notes.Create', 'Notes.ReadWrite', 'Notes.Read', 'User.Read'];

// `common` — personal Microsoft accounts plus work/school accounts.
const AUTHORITY = 'https://login.microsoftonline.com/common';

// Client ID of OUR Microsoft Entra app registration (shared with the
// Evernote->OneNote web app). Sign-in uses the authorization-code flow with
// PKCE: the app opens the user's normal browser, they sign in there exactly
// as on any website, and MSAL catches the result on a localhost loopback
// port. For that to work the registration needs, under "Mobile and desktop
// applications", the redirect URI `http://localhost`.
// Override via MSAL_CLIENT_ID to use your own registration.
const DEFAULT_CLIENT_ID = process.env.MSAL_CLIENT_ID || '824932cc-71a6-463e-918b-9623d7d0ca66';

// Pages shown in the user's browser tab once the redirect lands.
const SUCCESS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Signed in</title></head>
<body style="font-family:'Segoe UI',Arial,sans-serif;text-align:center;padding:48px;color:#0f172a">
<h2>You're signed in</h2>
<p>Return to the <strong>Evernote to OneNote</strong> app &mdash; it has continued automatically.</p>
<p style="color:#64748b">You can close this tab.</p>
</body></html>`;

const ERROR_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Sign-in problem</title></head>
<body style="font-family:'Segoe UI',Arial,sans-serif;text-align:center;padding:48px;color:#0f172a">
<h2>Sign-in didn't complete</h2>
<p>Close this tab, then click <strong>Sign in with Microsoft</strong> in the app to try again.</p>
</body></html>`;

// If no MSAL_CLIENT_ID env var is set, detect the client ID from the cache file.
// This handles users who authenticated with a different client ID in a prior session.
function detectClientId(active) {
  if (process.env.MSAL_CLIENT_ID) return process.env.MSAL_CLIENT_ID;
  try {
    const saved = readCache(active);
    if (!saved) return DEFAULT_CLIENT_ID;
    const cache = JSON.parse(saved.serialized);
    const clients = new Set([
      ...Object.values(cache.RefreshToken || {}).map(t => t.client_id),
      ...Object.values(cache.AccessToken || {}).map(t => t.client_id),
    ].filter(Boolean));
    if (clients.size === 1) return [...clients][0];
  } catch { /* malformed cache — fall through */ }
  return DEFAULT_CLIENT_ID;
}

function readCache(active) {
  if (active.unsaved !== undefined) return { serialized: active.unsaved };
  if (active.skipDisk) return null;
  if (!fs.existsSync(CACHE_FILE)) return null;
  const raw = fs.readFileSync(CACHE_FILE, 'utf8');
  const envelope = JSON.parse(raw);
  if (envelope?.encrypted === true) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable.');
    return { serialized: safeStorage.decryptString(Buffer.from(envelope.data, 'base64')) };
  }
  return { serialized: raw, legacy: true };
}

function saveCache(active, serialized, legacy = false) {
  const tmp = CACHE_FILE + '.tmp';
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable.');
    const envelope = JSON.stringify({
      encrypted: true,
      data: safeStorage.encryptString(serialized).toString('base64'),
    });
    fs.writeFileSync(tmp, envelope, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, CACHE_FILE);
    active.unsaved = undefined;
    active.storageWarning = undefined;
    active.skipDisk = false;
  } catch {
    active.unsaved = serialized;
    if (legacy || active.storageWarning === 'older-sign-in') {
      active.storageWarning = 'older-sign-in';
    } else {
      active.storageWarning = 'sign-in-not-saved';
    }
    console.warn('[auth] Could not save the sign-in securely.');
    try { fs.rmSync(tmp, { force: true }); } catch { /* keep the original file */ }
  }
}

function requireCurrentSession(active) {
  if (active !== session) throw new Error('Not signed in. Sign in with Microsoft to continue.');
}

function buildMsalApp(active) {
  requireCurrentSession(active);
  const config = {
    auth: {
      clientId: detectClientId(active),
      authority: AUTHORITY,
    },
    cache: {
      cachePlugin: buildCachePlugin(active),
    },
  };
  return new PublicClientApplication(config);
}

function buildCachePlugin(active) {
  return {
    beforeCacheAccess: async (cacheContext) => {
      requireCurrentSession(active);
      try {
        const saved = readCache(active);
        if (!saved) return;
        cacheContext.tokenCache.deserialize(saved.serialized);
        if (saved.legacy) saveCache(active, saved.serialized, true);
      } catch {
        // Corrupted or unreadable cache — MSAL will start fresh and re-authenticate
      }
    },
    afterCacheAccess: async (cacheContext) => {
      if (active === session && cacheContext.cacheHasChanged) {
        saveCache(active, cacheContext.tokenCache.serialize());
      }
    },
  };
}

// Bind every token request from a notebook load or import to the same session.
function createDesktopTokenProvider(options) {
  const active = session;
  return () => getAuthenticatedToken(options, active);
}

// MSAL resumes a valid session silently. Otherwise the desktop can open the browser.
async function getAuthenticatedToken({ noInteractive = false, openBrowser } = {}, active = session) {
  requireCurrentSession(active);
  const { createTokenProvider } = require('evernote-onenote-engine');
  const getToken = createTokenProvider({
    buildApp: () => buildMsalApp(active),
    scopes: SCOPES,
    acquireInteractive: async () => {
      if (noInteractive) {
        throw new Error('Not signed in. Open the app and sign in with Microsoft first.');
      }
      return runAuthFlow(openBrowser, active);
    },
  });
  const token = await getToken();
  requireCurrentSession(active);
  return token;
}

// Interactive sign-in: authorization-code flow with PKCE. MSAL starts a
// loopback listener, hands us the authorize URL to open in the system
// browser, and resolves once the browser redirects back.
async function runAuthFlow(openBrowser, active = session) {
  if (typeof openBrowser !== 'function') {
    throw new Error('Interactive sign-in needs a browser opener.');
  }
  const app = buildMsalApp(active);
  const result = await app.acquireTokenInteractive({
    scopes: SCOPES,
    openBrowser: async (url) => {
      requireCurrentSession(active);
      await openBrowser(url);
    },
    successTemplate: SUCCESS_HTML,
    errorTemplate: ERROR_HTML,
  });
  requireCurrentSession(active);
  return result.accessToken;
}

// The currently signed-in account (first cached), or null. Used by the UI
// to show "Signed in as …". Never throws.
async function getSignedInAccount() {
  const active = session;
  try {
    const app = buildMsalApp(active);
    const accounts = await app.getTokenCache().getAllAccounts();
    requireCurrentSession(active);
    if (!accounts || accounts.length === 0) return null;
    const a = accounts[0];
    return { username: a.username || '', name: a.name || '' };
  } catch {
    return null;
  }
}

// Legacy fallback for ONENOTE_ACCESS_TOKEN env var
function getTokenFromFile() {
  if (process.env.ONENOTE_ACCESS_TOKEN) {
    return process.env.ONENOTE_ACCESS_TOKEN;
  }
  if (fs.existsSync(TOKEN_FILE)) {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  }
  return null;
}

function getStorageWarning() {
  return session.storageWarning;
}

function clearSavedSession() {
  // Detach all outstanding operations before touching the files.
  session = { skipDisk: true };
  try {
    fs.rmSync(CACHE_FILE, { force: true });
    session.skipDisk = false;
  } finally {
    fs.rmSync(CACHE_FILE + '.tmp', { force: true });
  }
}

module.exports = {
  createDesktopTokenProvider, getAuthenticatedToken, runAuthFlow, getSignedInAccount,
  getStorageWarning, clearSavedSession, getTokenFromFile, TOKEN_FILE,
};
