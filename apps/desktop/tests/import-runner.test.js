'use strict';
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

// MUST set the ledger path BEFORE requiring the engine: progress.js binds
// PROGRESS_FILE at module-load time. Unique per process so runs never collide
// and never write into the repo.
const TMP_PROGRESS = path.join(os.tmpdir(), `e2o-desktop-test-${process.pid}.json`);
process.env.E2O_PROGRESS_FILE = TMP_PROGRESS;

const test = require('node:test');
const assert = require('node:assert');
const { runImport } = require('../src/import-runner.js');

function fakeClient() {
  let n = 0;
  return {
    getToken: async () => 'TKN',
    createSection: async (_nb, name) => ({ id: `sec-${name}`, displayName: name }),
    findPageByTitle: async () => null,
    createPage: async () => ({ id: `p-${++n}` }),
    createPageWithAttachments: async () => ({ id: `p-${++n}` }),
    deletePage: async () => {},
  };
}

const SAMPLE_ENEX = path.join(__dirname, 'fixtures', 'sample.enex');

test.beforeEach(() => { try { fs.unlinkSync(TMP_PROGRESS); } catch { /* none */ } });
test.after(() => { try { fs.unlinkSync(TMP_PROGRESS); } catch { /* none */ } });

test('runImport imports the sample enex into a fixed section and reports progress', async () => {
  const phases = [];
  const result = await runImport({
    enexPath: SAMPLE_ENEX,
    sectionId: 'sec-test',
    getToken: async () => 'TKN',
    client: fakeClient(),
    onProgress: (e) => phases.push(e.phase + (e.status ? ':' + e.status : '')),
  });
  assert.ok(result.imported >= 1, 'at least one note imported');
  assert.strictEqual(result.cancelled, false);
  assert.ok(phases.includes('parsing'));
  assert.ok(phases.includes('start'));
  assert.ok(phases.some((p) => p === 'note:imported'));
  assert.ok(phases.includes('done'));
});

test('runImport stops when shouldCancel returns true', async () => {
  const result = await runImport({
    enexPath: SAMPLE_ENEX,
    sectionId: 'sec-test',
    getToken: async () => 'TKN',
    client: fakeClient(),
    shouldCancel: () => true,
    onProgress: () => {},
  });
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(result.imported, 0);
});

test('a later run never sends a page again after Graph may have accepted it', async () => {
  const attempted = [];
  const client = {
    createPage: async (_section, title) => {
      attempted.push(title);
      if (title === 'Project Ideas') throw new Error('Connection closed after upload');
      return { id: title };
    },
  };
  client.createPageWithAttachments = client.createPage;
  const args = {
    enexPath: SAMPLE_ENEX, sectionId: 'sec-test', client,
    verifyRecordedPage: async () => 'exists',
  };
  const first = await runImport(args);
  assert.strictEqual(first.imported, 2);
  assert.strictEqual(first.failed, 1);
  assert.match(first.errors[0].message, /page outcome is unknown/);

  const resumed = await runImport(args);
  assert.strictEqual(resumed.skipped, 2);
  assert.strictEqual(resumed.failed, 1);
  assert.strictEqual(attempted.filter((title) => title === 'Project Ideas').length, 1);
});

test('retry sends a page again after Graph explicitly rejected it and leaves completed pages alone', async () => {
  let rejected = 0;
  let completed = 0;
  const client = {
    createPage: async (_section, title) => {
      if (title === 'Project Ideas') {
        if (++rejected === 1) throw Object.assign(new Error('OneDrive storage full'), { httpStatus: 507 });
      } else {
        completed++;
      }
      return { id: title };
    },
  };
  client.createPageWithAttachments = client.createPage;
  const args = {
    enexPath: SAMPLE_ENEX, sectionId: 'sec-test', client,
    verifyRecordedPage: async () => 'exists',
  };
  const first = await runImport(args);
  assert.strictEqual(first.failed, 1);
  const resumed = await runImport(args);
  assert.strictEqual(resumed.imported, 1);
  assert.strictEqual(resumed.skipped, 2);
  assert.strictEqual(resumed.failed, 0);
  assert.strictEqual(completed, 2);
});

test('a saved page that cannot be checked is shown as needing attention and is not resent', async () => {
  const client = fakeClient();
  const args = { enexPath: SAMPLE_ENEX, sectionId: 'sec-test', client, verifyRecordedPage: async () => 'unknown' };
  const first = await runImport(args);
  client.createPageWithAttachments = client.createPage = () => { assert.fail('sent again'); };
  const resumed = await runImport(args);
  assert.strictEqual(first.imported, 3);
  assert.strictEqual(resumed.imported, 0);
  assert.strictEqual(resumed.skipped, 0);
  assert.strictEqual(resumed.failed, 3);
  assert.match(resumed.errors[0].message, /Recorded page could not be checked/);
});

test('renaming an export keeps verified pages and uncertain writes in the same journal', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2o-renamed-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const renamed = path.join(temp, 'renamed.enex');
  fs.copyFileSync(SAMPLE_ENEX, renamed);
  let writes = 0;
  const client = {
    createPage: async (_section, title) => {
      writes++;
      if (title === 'Project Ideas') throw new Error('Connection closed after upload');
      return { id: title };
    },
  };
  client.createPageWithAttachments = client.createPage;
  const args = { sectionId: 'target', client, verifyRecordedPage: async () => 'exists' };
  const first = await runImport({ ...args, enexPath: SAMPLE_ENEX });
  assert.equal(first.imported, 2);
  const retry = await runImport({ ...args, enexPath: renamed });
  assert.deepEqual([retry.imported, retry.skipped, retry.failed, writes], [0, 2, 1, 3]);
});

test('a different export holds matching notes for review and copies only the notes chosen', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2o-different-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const name = path.basename(SAMPLE_ENEX);
  const changed = path.join(temp, name);
  const original = fs.readFileSync(SAMPLE_ENEX, 'utf8');
  const altered = original.replace(/<en-note>/, '<en-note><p>A different note body</p>')
    .replace('20260115T160000Z', '20261101T120000Z');
  assert.notEqual(altered, original);
  fs.writeFileSync(changed, altered);
  const attempted = [];
  let rejectUnrelated = false;
  const client = {
    createPage: async (_section, title) => {
      attempted.push(title);
      if (rejectUnrelated && title === 'Project Ideas') {
        throw Object.assign(new Error('OneDrive storage full'), { httpStatus: 507 });
      }
      return { id: title };
    },
  };
  client.createPageWithAttachments = client.createPage;
  const args = { sectionId: 'target', client, verifyRecordedPage: async () => 'exists' };
  await runImport({ ...args, enexPath: SAMPLE_ENEX });
  rejectUnrelated = true;
  const result = await runImport({ ...args, enexPath: changed });
  assert.deepEqual([result.imported, result.skipped, result.failed], [0, 0, 3]);
  const [unrelated, first, second] = result.errors;
  assert.equal(unrelated.title, 'Project Ideas');
  assert.equal(unrelated.copyKey, undefined);
  assert.ok(first.copyKey && second.copyKey);

  rejectUnrelated = false;
  attempted.length = 0;
  const approved = await runImport({ ...args, enexPath: changed, copyKey: first.copyKey });
  assert.deepEqual(attempted, [first.title]);
  assert.deepEqual([approved.total, approved.imported, approved.skipped, approved.failed], [1, 1, 0, 0]);

  attempted.length = 0;
  const finishedRetry = await runImport({ ...args, enexPath: changed });
  assert.deepEqual(attempted, [unrelated.title]);
  assert.deepEqual([finishedRetry.imported, finishedRetry.skipped, finishedRetry.failed], [1, 1, 1]);
  assert.equal(finishedRetry.errors[0].copyKey, second.copyKey);

  const changedAgain = path.join(temp, 'changed-again.enex');
  fs.writeFileSync(changedAgain, altered.replace('</en-export>', '\n</en-export>'));
  await assert.rejects(runImport({ ...args, enexPath: changedAgain, copyKey: second.copyKey }),
    /export changed since you checked this note/);
  const retry = await runImport({ ...args, enexPath: changedAgain });
  assert.deepEqual([retry.imported, retry.skipped, retry.failed], [0, 0, 3]);

  const otherDestination = await runImport({ ...args, enexPath: changed, sectionId: 'other' });
  assert.deepEqual([otherDestination.imported, otherDestination.skipped, otherDestination.failed], [3, 0, 0]);
});

test('older completed and pending records require a OneNote check even with a different filename', async () => {
  const { parseEnexFile } = require('evernote-onenote-engine');
  const notes = await parseEnexFile(SAMPLE_ENEX);
  const oldName = 'old-name.enex';
  const key = (note) => ['target', oldName, note.title, note.created].join('::');
  fs.writeFileSync(TMP_PROGRESS, JSON.stringify({
    version: 2,
    files: { [oldName]: { imported: { [key(notes[0])]: { onenote_page_id: 'p-old' } } } },
    pendingDesktopPages: { [key(notes[1])]: true },
  }));
  const result = await runImport({
    enexPath: SAMPLE_ENEX, sectionId: 'target', client: fakeClient(),
    verifyRecordedPage: async () => assert.fail('an old record cannot verify note content'),
  });
  assert.deepEqual([result.imported, result.skipped, result.failed], [1, 0, 2]);
  assert.ok(result.errors.every(({ message }) => /older import history/.test(message)));
});

test('content-only desktop history cannot verify a note from a specific export', async () => {
  const { createHash } = require('node:crypto');
  const { parseEnexFile } = require('evernote-onenote-engine');
  const [{ resources, updated, ...note }] = await parseEnexFile(SAMPLE_ENEX);
  const hash = createHash('sha256').update(JSON.stringify(note));
  for (const resource of resources) {
    hash.update(JSON.stringify([resource.mime, resource.fileName]));
    hash.update(createHash('sha256').update(resource.data, 'base64').digest());
  }
  const scope = 'desktop-v2:"target"';
  const imported = { [scope + ':' + hash.digest('hex') + ':1']: { onenote_page_id: 'p-old' } };
  fs.writeFileSync(TMP_PROGRESS, JSON.stringify({ version: 2, files: { [scope]: { imported } } }));
  const result = await runImport({
    enexPath: SAMPLE_ENEX, sectionId: 'target', client: fakeClient(),
    verifyRecordedPage: async () => assert.fail('content-only history is ambiguous'),
  });
  assert.deepEqual([result.imported, result.skipped, result.failed], [2, 0, 1]);
  assert.ok(result.errors[0].copyKey);
});
