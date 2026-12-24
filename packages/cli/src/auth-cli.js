'use strict';

const fs = require('fs');
const path = require('path');
const { PublicClientApplication } = require('@azure/msal-node');
const { createTokenProvider } = require('evernote-onenote-engine');

const CACHE_FILE = path.resolve(__dirname, '..', 'msal-cache.json');
const TOKEN_FILE = path.resolve(__dirname, '..', '.access-token');

const SCOPES = ['Notes.Create', 'Notes.ReadWrite', 'Notes.Read', 'User.Read'];

// Personal Microsoft accounts tenant
const AUTHORITY = 'https://login.microsoftonline.com/consumers';

// Default client ID: this project's own app registration, the same one the desktop app uses.
// Microsoft refuses OneNote consent to its first-party apps (the Azure CLI ID used before).
// Users can override via MSAL_CLIENT_ID env var if they register their own app.
const DEFAULT_CLIENT_ID = process.env.MSAL_CLIENT_ID || '824932cc-71a6-463e-918b-9623d7d0ca66';

// If no MSAL_CLIENT_ID env var is set, detect the client ID from the cache file.
// This handles users who authenticated with a different client ID in a prior session.
function detectClientId() {
  if (process.env.MSAL_CLIENT_ID) return process.env.MSAL_CLIENT_ID;
  if (!fs.existsSync(CACHE_FILE)) return DEFAULT_CLIENT_ID;
  try {
    const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const clients = new Set([
      ...Object.values(cache.RefreshToken || {}).map(t => t.client_id),
      ...Object.values(cache.AccessToken || {}).map(t => t.client_id),
    ].filter(Boolean));
    if (clients.size === 1) return [...clients][0];
  } catch { /* malformed cache — fall through */ }
  return DEFAULT_CLIENT_ID;
}

function buildMsalApp() {
  const config = {
    auth: {
      clientId: detectClientId(),
      authority: AUTHORITY,
    },
    cache: {
      cachePlugin: buildCachePlugin(),
    },
  };
  return new PublicClientApplication(config);
}

function buildCachePlugin() {
  return {
    beforeCacheAccess: async (cacheContext) => {
      if (fs.existsSync(CACHE_FILE)) {
        try {
          cacheContext.tokenCache.deserialize(fs.readFileSync(CACHE_FILE, 'utf8'));
        } catch {
          // Corrupted or unreadable cache — MSAL will start fresh and re-authenticate
        }
      }
    },
    afterCacheAccess: async (cacheContext) => {
      if (cacheContext.cacheHasChanged) {
        const tmp = CACHE_FILE + '.tmp';
        try {
          fs.writeFileSync(tmp, cacheContext.tokenCache.serialize(), { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(tmp, CACHE_FILE);
        } catch (err) {
          console.warn(`[auth] Failed to persist token cache: ${err.message}`);
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
      }
    },
  };
}

async function getAuthenticatedToken({ noInteractive = false } = {}) {
  const ni = noInteractive || process.env.MSAL_NO_INTERACTIVE === '1';
  const getToken = createTokenProvider({
    buildApp: buildMsalApp,
    scopes: SCOPES,
    acquireInteractive: async () => {
      if (ni) {
        throw new Error(
          'Authentication required but no interactive terminal available. ' +
          'Run: evernote-to-onenote --auth  (then retry this command)'
        );
      }
      return runAuthFlow();
    },
  });
  return getToken();
}

async function runAuthFlow() {
  const app = buildMsalApp();

  console.log('\nSigning in to Microsoft...');
  console.log('─────────────────────────────────────────────');
  console.log('This tool needs permission to create and read notes in your OneNote.');
  console.log('You will be asked to visit a short URL and enter a code to approve access.');
  console.log('');
  console.log('Note: use a PERSONAL Microsoft account (Outlook.com / Hotmail / Live).');
  console.log('Work or school accounts (Microsoft 365 / Entra ID) are not supported.');
  console.log('');

  const result = await app.acquireTokenByDeviceCode({
    scopes: SCOPES,
    deviceCodeCallback: (response) => {
      // MSAL's default message tells user to visit microsoft.com/devicelogin and enter the code.
      // Print it verbatim — it already contains the URL and code.
      console.log(response.message + '\n');
    },
  });

  console.log('  ✓ Signed in successfully. Your session is saved — you won\'t need to do this again.');
  return result.accessToken;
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

module.exports = { getAuthenticatedToken, runAuthFlow, getTokenFromFile, TOKEN_FILE };
