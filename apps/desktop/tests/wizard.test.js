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
  const elements = new Map(Array.from(html.matchAll(/<([a-z]+)\b[^>]*\bid="([^"]+)"[^>]*>/g), (match) => [
    match[2], element(match[0].includes(' hidden'), match[0].includes(' disabled')),
  ]));
  let progress;
  const api = {
    authStatus: async () => ({ signedIn: false }),
    signIn: async () => ({ signedIn: true, account: { name: 'Test account' } }),
    pickEnex: async () => ({ path: 'example.enex', name: 'example.enex', sizeBytes: 255 }),
    listNotebooks: async () => [],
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
    textContent: '',
    innerHTML: '',
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector: () => null,
    setAttribute(name, value) { this.attributes[name] = value; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, fn) { events[name] = fn; },
    click() { if (!this.disabled) return events.click?.(); },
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
