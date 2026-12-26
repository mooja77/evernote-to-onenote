'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const source = path.resolve(__dirname, '../src');
const rendererUrl = pathToFileURL(path.join(source, 'renderer', 'index.html')).href;
const main = fs.readFileSync(path.join(source, 'main.js'), 'utf8');
const authSource = fs.readFileSync(path.join(source, 'auth-desktop.js'), 'utf8');
const authCore = require('../../../packages/engine/src/auth-core');

async function fakeMain(overrides = {}) {
  const handlers = new Map();
  const app = new EventEmitter();
  Object.assign(app, {
    requestSingleInstanceLock: () => true,
    getPath: () => overrides.profile ?? path.resolve('fake-profile'),
    whenReady: async () => {},
  });
  const window = new EventEmitter();
  const opened = [];
  const sent = [];
  let closed = false;
  Object.assign(window, {
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      send: (name, message) => {
        if (name === 'import:progress') sent.push(message.phase);
        if (name === 'auth:changed') overrides.onAccountChanged?.(message);
      },
    }),
    loadFile() {},
    removeMenu() {},
    close() {
      let prevented = false;
      window.emit('close', { preventDefault() { prevented = true; } });
      if (!prevented) {
        closed = true;
        window.emit('closed');
      }
    },
  });
  const modules = {
    electron: {
      app,
      BrowserWindow: function () { return window; },
      ipcMain: { handle: (name, handler) => { handlers.set(name, handler); } },
      dialog: { showMessageBoxSync: () => 1 },
      shell: { openExternal: async (target) => { opened.push(target); } },
    },
    fs: { mkdirSync() {}, existsSync: () => true, unlinkSync: fs.unlinkSync },
    './auth-desktop': {
      getStorageWarning: () => undefined,
      hasPendingSignOut: () => false,
      createDesktopTokenProvider: () => async () => 'offline-fixture',
      ...overrides.auth,
    },
    './import-runner': { runImport: overrides.runImport },
    'evernote-onenote-engine': {
      OneNoteClient: function (options) { return overrides.createOneNote?.(options) ?? overrides.oneNote; },
      runParallel: (items, _limit, _backoff, task) => Promise.all(items.map(task)),
      createGlobalBackoff: () => null,
    },
  };
  vm.runInNewContext(`(function () { ${main}\n })()`, {
    __dirname: source,
    process: { env: {}, platform: 'win32' },
    URL,
    require: (id) => modules[id] ?? require(id),
  });
  await Promise.resolve();
  return {
    call: (name, ...args) => handlers.get(name)({ senderFrame: { url: rendererUrl } }, ...args),
    window,
    opened,
    sent,
    isClosed: () => closed,
  };
}

test('reopening a pending Microsoft sign-in reuses the same request', async () => {
  let starts = 0;
  let finish;
  const { call, opened } = await fakeMain({
    auth: {
      getAuthenticatedToken: async ({ openBrowser }) => {
        starts++;
        const signedIn = new Promise((resolve) => { finish = resolve; });
        await openBrowser('https://login.microsoftonline.com/example');
        return signedIn;
      },
      getSignedInAccount: async () => ({ name: 'Test account' }),
    },
  });
  const first = call('auth:signIn');
  await Promise.resolve();
  const reopened = call('auth:signIn');
  assert.equal(starts, 1);
  assert.equal(opened.length, 2);
  assert.equal(opened[0], opened[1]);
  finish();
  assert.equal((await first).signedIn, true);
  assert.equal((await reopened).signedIn, true);
});

test('closing during a write waits for the import to stop and save', async () => {
  let finish;
  let shouldCancel;
  const { call, isClosed, sent, window } = await fakeMain({
    auth: {
      getAuthenticatedToken: async () => 'offline-fixture',
      getSignedInAccount: async () => ({ name: 'Test account' }),
    },
    runImport: (args) => {
      shouldCancel = args.shouldCancel;
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  await call('auth:status');
  const importing = call('import:start', { enexPath: 'notes.enex', sectionId: 'section' });
  assert.equal(shouldCancel(), false);
  window.close();
  assert.equal(isClosed(), false);
  assert.equal(shouldCancel(), true);
  assert.deepEqual(sent, ['stopping']);
  finish({ cancelled: true });
  assert.equal((await importing).ok, true);
  assert.equal(isClosed(), true);
});

test('a section opens its official link and other links fall back to the notebook list', async () => {
  const { call, opened } = await fakeMain({
    oneNote: {
      listNotebooks: async () => [{ id: 'notes' }, { id: 'unavailable' }],
      listSections: async (notebook) => {
        if (notebook === 'unavailable') throw new Error('Sections unavailable');
        return [
          { id: 'good', links: { oneNoteWebUrl: { href: 'https://work.sharepoint.com/notes' } } },
          { id: 'bad', links: { oneNoteWebUrl: { href: 'https://sharepoint.com.example/notes' } } },
        ];
      },
    },
  });
  const notebooks = await call('onenote:notebooks');
  assert.equal(notebooks[1].sectionsUnavailable, true);
  await call('app:openOneNote', 'good');
  await call('app:openOneNote', 'bad');
  assert.deepEqual(opened, ['https://work.sharepoint.com/notes', 'https://www.onenote.com/notebooks']);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function savedAccount(name) {
  return JSON.stringify({ Account: { fixture: { username: name, name } } });
}

async function offlineAuth(t, { protect = true, refresh, signIn, renameSync = fs.renameSync,
  rmSync = fs.rmSync, writeFileSync = fs.writeFileSync, onBrowserPage, onAccountChanged,
  profile: existingProfile,
} = {}) {
  const profile = existingProfile ?? fs.mkdtempSync(path.join(os.tmpdir(), 'e2o-auth-'));
  if (!existingProfile) t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const cache = path.join(profile, 'msal-cache.json');
  const modules = {
    fs: { ...fs, renameSync, rmSync, writeFileSync },
    electron: {
      app: { getPath: () => profile },
      safeStorage: {
        isEncryptionAvailable: () => protect,
        encryptString: (value) => Buffer.from('protected fixture:' + value),
        decryptString: (value) => value.toString().slice('protected fixture:'.length),
      },
    },
    '@azure/msal-node': {
      PublicClientApplication: class {
        constructor({ cache: { cachePlugin } }) {
          this.plugin = cachePlugin;
          this.serialized = '{}';
        }

        getTokenCache() {
          return {
            getAllAccounts: async () => {
              const context = await this.read();
              await this.plugin.afterCacheAccess(context);
              return Object.values(JSON.parse(this.serialized).Account || {});
            },
          };
        }

        async read() {
          const context = {
            cacheHasChanged: false,
            tokenCache: {
              deserialize: (value) => {
                JSON.parse(value);
                this.serialized = value;
              },
              serialize: () => this.serialized,
            },
          };
          await this.plugin.beforeCacheAccess(context);
          return context;
        }

        async finish(context, name) {
          if (name) {
            this.serialized = savedAccount(name);
            context.cacheHasChanged = true;
          }
          await this.plugin.afterCacheAccess(context);
          return { accessToken: 'offline-fixture' };
        }

        async acquireTokenSilent() {
          const context = await this.read();
          return this.finish(context, await refresh?.());
        }

        async acquireTokenInteractive({ openBrowser, successTemplate, errorTemplate }) {
          onBrowserPage?.(successTemplate, errorTemplate);
          const context = await this.read();
          await openBrowser('https://login.microsoftonline.com/example');
          return this.finish(context, await signIn());
        }
      },
    },
    'evernote-onenote-engine': authCore,
  };
  const module = { exports: {} };
  vm.runInNewContext(authSource, {
    module, Buffer, console: { warn() {} }, __dirname: source,
    process: { env: {} },
    require: (id) => modules[id] ?? require(id),
  });
  const { call, opened, window } = await fakeMain({
    profile, auth: module.exports, onAccountChanged,
    createOneNote: ({ getToken }) => ({
      listNotebooks: async () => {
        await getToken();
        return [{ id: 'notes' }];
      },
      listSections: async () => {
        await getToken();
        return [];
      },
    }),
  });
  return {
    call, opened, cache, profile, window,
    savedName() {
      const { encrypted, data } = JSON.parse(fs.readFileSync(cache, 'utf8'));
      assert.equal(encrypted, true);
      const content = Buffer.from(data, 'base64').toString();
      assert.match(content, /^protected fixture:/);
      return JSON.parse(content.slice('protected fixture:'.length)).Account.fixture.name;
    },
  };
}

test('opening an older saved sign-in protects it on a cache hit', async (t) => {
  const { call, cache, savedName } = await offlineAuth(t);
  fs.writeFileSync(cache, savedAccount('Older fixture'));
  const status = await call('auth:status');
  assert.equal(status.signedIn, true);
  assert.equal(status.account.name, 'Older fixture');
  assert.equal(savedName(), 'Older fixture');
});

for (const [label, options] of [
  ['Windows protection is unavailable', { protect: false }],
  ['the protected file cannot replace the original', { renameSync() { throw new Error('test rename failure'); } }],
]) {
  test(`an older saved sign-in stays usable and unchanged when ${label}`, async (t) => {
    const { call, cache } = await offlineAuth(t, options);
    const original = savedAccount('Older fixture');
    fs.writeFileSync(cache, original);
    const status = await call('auth:status');
    assert.equal(status.signedIn, true);
    assert.equal(status.account.name, 'Older fixture');
    assert.equal(fs.readFileSync(cache, 'utf8'), original);
    assert.equal(fs.existsSync(cache + '.tmp'), false);
    assert.equal(status.storageWarning, 'older-sign-in');
    assert.equal((await call('onenote:notebooks')).length, 1);
  });
}

test('signing out keeps an in-flight sign-in from leaving a saved session', async (t) => {
  const started = deferred();
  const finish = deferred();
  const { call, cache } = await offlineAuth(t, {
    signIn: () => { started.resolve(); return finish.promise; },
  });
  const pending = call('auth:signIn');
  await started.promise;
  await call('auth:signOut');
  finish.resolve('First fixture');
  assert.equal((await pending).signedIn, false);
  assert.equal(fs.existsSync(cache), false);
  assert.equal((await call('auth:status')).signedIn, false);
});

test('signing out during a notebook refresh keeps the session signed out', async (t) => {
  const started = deferred();
  const finish = deferred();
  const { call, cache } = await offlineAuth(t, {
    refresh: () => { started.resolve(); return finish.promise; },
  });
  fs.writeFileSync(cache, savedAccount('Older fixture'));
  const pending = call('onenote:notebooks');
  const checked = assert.rejects(pending, /signed in/i);
  await started.promise;
  await call('auth:signOut');
  finish.resolve('Older fixture');
  await checked;
  assert.equal(fs.existsSync(cache), false);
});

test('signing in again immediately saves only the new session', async (t) => {
  const started = [deferred(), deferred()];
  const finish = [deferred(), deferred()];
  let attempts = 0;
  const { call, opened, savedName } = await offlineAuth(t, {
    signIn: () => {
      const attempt = attempts++;
      started[attempt].resolve();
      return finish[attempt].promise;
    },
  });
  const older = call('auth:signIn');
  await started[0].promise;
  await call('auth:signOut');
  const current = call('auth:signIn');
  await new Promise(setImmediate);
  finish[1].resolve('New fixture');
  if (attempts === 2) {
    assert.equal((await current).signedIn, true);
    assert.equal(savedName(), 'New fixture');
  }
  finish[0].resolve('Old fixture');
  const results = await Promise.all([older, current]);
  assert.equal(results[1].account.name, 'New fixture');
  assert.equal(results[0].signedIn, false);
  assert.equal(opened.length, 2);
  assert.equal(savedName(), 'New fixture');
});

for (const suffix of ['', '.tmp']) {
  test(suffix ? 'a leftover temporary file can be removed after sign-out' :
    'a locked saved sign-in can be removed after sign-out', async (t) => {
    let locked;
    const { call, cache } = await offlineAuth(t, {
      rmSync(file, options) {
        if (file === locked) throw new Error('Fixture file is locked');
        fs.rmSync(file, options);
      },
    });
    fs.writeFileSync(cache, savedAccount('Older fixture'));
    assert.equal((await call('auth:status')).signedIn, true);
    fs.writeFileSync(cache + '.tmp', 'Interrupted fixture write');
    locked = cache + suffix;

    const result = await call('auth:signOut');
    const status = await call('auth:status');
    assert.equal(result.signedIn, false);
    assert.equal(status.signedIn, false);
    assert.equal(status.cleanupPending, true);
    assert.equal(fs.existsSync(locked), true);
    assert.equal(fs.existsSync(cache + (suffix ? '' : '.tmp')), false);

    locked = undefined;
    assert.equal((await call('auth:signOut')).cleanupPending, false);
    assert.equal((await call('auth:status')).signedIn, false);
    assert.equal(fs.existsSync(cache), false);
    assert.equal(fs.existsSync(cache + '.tmp'), false);
  });
}

for (const suffix of ['', '.tmp']) {
  test(suffix ? 'a leftover temporary file keeps cleanup pending after reopening' :
    'a refused deletion keeps the saved account signed out after closing and reopening', async (t) => {
    let locked;
    const failWhileLocked = (file, options) => {
      if (file === locked) throw Object.assign(new Error('File is locked'), { code: 'EBUSY' });
      fs.rmSync(file, options);
    };
    const first = await offlineAuth(t, { rmSync: failWhileLocked });
    fs.writeFileSync(first.cache, savedAccount('Older fixture'));
    assert.equal((await first.call('auth:status')).signedIn, true);
    fs.copyFileSync(first.cache, first.cache + '.tmp');
    locked = first.cache + suffix;
    const removal = first.call('auth:signOut');
    first.window.close();
    assert.equal((await removal).cleanupPending, true);
    assert.equal(fs.existsSync(locked), true);

    let startup;
    const second = await offlineAuth(t, {
      profile: first.profile, rmSync: failWhileLocked, signIn: async () => 'New fixture',
      onAccountChanged: (status) => { startup = status; },
    });
    second.window.webContents.emit('did-finish-load');
    const status = await second.call('auth:status');
    assert.equal(status.signedIn, false);
    assert.equal(status.cleanupPending, true);
    assert.equal(startup?.cleanupPending, true);
    assert.equal((await second.call('auth:signIn')).signedIn, false);
    assert.equal(second.opened.length, 0);

    locked = undefined;
    assert.equal((await second.call('auth:signOut')).cleanupPending, false);
    assert.equal(fs.existsSync(first.cache), false);
    assert.equal(fs.existsSync(first.cache + '.tmp'), false);
    const third = await offlineAuth(t, { profile: first.profile, signIn: async () => 'New fixture' });
    assert.equal((await third.call('auth:status')).signedIn, false);
    assert.equal((await third.call('auth:signIn')).account.name, 'New fixture');
  });
}

test('sign-out reports when the profile refused both recording and removing the saved sign-in', async (t) => {
  let blocked = false;
  const { call, cache } = await offlineAuth(t, {
    writeFileSync(file, ...args) {
      if (blocked) throw Object.assign(new Error('Profile refused the write'), { code: 'EACCES' });
      fs.writeFileSync(file, ...args);
    },
    rmSync(file, options) {
      if (blocked) throw Object.assign(new Error('Profile refused removal'), { code: 'EACCES' });
      fs.rmSync(file, options);
    },
  });
  fs.writeFileSync(cache, savedAccount('Older fixture'));
  assert.equal((await call('auth:status')).signedIn, true);
  blocked = true;
  const status = await call('auth:signOut');
  assert.equal(status.signedIn, false);
  assert.equal(status.cleanupPending, true);
  assert.equal(status.cleanupUnconfirmed, true);
  assert.equal(fs.existsSync(cache), true);
  blocked = false;
  assert.equal((await call('auth:signOut')).cleanupPending, false);
});

test('Microsoft callback pages send the user back to the app for the result', async (t) => {
  let pages;
  const { call } = await offlineAuth(t, {
    onBrowserPage: (...templates) => { pages = templates; },
    signIn: async () => 'Test account',
  });
  assert.equal((await call('auth:signIn')).signedIn, true);
  for (const html of pages) {
    assert.match(html, /return to the <strong>Evernote to OneNote<\/strong> app to see the result/i);
    assert.doesNotMatch(html, /signed in|sign.in didn.t complete/i);
  }
});

test('main rejects import during sign-out and sign-out during import', async () => {
  const remove = deferred();
  const finish = deferred();
  let started = 0;
  let holdImport = false;
  let removals = 0;
  const { call } = await fakeMain({
    auth: {
      getAuthenticatedToken: async () => 'offline-fixture',
      getSignedInAccount: async () => ({ name: 'Test account' }),
      clearSavedSession: async () => { removals++; return remove.promise; },
    },
    runImport: () => {
      started++;
      return holdImport ? finish.promise : Promise.resolve({});
    },
  });
  await call('auth:status');
  const args = { enexPath: 'notes.enex', sectionId: 'section' };
  const signOut = call('auth:signOut');
  const status = await call('auth:status');
  assert.equal(status.phase, 'signing-out');
  const tooSoon = await call('import:start', args);
  assert.equal(tooSoon.ok, false);
  assert.match(tooSoon.error, /sign.out.*finish/i);
  assert.equal(started, 0);
  remove.resolve({ cleanupPending: false });
  await signOut;
  assert.equal((await call('import:start', args)).ok, false);

  await call('auth:signIn');
  holdImport = true;
  const run = call('import:start', args);
  const blocked = await call('auth:signOut');
  assert.match(blocked.error, /import before signing out/i);
  assert.equal(blocked.signedIn, true);
  assert.equal(removals, 1);
  finish.resolve({});
  assert.equal((await run).ok, true);
});

test('older sign-in protection retries on the next cache hit until it works', async (t) => {
  let replacementAllowed = false;
  const statuses = [];
  const { call, cache, savedName } = await offlineAuth(t, {
    onAccountChanged: (status) => statuses.push(status),
    renameSync(from, to) {
      if (!replacementAllowed) throw new Error('Fixture file is locked');
      fs.renameSync(from, to);
    },
  });
  const original = savedAccount('Older fixture');
  fs.writeFileSync(cache, original);
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = await call('auth:status');
    assert.equal(status.signedIn, true);
    assert.equal(status.storageWarning, 'older-sign-in');
    assert.equal(fs.readFileSync(cache, 'utf8'), original);
  }
  replacementAllowed = true;
  assert.equal((await call('onenote:notebooks')).length, 1);
  assert.equal(savedName(), 'Older fixture');
  assert.equal(statuses.at(-1).signedIn, true);
  assert.equal(statuses.at(-1).storageWarning, undefined);
  assert.equal((await call('auth:status')).storageWarning, undefined);
});
