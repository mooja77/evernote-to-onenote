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
  let focused;
  for (const el of elements.values()) el.focus = () => { focused = el; };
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
      get activeElement() { return focused; },
      getElementById: (id) => elements.get(id),
      querySelectorAll: () => [],
      createElement: () => element(),
    },
  });
  return { elements, focused: () => focused, click: (id) => elements.get(id).click(), progress: (event) => progress(event) };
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
    input() { return events.input?.(); },
    contains(node) { return this.children.some((child) => child === node || child.contains(node)); },
    scrollIntoView() {},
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
  assert.match(error.textContent, /signed out.*keep trying.*saved sign-in/i);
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

function pendingReply() {
  let resolve, reject;
  const promise = new Promise((done, refuse) => { resolve = done; reject = refuse; });
  return { promise, resolve, reject };
}

const destinationAccount = { signedIn: true, account: { name: 'Test account' } };
const destinationNotebooks = [{ id: 'nb', name: 'Notebook', sections: [
  { id: 'existing', name: 'Existing section' }, { id: 'created', name: 'New section' },
] }];

async function openDestination(wizard) {
  await wizard.click('btn-pick');
  await wizard.click('btn-file-next');
}

async function openSectionDraft(wizard, name) {
  await wizard.click('btn-new-section-toggle');
  wizard.elements.get('new-section-notebook').value = 'nb';
  const input = wizard.elements.get('new-section-name');
  input.value = name;
  return input;
}

test('a pending create preserves the next draft and blocks both refresh and a second create', async () => {
  const reply = pendingReply();
  let loads = 0, creates = 0;
  const wizard = startWizard({
    authStatus: async () => destinationAccount,
    listNotebooks: async () => { loads++; return destinationNotebooks; },
    createSection: () => { creates++; return reply.promise; },
  });
  await openDestination(wizard);
  const input = await openSectionDraft(wizard, 'First section');
  const saving = wizard.click('btn-create-section');
  input.value = 'Next section';
  await wizard.click('btn-section-refresh');
  const duplicate = wizard.click('btn-create-section');
  reply.resolve({ id: 'created' });
  await Promise.all([saving, duplicate]);
  assert.equal(input.value, 'Next section');
  assert.equal(wizard.elements.get('new-section-form').hidden, false);
  assert.equal(creates, 1);
  assert.equal(loads, 1);
});

test('a refused create leaves a reopened section form and its newer draft alone', async () => {
  const reply = pendingReply();
  const wizard = startWizard({
    authStatus: async () => destinationAccount,
    listNotebooks: async () => destinationNotebooks,
    createSection: () => reply.promise,
  });
  await openDestination(wizard);
  await openSectionDraft(wizard, 'First section');
  const saving = wizard.click('btn-create-section');
  await wizard.click('btn-section-back');
  await wizard.click('btn-file-next');
  const input = await openSectionDraft(wizard, 'Next section');
  reply.reject(new Error('Fixture refusal'));
  await saving;
  assert.equal(wizard.elements.get('new-section-msg').hidden, true);
  assert.equal(wizard.elements.get('new-section-form').hidden, false);
  assert.equal(input.value, 'Next section');
});

test('a refused create cannot report an error against an edited draft', async () => {
  const reply = pendingReply();
  const wizard = startWizard({
    authStatus: async () => destinationAccount,
    listNotebooks: async () => destinationNotebooks,
    createSection: () => reply.promise,
  });
  await openDestination(wizard);
  const input = await openSectionDraft(wizard, 'First section');
  const saving = wizard.click('btn-create-section');
  input.value = '';
  reply.reject(new Error('Fixture refusal'));
  await saving;
  assert.equal(wizard.elements.get('new-section-msg').hidden, true);
  assert.equal(wizard.elements.get('new-section-form').hidden, false);
});

test('Refresh reuses the active notebook load', async () => {
  const reply = pendingReply();
  let loads = 0;
  const wizard = startWizard({
    authStatus: async () => destinationAccount,
    listNotebooks: () => { loads++; return reply.promise; },
  });
  const loading = openDestination(wizard);
  await new Promise(setImmediate);
  const refresh = wizard.click('btn-section-refresh');
  reply.resolve(destinationNotebooks);
  await Promise.all([loading, refresh]);
  assert.equal(loads, 1);
  assert.equal(wizard.elements.get('notebooks').hidden, false);
});

test('returning waits for the old notebook load before fetching for the new view', async () => {
  const old = pendingReply();
  let loads = 0;
  const wizard = startWizard({
    authStatus: async () => destinationAccount,
    listNotebooks: () => ++loads === 1 ? old.promise : Promise.resolve(destinationNotebooks),
  });
  const loading = openDestination(wizard);
  await new Promise(setImmediate);
  await wizard.click('btn-section-back');
  const returning = wizard.click('btn-file-next');
  await new Promise(setImmediate);
  const callsWhileOldLoadIsPending = loads;
  old.reject(new Error('Old refusal'));
  await Promise.all([loading, returning]);
  assert.equal(callsWhileOldLoadIsPending, 1);
  assert.equal(loads, 2);
  assert.equal(wizard.elements.get('section-error').hidden, true);
  assert.equal(wizard.elements.get('notebooks').hidden, false);
});

test('sample opening leaves the file and focus alone and gives inline recovery', async () => {
  let reject, requests = 0;
  const wizard = startWizard({ openResource: (key) => {
    assert.equal(key, 'example');
    requests++;
    return new Promise((resolve, refuse) => { reject = refuse; });
  } });
  const button = wizard.elements.get('btn-safe-example');
  button.focus();
  const first = wizard.click('btn-safe-example');
  const second = wizard.click('btn-safe-example');
  reject(new Error('refused'));
  await Promise.allSettled([first, second]);
  assert.equal(requests, 1);
  assert.equal(wizard.focused(), button);
  assert.match(wizard.elements.get('sample-status')?.textContent || '', /Couldn.t open the sample/);

  const late = wizard.click('btn-safe-example');
  assert.equal(button.textContent, 'Opening sample…');
  await wizard.click('btn-pick');
  await wizard.click('btn-file-next');
  reject(new Error('late'));
  await late;
  assert.equal(wizard.elements.get('file-name').textContent, 'example.enex (1 KB)');
  assert.equal(wizard.elements.get('step-signin').hidden, false);
  assert.equal(wizard.elements.get('sample-status').textContent, '');
});

async function sectionWizard(createSection) {
  let loads = 0;
  const wizard = startWizard({
    authStatus: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    listNotebooks: async () => {
      loads++;
      return [{ id: 'nb', name: 'Notebook', sections: [
        { id: 'existing', name: 'Existing' }, { id: 'created', name: 'Section A' },
      ] }];
    },
    createSection,
  });
  await wizard.click('btn-pick');
  await wizard.click('btn-file-next');
  await wizard.click('btn-new-section-toggle');
  const get = (id) => wizard.elements.get(id);
  get('new-section-notebook').value = 'nb';
  get('new-section-name').value = 'Section A';
  return { ...wizard, get, loads: () => loads };
}

test('a late create preserves a newer name, notebook, destination and focus', async () => {
  let finish;
  const w = await sectionWizard(() => new Promise(resolve => { finish = resolve; }));
  const pending = w.click('btn-create-section');
  w.get('new-section-name').value = 'Section B';
  w.get('new-section-name').input();
  w.get('new-section-notebook').value = 'other';
  w.get('new-section-notebook').change();
  w.get('notebooks').children[0].children[1].children[0].children[0].change();
  w.get('new-section-name').focus();
  finish({ id: 'created' });
  await pending;
  assert.equal(w.get('new-section-name').value, 'Section B');
  assert.equal(w.get('new-section-notebook').value, 'other');
  assert.equal(w.focused(), w.get('new-section-name'));
  assert.equal(w.loads(), 1);
  assert.match(w.get('dest-summary').textContent, /Existing/);
  assert.equal(w.get('new-section-msg').hidden, true);
});

test('a create resolved after Back leaves the file step and newer name alone', async () => {
  let finish;
  const w = await sectionWizard(() => new Promise(resolve => { finish = resolve; }));
  const pending = w.click('btn-create-section');
  w.get('new-section-name').value = 'Section B';
  await w.click('btn-section-back');
  finish({ id: 'created' });
  await pending;
  assert.equal(w.get('step-file').hidden, false);
  assert.equal(w.get('new-section-name').value, 'Section B');
  assert.equal(w.loads(), 1);
});

test('create distinguishes refusal and uncertainty, then selects confirmed unchanged draft', async () => {
  const cases = [
    [async () => ({ refused: true }), 'Couldn’t create the section. Check the notebook and try again.'],
    [async () => { throw new Error('lost'); }, 'Click Refresh and check whether the section was created before trying again.'],
  ];
  for (const [result, message] of cases) {
    const w = await sectionWizard(result);
    await w.click('btn-create-section');
    assert.equal(w.get('new-section-name').value, 'Section A');
    assert.equal(w.get('new-section-msg').textContent, message);
  }
  const w = await sectionWizard(async () => ({ id: 'created' }));
  const button = w.get('btn-create-section');
  button.focus();
  await w.click('btn-create-section');
  assert.equal(w.get('new-section-name').value, '');
  assert.equal(w.focused(), button);
  assert.match(w.get('dest-summary').textContent, /Section A/);
  assert.equal(w.get('step-section').hidden, false);
});

test('finding an existing section leaves no new-section claim on a newer draft', async () => {
  let finish;
  const w = await sectionWizard(() => new Promise(resolve => { finish = resolve; }));
  const pending = w.click('btn-create-section');
  w.get('new-section-name').value = 'Section B';
  w.get('new-section-name').input();
  finish({ id: 'existing', alreadyExists: true });
  await pending;
  assert.equal(w.get('new-section-name').value, 'Section B');
  assert.equal(w.get('new-section-msg').hidden, true);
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
