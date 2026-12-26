'use strict';

// Import orchestration for the desktop app. Delegates per-note import work to
// the engine's import core while keeping a section-scoped record of what
// was sent and which writes still need to be checked.

const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  parseEnexFile,
  importNotes,
  loadProgress,
  saveProgress,
  isImported,
  markImported,
  verifyImport,
  OneNoteClient,
} = require('evernote-onenote-engine');

function noteKeys(exportPrefix, notes) {
  const occurrences = new Map();
  return notes.map(({ resources, updated, ...note }) => {
    // The edit timestamp alone does not change anything sent to OneNote.
    const hash = createHash('sha256').update(JSON.stringify(note));
    for (const resource of resources) {
      hash.update(JSON.stringify([resource.mime, resource.fileName]));
      hash.update(createHash('sha256').update(resource.data, 'base64').digest());
    }
    const fingerprint = hash.digest('hex');
    const occurrence = (occurrences.get(fingerprint) || 0) + 1;
    occurrences.set(fingerprint, occurrence);
    return `${exportPrefix}${fingerprint}:${occurrence}`;
  });
}

// Old journals have titles and dates but no content. Hold matching notes for
// review even when the file has since been renamed.
function legacyNotes(progress, pending, sectionId) {
  const prefix = `${sectionId}::`;
  const matches = new Set();
  for (const key of [
    ...Object.keys(pending),
    ...Object.values(progress.files).flatMap((file) => Object.keys(file?.imported || {})),
  ]) {
    if (!key.startsWith(prefix)) continue;
    const filenameEnd = key.indexOf('::', prefix.length);
    if (filenameEnd !== -1) matches.add(key.slice(filenameEnd + 2).replace(/::note-\d+$/, ''));
  }
  return matches;
}

// Index content from older or different exports for review. Only this
// exact export can prove that a page belongs to a particular source note.
function otherFingerprints(keys, exportPrefix, section, oldSection) {
  const fingerprints = new Set();
  for (const key of keys) {
    if (key.startsWith(exportPrefix)) continue;
    if (!key.startsWith(section + ':') && !key.startsWith(oldSection + ':')) continue;
    const match = /:([0-9a-f]{64}):\d+$/.exec(key);
    if (match) fingerprints.add(match[1]);
  }
  return fingerprints;
}

/**
 * Import one .enex file into one existing OneNote section.
 *
 * @param {object}   opts
 * @param {string}   opts.enexPath      absolute path to the .enex file
 * @param {string}   opts.sectionId     target OneNote section id
 * @param {Function} opts.getToken      async (forceRefresh?) => bearer token
 * @param {Function} [opts.onProgress]  receives structured progress events
 * @param {Function} [opts.shouldCancel] () => boolean, checked between notes
 * @param {object}   [opts.client]      optional pre-built OneNoteClient (for tests)
 * @param {string}   [opts.copyKey] an explicitly approved note from a matching export
 * @param {Function} [opts.verifyRecordedPage] one recorded page check (replaceable in tests)
 * @returns {Promise<{total,imported,skipped,failed,cancelled,errors}>}
 */
async function runImport({
  enexPath, sectionId, getToken, onProgress, shouldCancel,
  client = null, copyKey, verifyRecordedPage = verifyImport,
}) {
  const emit = (e) => {
    if (typeof onProgress === 'function') {
      try { onProgress(e); } catch { /* a listener error must not abort the import */ }
    }
  };
  const filename = path.basename(enexPath);

  emit({ phase: 'parsing', file: filename });
  let exportHash;
  const notes = await parseEnexFile(enexPath, {
    onSource: (xml) => { exportHash = createHash('sha256').update(xml).digest('hex'); },
  });
  const progress = loadProgress({ strict: true });
  const pending = progress.pendingDesktopPages ??= {};
  const section = `desktop-v3:${JSON.stringify(sectionId)}`;
  const oldSection = `desktop-v2:${JSON.stringify(sectionId)}`;
  const exportPrefix = `${section}:${exportHash}:`;
  const keys = noteKeys(exportPrefix, notes);
  const selected = copyKey === undefined ? null : keys.indexOf(copyKey);
  if (selected === -1) {
    throw new Error('The export changed since you checked this note. Start the import again to review this file.');
  }
  const completedElsewhere = otherFingerprints([
    ...Object.keys(progress.files[section]?.imported || {}),
    ...Object.keys(progress.files[oldSection]?.imported || {}),
  ], exportPrefix, section, oldSection);
  const pendingElsewhere = otherFingerprints(Object.keys(pending), exportPrefix, section, oldSection);
  const oldNotes = legacyNotes(progress, pending, sectionId);
  const review = new Set(notes.flatMap((note, i) =>
    oldNotes.has(`${note.title || 'Untitled'}::${note.created || ''}`) ? [keys[i]] : []));
  const oneNote = client || new OneNoteClient({ getToken, protectPageWrites: true });

  // Keep the original export keys, but send only the approved note to the engine.
  const selectedNotes = selected === null ? notes : [notes[selected]];
  const total = selectedNotes.length;
  emit({ phase: 'start', total });

  const errors = [];
  const copyChoices = new Set();
  let unverified = 0;
  const uncertain = () => new Error('OneNote page outcome is unknown. Check the destination before retrying.');

  function clearPending(key, failure) {
    const unresolved = pending[key];
    delete pending[key];
    try {
      saveProgress(progress);
    } catch (err) {
      if (unresolved) pending[key] = unresolved;
      throw failure(err);
    }
  }

  const counts = await importNotes({
    notes: selectedNotes,
    filename,
    client: oneNote,
    notebook: { id: null },
    targetSection: { id: sectionId },
    progress,
    noteKeyFn: (_filename, _note, index) => keys[selected ?? index],
    resume: true,
    concurrency: 1,
    shouldCancel: typeof shouldCancel === 'function' ? shouldCancel : () => false,
    isImported: (ledger, _filename, key) =>
      !Object.hasOwn(pending, key) && isImported(ledger, section, key),
    verifyImport: (ledger, _filename, key, graph) =>
      verifyRecordedPage(ledger, section, key, graph, sectionId),
    beforePageWrite: async (key, write) => {
      const fingerprint = key.slice(exportPrefix.length).split(':', 1)[0];
      if (Object.hasOwn(pending, key) || pendingElsewhere.has(fingerprint)) throw uncertain();
      if (review.has(key)) throw new Error('This note matches older import history. Check it in OneNote.');
      if (completedElsewhere.has(fingerprint) && key !== copyKey) {
        copyChoices.add(key);
        throw new Error('This note matches a page from another export or older import history.');
      }
      pending[key] = true;
      try {
        saveProgress(progress);
      } catch {
        delete pending[key];
        throw new Error('Could not save import progress before sending the page.');
      }
      try {
        const created = await write();
        if (!created?.id) throw uncertain();
        return created;
      } catch (err) {
        const status = err.httpStatus;
        if ((status >= 400 && status < 500 && status !== 408) || status === 507) {
          clearPending(key, () => new Error('Could not save import progress before retrying the page.'));
          throw err;
        }
        throw uncertain();
      }
    },
    markImported: (ledger, _filename, key, pageId) => markImported(ledger, section, key, pageId),
    saveProgress: (_ledger, key) => clearPending(key, uncertain),
    onEvent: (e) => {
      const index = selected ?? e.index ?? 0;
      const current = (e.index ?? 0) + 1;
      if (e.type === 'noteStart') {
        emit({ phase: 'note', current, total, title: e.title, status: 'importing' });
      } else if (e.type === 'noteImported') {
        emit({ phase: 'note', current, total, title: e.title, status: 'imported' });
      } else if (e.type === 'noteSkipped' && e.reason !== 'verify-inconclusive') {
        emit({ phase: 'note', current, total, title: e.title, status: 'skipped' });
      } else if (e.type === 'error' || e.reason === 'verify-inconclusive') {
        const failedVerification = e.reason === 'verify-inconclusive';
        if (failedVerification) unverified++;
        const message = failedVerification ? 'Recorded page could not be checked.' : e.message;
        const error = { title: e.title, index: index + 1, message };
        if (copyChoices.has(keys[index])) error.copyKey = keys[index];
        errors.push(error);
        emit({ phase: 'note', current, total, title: e.title, status: 'failed', error: message });
      }
    },
  });

  const result = {
    total,
    imported: counts.succeeded,
    skipped: counts.skipped - unverified,
    failed: counts.failed + unverified,
    cancelled: !!counts.cancelled,
    errors,
  };

  if (counts.cancelled) {
    emit({ phase: 'cancelled', current: total, total, imported: result.imported, skipped: result.skipped, failed: result.failed });
  } else {
    emit({ phase: 'done', total, imported: result.imported, skipped: result.skipped, failed: result.failed });
  }

  return result;
}

module.exports = { runImport };
