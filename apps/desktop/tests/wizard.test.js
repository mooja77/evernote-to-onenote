'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const renderer = path.resolve(__dirname, '../src/renderer');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');

function startWizard(overrides = {}) {
  const elements = new Map(Array.from(html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/g), (match) => [
    match[2], element(match[0].includes(' hidden'), match[0].includes(' disabled')),
  ]));
  let progress;
  const api = {
    authStatus: async () => ({ signedIn: false }),
    signIn: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    pickEnex: async () => ({ path: 'example.enex', name: 'example.enex', sizeBytes: 255 }),
    listNotebooks: async () => [],
    onAccountChanged() {},
    onImportProgress: (listen) => { progress = listen; },
    ...overrides,
  };
  vm.runInNewContext(script, {
    api,
    document: {
      getElementById: (id) => elements.get(id),
      querySelectorAll: () => [],
      createElement: () => element(),
    },
  });
  return { elements, click: (id) => elements.get(id).click(), progress: (event) => progress(event) };
}

function element(hidden = false, disabled = false) {
  const events = {};
  return {
    hidden,
    disabled,
    children: [],
    attributes: {},
    set textContent(value) { this.text = value; this.children.length = 0; },
    get textContent() { return this.text || ''; },
    innerHTML: '',
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector: () => null,
    setAttribute(name, value) { this.attributes[name] = value; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, fn) { events[name] = fn; },
    click() { if (!this.disabled) return events.click?.(); },
    change() { return events.change?.(); },
    focus() {},
  };
}

test('first launch starts with the Evernote file and asks for Microsoft sign-in after picking it', async () => {
  let statusChecks = 0;
  const { elements, click } = startWizard({
    authStatus: async () => {
      statusChecks++;
      return { signedIn: false };
    },
  });
  assert.equal(elements.get('step-file').hidden, false);
  assert.equal(elements.get('step-signin').hidden, true);
  assert.equal(statusChecks, 0);
  await click('btn-pick');
  await click('btn-file-next');
  assert.equal(elements.get('step-signin').hidden, false);
  await click('btn-signin');
  assert.equal(elements.get('step-section').hidden, false);
});

test('the wizard explains when an older saved sign-in could not be protected', async () => {
  const { elements, click } = startWizard({
    authStatus: async () => ({
      signedIn: true, account: { name: 'Test account' }, storageWarning: 'older-sign-in',
    }),
    signOut: async () => ({ signedIn: false }),
  });
  await click('btn-pick');
  await click('btn-file-next');
  assert.equal(elements.get('step-section').hidden, false);
  const notice = elements.get('signin-storage-warning');
  assert.ok(notice, 'Expected a sign-in storage notice');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /signed in.*older saved sign-in/i);
  await click('btn-signout');
  assert.equal(notice.hidden, true);
});

test('the wizard asks the user to retry when Sign out cannot remove the saved sign-in', async () => {
  let attempts = 0;
  const { elements, click } = startWizard({
    authStatus: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    signOut: async () => {
      if (++attempts === 1) return { signedIn: false, cleanupPending: true };
      return { signedIn: false };
    },
  });
  await click('btn-pick');
  await click('btn-file-next');
  await click('btn-signout');
  const error = elements.get('signout-error');
  assert.ok(error);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /signed out.*file.*try again/i);
  assert.equal(elements.get('account-bar').hidden, true);
  assert.equal(elements.get('btn-signin').disabled, true);
  assert.equal(elements.get('btn-signout-retry').hidden, false);
  await click('btn-signout-retry');
  assert.equal(error.hidden, true);
  assert.equal(elements.get('step-signin').hidden, false);
});

test('progress counts completed notes and a stopped import can continue in the same section', async () => {
  const calls = [];
  let reads = 0;
  let finish;
  const { elements, click, progress } = startWizard({
    authStatus: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    listNotebooks: async () => [{ id: 'nb', name: 'Notebook', sections: [{ id: 'sec', name: 'Section' }] }],
    startImport: (args) => {
      calls.push(args);
      return new Promise((resolve) => { finish = resolve; });
    },
    openOneNote: async (sectionId) => { reads++; assert.equal(sectionId, 'sec'); },
  });
  await click('btn-pick');
  await click('btn-file-next');
  const notebook = elements.get('notebooks').children[0];
  const radio = notebook.children[1].children[0].children[0];
  radio.change();
  const first = click('btn-start');
  assert.equal(elements.get('account-bar').hidden, true);
  assert.equal(elements.get('btn-signout').disabled, true);
  progress({ phase: 'start', total: 2500 });
  progress({ phase: 'note', status: 'importing', current: 1, total: 2500, title: 'First note' });
  assert.equal(elements.get('progress-line').textContent, '0 of 2,500 notes checked');
  assert.equal(elements.get('progressbar').attributes['aria-valuenow'], '0');
  progress({ phase: 'note', status: 'imported', current: 1, total: 2500, title: 'First note' });
  assert.equal(elements.get('progress-line').textContent, '1 of 2,500 notes checked');
  finish({ ok: true, summary: { total: 2500, imported: 1, skipped: 0, failed: 0, cancelled: true, errors: [] } });
  await first;
  assert.equal(elements.get('btn-retry').textContent, 'Continue import');
  assert.equal(elements.get('btn-retry').hidden, false);
  assert.match(elements.get('done-destination').textContent, /Notebook.*Section/);
  await click('btn-open-onenote');
  assert.equal(reads, 1);
  const retry = click('btn-retry');
  assert.equal(calls.length, 2);
  assert.deepEqual({ ...calls[1] }, { enexPath: 'example.enex', sectionId: 'sec' });
  finish({ ok: true, summary: { total: 2500, imported: 1, skipped: 1, failed: 6, cancelled: false,
    errors: Array.from({ length: 6 }, (_, index) => ({ index: index + 1, title: 'Problem ' + index, message: '413' })) } });
  await retry;
  assert.equal(elements.get('done-error-list').children.length, 6);
  assert.match(elements.get('done-error-list').children[5].textContent, /Problem 5.*attachment/);
  assert.equal(elements.get('btn-retry').hidden, false);
});

test('choosing a matching note copies only that note in the current export and section', async () => {
  const calls = [];
  const { elements, click } = startWizard({
    authStatus: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    listNotebooks: async () => [{ id: 'nb', name: 'Notebook', sections: [{ id: 'sec', name: 'Section' }] }],
    startImport: async (args) => {
      calls.push({ ...args });
      if (args.copyKey) {
        return { ok: true, summary: { total: 1, imported: 1, skipped: 0, failed: 0, errors: [] } };
      }
      return { ok: true, summary: { total: 3, imported: 0, skipped: 0, failed: 3, errors: [
        { index: 1, title: 'Matching note', message: 'This note matches a page from another export.',
          copyKey: 'specific-export-section-note' },
        { index: 2, title: 'Storage problem', message: '507' },
        { index: 3, title: 'Another match', message: 'This note matches a page from another export.',
          copyKey: 'another-export-section-note' },
      ] } };
    },
  });
  await click('btn-pick');
  await click('btn-file-next');
  elements.get('notebooks').children[0].children[1].children[0].children[0].change();
  await click('btn-start');
  assert.equal(elements.get('done-error-details').open, true);
  assert.equal(elements.get('btn-open-onenote').hidden, false);
  const choice = elements.get('done-error-list').children[0].children[1];
  assert.equal(choice.textContent, 'Copy this note');
  await choice.click();
  const remaining = elements.get('done-error-list').children.map((item) => item.textContent);
  assert.equal(remaining.length, 2);
  assert.match(remaining[0], /Storage problem/);
  assert.match(remaining[1], /Another match/);
  assert.match(elements.get('done-line').textContent, /2 need attention/);
  assert.equal(elements.get('btn-retry').hidden, false);
  assert.equal(elements.get('btn-retry').textContent, 'Retry unfinished notes');
  await click('btn-retry');
  assert.deepEqual(calls, [
    { enexPath: 'example.enex', sectionId: 'sec' },
    { enexPath: 'example.enex', sectionId: 'sec', copyKey: 'specific-export-section-note' },
    { enexPath: 'example.enex', sectionId: 'sec' },
  ]);
});

test('Stop waiting still shows the account if sign-in completes', async () => {
  let finish;
  const { elements, click } = startWizard({
    signIn: () => new Promise((resolve) => { finish = resolve; }),
  });
  await click('btn-pick');
  await click('btn-file-next');
  const pending = click('btn-signin');
  await click('btn-signin-cancel');
  finish({ signedIn: true, account: { name: 'Offline account' } });
  await pending;
  assert.equal(elements.get('account-bar').hidden, false);
  assert.equal(elements.get('btn-signout').hidden, false);
  assert.match(elements.get('account-who').textContent, /signed in as Offline account/i);
});

test('the wizard blocks Start import while Sign out is pending', async () => {
  let finish;
  let imports = 0;
  const { elements, click } = startWizard({
    authStatus: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    listNotebooks: async () => [{ id: 'nb', name: 'Notebook', sections: [{ id: 'sec', name: 'Section' }] }],
    signOut: () => new Promise((resolve) => { finish = resolve; }),
    startImport: async () => { imports++; return { ok: false }; },
  });
  await click('btn-pick');
  await click('btn-file-next');
  elements.get('notebooks').children[0].children[1].children[0].children[0].change();
  assert.equal(elements.get('btn-start').disabled, false);
  const signingOut = click('btn-signout');
  assert.equal(elements.get('btn-start').disabled, true);
  assert.equal(elements.get('import-signout-wait').hidden, false);
  await click('btn-start');
  finish({ signedIn: false });
  await signingOut;
  assert.equal(imports, 0);
  assert.equal(elements.get('import-signout-wait').hidden, true);
});
