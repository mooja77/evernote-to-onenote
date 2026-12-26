'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const source = path.resolve(__dirname, '../src');
const rendererUrl = pathToFileURL(path.join(source, 'renderer', 'index.html')).href;
const main = fs.readFileSync(path.join(source, 'main.js'), 'utf8');

async function fakeMain(overrides = {}) {
  const handlers = new Map();
  const app = new EventEmitter();
  Object.assign(app, {
    requestSingleInstanceLock: () => true,
    getPath: () => path.resolve('fake-profile'),
    whenReady: async () => {},
  });
  const window = new EventEmitter();
  const opened = [];
  const sent = [];
  let closed = false;
  Object.assign(window, {
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      send: (_name, message) => { sent.push(message.phase); },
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
    fs: { mkdirSync() {}, existsSync: () => true },
    './auth-desktop': overrides.auth ?? {},
    './import-runner': { runImport: overrides.runImport },
    'evernote-onenote-engine': {
      OneNoteClient: function () { return overrides.oneNote; },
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
    runImport: (args) => {
      shouldCancel = args.shouldCancel;
      return new Promise((resolve) => { finish = resolve; });
    },
  });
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
