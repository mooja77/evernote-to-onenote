'use strict';

// Import orchestration for the desktop app. Delegates per-note import work to
// the engine's import core while keeping a section-scoped record of what
// was sent and which writes still need to be checked.

const path = require('path');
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

// Stable per-note identity for the resume ledger. Scoped by target section
// so that re-importing the same .enex into a DIFFERENT section is not
// mistaken for an already-done note (and silently skipped). Re-importing
// into the SAME section still resolves to the same key — a genuine resume.
function desktopNoteKey(sectionId) {
  return (filename, note) => `${sectionId}::${filename}::${note.title || 'Untitled'}::${note.created || ''}`;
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
 * @param {boolean}  [opts.force]       re-import notes even if the resume
 *                                      ledger already lists them as done
 * @param {object}   [opts.client]      optional pre-built OneNoteClient (for tests)
 * @param {Function} [opts.verifyRecordedPage] one recorded page check (replaceable in tests)
 * @returns {Promise<{total,imported,skipped,failed,cancelled,errors}>}
 */
async function runImport({
  enexPath, sectionId, getToken, onProgress, shouldCancel, force = false,
  client = null, verifyRecordedPage = verifyImport,
}) {
  const emit = (e) => {
    if (typeof onProgress === 'function') {
      try { onProgress(e); } catch { /* a listener error must not abort the import */ }
    }
  };
  const filename = path.basename(enexPath);

  emit({ phase: 'parsing', file: filename });
  const notes = await parseEnexFile(enexPath);
  const total = notes.length;
  const progress = loadProgress({ strict: true });
  const pending = progress.pendingDesktopPages ??= {};
  const oneNote = client || new OneNoteClient({ getToken, protectPageWrites: true });

  emit({ phase: 'start', total });

  const errors = [];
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
    notes,
    filename,
    client: oneNote,
    notebook: { id: null },
    targetSection: { id: sectionId },
    progress,
    noteKeyFn: desktopNoteKey(sectionId),
    resume: !force,
    forceReimport: force,
    concurrency: 1,
    shouldCancel: typeof shouldCancel === 'function' ? shouldCancel : () => false,
    isImported,
    verifyImport: (ledger, file, key, graph) => {
      return ledger.files[file].imported[key].onenote_page_id
        ? verifyRecordedPage(ledger, file, key, graph) : 'unknown';
    },
    beforePageWrite: async (key, write) => {
      if (Object.hasOwn(pending, key)) throw uncertain();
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
    markImported,
    saveProgress: (_ledger, key) => clearPending(key, uncertain),
    onEvent: (e) => {
      const current = (e.index != null ? e.index : 0) + 1;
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
        errors.push({ title: e.title, index: current, message });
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
