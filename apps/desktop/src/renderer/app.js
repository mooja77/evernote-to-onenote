'use strict';

// Renderer — the wizard. Talks to the main process only through window.api
// (see preload.js). No Node, no network here.

const $ = (id) => document.getElementById(id);
const STEPS = { 1: 'step-file', 2: 'step-signin', 3: 'step-section', 4: 'step-import', 5: 'step-done' };

const state = { enexPath: null, enexName: null, sectionId: null, sectionLabel: null };
let accountStatus = { signedIn: false };
let step = 1;
let stepVersion = 0;
let signOutPending = false;
let destinationRequest;
let queuedNotebookView;
let sectionDraftVersion = 0;
let sampleOpening = false;
let sampleVersion = 0;
let openingOneNote = false;
let openOneNoteAttempt = 0;

const OPEN_ONENOTE_LABEL = 'Opening OneNote…';
const OPEN_NOTEBOOKS_ERROR = 'Open the OneNote app to see your notebooks.';
const OPEN_SECTION_ERROR = 'Open the OneNote app and find the section shown above.';

function restoreOpenOneNoteButton(button, label) {
  button.setAttribute('aria-disabled', 'false');
  button.setAttribute('aria-busy', 'false');
  button.textContent = label;
}

function resetOpenOneNote() {
  openOneNoteAttempt++;
  restoreOpenOneNoteButton($('btn-open-onenote'), 'Open in OneNote');
  restoreOpenOneNoteButton($('btn-open-notebooks'), 'Open OneNote');
  showError('done-open-error', '');
  if ($('section-error').textContent === OPEN_NOTEBOOKS_ERROR) {
    showError('section-error', '');
  }
}

async function openOneNoteFrom({ buttonId, defaultLabel, stepId, errorId, errorMessage, sectionId }) {
  if (openingOneNote) return;
  const button = $(buttonId);
  const attempt = ++openOneNoteAttempt;
  openingOneNote = true;
  showError('done-open-error', '');
  if (errorId === 'section-error' && $(errorId).textContent === OPEN_NOTEBOOKS_ERROR) {
    showError(errorId, '');
  }
  button.setAttribute('aria-disabled', 'true');
  button.setAttribute('aria-busy', 'true');
  button.textContent = OPEN_ONENOTE_LABEL;
  try {
    if (sectionId === undefined) {
      await api.openOneNote();
    } else {
      await api.openOneNote(sectionId);
    }
  } catch {
    if (attempt === openOneNoteAttempt && !$(stepId).hidden) {
      showError(errorId, errorMessage);
    }
  } finally {
    openingOneNote = false;
    if (attempt === openOneNoteAttempt && !$(stepId).hidden) {
      restoreOpenOneNoteButton(button, defaultLabel);
    }
  }
}

function clearSampleStatus() {
  sampleVersion++;
  $('sample-status').textContent = '';
}

function goStep(n) {
  if (step === 3 && n !== 3) $('new-section-form').hidden = true;
  step = n;
  stepVersion++;
  clearSampleStatus();
  resetOpenOneNote();
  showError('new-section-msg', '');
  for (const id of Object.values(STEPS)) $(id).hidden = true;
  $(STEPS[n]).hidden = false;
  document.querySelectorAll('.stepper .step').forEach((el) => {
    const s = Number(el.dataset.step);
    el.classList.toggle('active', s === n);
    el.classList.toggle('done', s < n);
  });
  renderAccount();
  // Move focus to the new step's heading — keyboard and screen-reader users
  // otherwise lose their place when the card swaps out under them.
  const h = $(STEPS[n]).querySelector('h2');
  if (h) { h.setAttribute('tabindex', '-1'); h.focus(); }
}

function humanSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return ` (${mb.toFixed(1)} MB)`;
  return ` (${Math.max(1, Math.round(bytes / 1024))} KB)`;
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message;
  el.hidden = !message;
}

// Turn a raw/technical error into something a non-technical user can act on.
function friendlyError(raw, context) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('export changed since you checked this note')) {
    return 'The Evernote file changed. Start the import again to check the notes in this file.';
  }
  if (s.includes('page outcome is unknown')) {
    return 'OneNote may already have this page. Open the destination and check. If it is missing, export just this note and import it into a new section.';
  }
  if (s.includes('matches a page from another export')) {
    return 'Check the destination in OneNote. Choose Copy this note if you want a separate page.';
  }
  if (s.includes('older import history')) {
    return 'Open the destination and check this note. If it is missing, export just this note and import it into a new section.';
  }
  if (s.includes('recorded page could not be checked')) {
    return 'The app could not check this page in OneNote. Check your connection or sign in again, then retry.';
  }
  if (s.includes('could not save import progress')) {
    return 'This computer could not save import progress. Free some space, then try again.';
  }
  if (s.includes('saved import history could not be read')) {
    return 'The app could not read its saved import history. Check the destination for pages already added before importing any more notes.';
  }
  if (s.includes('not signed in') || /\b401\b|authentication failed/.test(s)) {
    return 'Sign in to Microsoft again, then return to this file and section.';
  }
  if (s.includes('30102')) {
    return 'This OneNote section is full. Check which notes are missing, then import those notes into a new section.';
  }
  if (context === 'import') {
    if (s === 'wait for sign-out to finish before starting an import.' ||
        s === 'sign in to microsoft before starting an import.') return raw;
    if (s.includes('enex file too large') || s.includes('not enough free memory')) {
      return 'This Evernote file is too large to open here. In Evernote, export a smaller group of notes as ENEX and choose that file.';
    }
    if (s.includes('not a valid evernote export') || s.includes('corrupt note') || s.includes('unclosed')) {
      return 'This Evernote file could not be read. Export the notes again as ENEX, then choose the new file.';
    }
    if (s.includes('valid evernote .enex') || s.includes('enoent')) {
      return 'The Evernote file could not be found. Choose it again.';
    }
  }
  if (s.includes('econn') || s.includes('enotfound') || s.includes('etimedout') ||
      s.includes('network') || s.includes('getaddrinfo') || s.includes('fetch failed') ||
      s.includes('socket') || s.includes('dns')) {
    return 'Could not reach Microsoft. Check your internet connection and try again.';
  }
  if (s.includes('429') || s.includes('rate limit')) {
    return 'Microsoft is busy right now. Wait a minute, then try again.';
  }
  if (s.includes('507') || s.includes('storage')) {
    return 'Your OneDrive storage is full. Free up some space, then try again.';
  }
  if (context === 'note') {
    if (s.includes('413') || s.includes('too large')) {
      return 'This note is too large for OneNote. Save a copy of its attachments, then try a smaller export of the note.';
    }
    return 'OneNote could not add this page. Try again. If it still fails, export this note on its own and check it in Evernote.';
  }
  if (context === 'load') {
    return 'Could not load your OneNote. Check your connection and click Refresh.';
  }
  if (context === 'createsection') {
    return 'Could not create the section. Choose another notebook or try again.';
  }
  if (context === 'import') {
    return 'Check your connection, then try the import again.';
  }
  if (/consent|access_denied|aadsts65001/.test(s)) {
    return 'Microsoft did not grant access. Try again and check the account and permissions on the Microsoft page.';
  }
  return 'Sign-in did not finish. Return from the Microsoft page and try again.';
}

function showAccount(status) {
  if (!status || status.superseded || status.revision < accountStatus.revision) return;
  accountStatus = status;
  renderAccount();
}

function renderAccount() {
  const { phase, signedIn, account, storageWarning, cleanupPending, cleanupUnconfirmed } = accountStatus;
  const signingIn = phase === 'signing-in';
  const signingOut = phase === 'signing-out';
  const who = account && (account.username || account.name);
  $('account-who').textContent = signedIn ? (who ? 'Signed in as ' + who : 'Signed in to Microsoft') :
    signingOut ? 'Signing out…' : signingIn ? 'Signing in…' : '';
  $('account-bar').hidden = step === 4 || !(signedIn || signingOut || (signingIn && step !== 2));
  $('btn-signout').hidden = !signedIn;
  $('btn-signin').disabled = !!(cleanupPending || signingOut || signedIn);
  $('btn-signin').textContent = signingIn ? 'Reopen Microsoft sign-in' : 'Sign in with Microsoft';
  $('btn-signin-back').disabled = signingIn;
  $('signin-wait').hidden = !signingIn;
  $('btn-signout-retry').hidden = !cleanupPending;
  let signOutMessage = '';
  if (cleanupUnconfirmed) {
    signOutMessage = 'The app couldn’t save your sign-out. Leave it open while it tries again.';
  } else if (cleanupPending) {
    signOutMessage = 'You’re signed out. The app will keep trying to remove the saved sign-in from this computer.';
  }
  showError('signout-error', signOutMessage);
  let message = '';
  if (signedIn && storageWarning === 'older-sign-in') {
    message = 'You’re signed in for now. The app couldn’t protect your older saved sign-in. Choose Sign out to remove it when you’re done.';
  } else if (signedIn && storageWarning === 'sign-in-not-saved') {
    message = 'You’re signed in for now. The app couldn’t save this sign-in securely. You may need to sign in again next time.';
  }
  showError('signin-storage-warning', message);
  updateOperationControls();
}

function updateOperationControls() {
  const signingOut = signOutPending || accountStatus.phase === 'signing-out';
  const canImport = accountStatus.signedIn && !signingOut && !destinationRequest && step !== 4;
  const destinationBusy = !accountStatus.signedIn || signingOut || !!destinationRequest;
  const creating = destinationRequest?.kind === 'create';
  $('btn-start').disabled = !canImport || !state.sectionId;
  $('btn-retry').disabled = !canImport;
  $('done-error-list').inert = !canImport;
  $('btn-signout').disabled = signingOut || step === 4;
  $('btn-signout-retry').disabled = signingOut;
  $('import-signout-wait').hidden = !signingOut;
  $('btn-section-refresh').disabled = destinationBusy;
  $('btn-create-section').setAttribute('aria-disabled', String(destinationBusy));
  $('btn-create-section').textContent = creating ? 'Creating section…' : 'Create';
  $('notebooks-loading').hidden = destinationRequest?.kind !== 'load';
}

// Spell out exactly where the notes will go before anything is written.
function updateDestination() {
  const box = $('dest-summary');
  if (!state.sectionId || !state.sectionLabel) { box.hidden = true; return; }
  const who = $('account-who').textContent.replace(/^Signed in as /, '');
  box.textContent = 'Notes from ' + (state.enexName || 'your export') +
    ' will be added as pages in OneNote section "' + state.sectionLabel + '"' +
    (who ? ' (' + who + ')' : '') + '.';
  box.hidden = false;
}

// ── Step 1: sign in ────────────────────────────────────────────────────

$('btn-signin').addEventListener('click', async () => {
  showError('signin-error', '');
  try {
    const status = await api.signIn();
    if (status.superseded) return;
    showAccount(status);
    if (step === 2 && accountStatus.signedIn) {
      goStep(3);
      await loadNotebooks(true);
    } else if (step === 2 && accountStatus.phase !== 'signing-in') {
      showError('signin-error', friendlyError(status.error, 'signin'));
    }
  } catch (err) {
    showError('signin-error', friendlyError(err.message, 'signin'));
  }
});

$('btn-signin-cancel').addEventListener('click', () => goStep(1));
$('btn-signin-back').addEventListener('click', () => goStep(1));

async function signOut() {
  if (signOutPending || step === 4) return;
  resetOpenOneNote();
  signOutPending = true;
  updateOperationControls();
  showError('signout-error', '');
  try {
    const status = await api.signOut();
    showAccount(status);
    if (status.error) {
      showError('signout-error', status.error);
      return;
    }
    clearDestination();
    if (step !== 1) goStep(state.enexPath ? 2 : 1);
  } catch {
    showError('signout-error', 'Could not check Sign out. Choose Sign out to try again.');
  } finally {
    signOutPending = false;
    updateOperationControls();
  }
}

$('btn-signout').addEventListener('click', signOut);
$('btn-signout-retry').addEventListener('click', signOut);

// ── Step 2: choose file ────────────────────────────────────────────────

$('btn-pick').addEventListener('click', async () => {
  showError('file-error', '');
  let file;
  try {
    file = await api.pickEnex();
  } catch {
    showError('file-error', 'The file picker could not open. Choose the file again.');
    return;
  }
  if (!file) return;
  clearSampleStatus();
  if (file.path !== state.enexPath) clearDestination();
  state.enexPath = file.path;
  state.enexName = file.name;
  $('file-name').textContent = file.name + humanSize(file.sizeBytes);
  $('file-chosen').hidden = false;
  $('btn-file-next').disabled = false;
});

$('btn-file-next').addEventListener('click', async () => {
  if (!accountStatus.signedIn) {
    $('btn-file-next').disabled = true;
    $('btn-file-next').textContent = 'Checking Microsoft sign-in…';
    try {
      showAccount(await api.authStatus());
    } catch { /* the sign-in screen can still recover */ }
    $('btn-file-next').textContent = 'Next';
    $('btn-file-next').disabled = false;
  }
  if (accountStatus.signedIn) {
    goStep(3);
    await loadNotebooks(true);
  } else {
    goStep(2);
  }
});

// ── Step 3: pick section ───────────────────────────────────────────────

function clearDestination() {
  state.sectionId = null;
  state.sectionLabel = null;
  updateDestination();
  $('notebooks').hidden = true;
  $('notebooks').innerHTML = '';
  $('new-section').hidden = true;
  $('new-section-form').hidden = true;
  $('new-section-name').value = '';
  $('new-section-notebook').innerHTML = '';
  sectionDraftChanged();
  updateOperationControls();
}

function isDestinationView(view) {
  return step === 3 && view === stepVersion && accountStatus.signedIn && !signOutPending;
}

async function runDestinationRequest(kind, run) {
  const view = stepVersion;
  destinationRequest = { kind, view };
  updateOperationControls();
  try {
    await run(() => isDestinationView(view));
  } finally {
    destinationRequest = undefined;
    const queued = queuedNotebookView;
    queuedNotebookView = undefined;
    if (isDestinationView(queued)) {
      await loadNotebooks();
    } else {
      updateOperationControls();
    }
  }
}

async function loadNotebooks(entering = false) {
  if (!isDestinationView(stepVersion)) return;
  if (destinationRequest) {
    // On re-entry, give the current page its own result after the old call settles.
    if (entering && destinationRequest.view !== stepVersion) queuedNotebookView = stepVersion;
    return;
  }
  showError('section-error', '');
  showError('new-section-msg', '');
  await runDestinationRequest('load', async (ownsView) => {
    try {
      const notebooks = await api.listNotebooks();
      if (ownsView()) renderNotebooks(notebooks || [], state.sectionId);
    } catch (err) {
      if (ownsView()) showError('section-error', friendlyError(err.message, 'load'));
    }
  });
}

function renderNotebooks(notebooks, selectSectionId) {
  const root = $('notebooks');
  const selectedNotebook = $('new-section-notebook').value;
  root.innerHTML = '';
  state.sectionId = null;
  state.sectionLabel = null;
  updateDestination();
  updateOperationControls();
  if (!notebooks || notebooks.length === 0) {
    root.hidden = true;
    $('new-section').hidden = true;
    showError('section-error',
      'No OneNote notebooks were found on this account. Create one in OneNote, then click Refresh.');
    return;
  }
  if (notebooks.some((notebook) => notebook.sectionsUnavailable)) {
    showError('section-error', 'Some sections could not load. Click Refresh to try again.');
  }
  for (const nb of notebooks) {
    const hasSections = nb.sections && nb.sections.length > 0;
    const nbEl = document.createElement('div');
    nbEl.className = 'notebook';

    // The notebook name is a collapsible header — accounts with many
    // notebooks/sections would otherwise be one enormous flat scroll.
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'nb-name';
    const startExpanded = hasSections && notebooks.length === 1;
    if (hasSections) head.setAttribute('aria-expanded', String(startExpanded));
    head.classList.toggle('expanded', startExpanded);
    const caret = document.createElement('span');
    caret.className = 'nb-caret';
    caret.textContent = startExpanded ? '▾' : hasSections ? '▸' : '·';
    const label = document.createElement('span');
    label.className = 'nb-label';
    label.textContent = nb.name;
    const count = document.createElement('span');
    count.className = 'nb-count';
    count.textContent = nb.sectionsUnavailable ? 'could not load' :
      hasSections ? nb.sections.length + (nb.sections.length === 1 ? ' section' : ' sections') : 'no sections';
    head.append(caret, label, count);
    nbEl.appendChild(head);

    const body = document.createElement('div');
    body.className = 'nb-sections';
    body.hidden = !startExpanded;

    if (!hasSections) {
      head.disabled = true;
    } else {
      for (const sec of nb.sections) {
        const opt = document.createElement('label');
        opt.className = 'section-opt';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'section';
        radio.value = sec.id;
        radio.addEventListener('change', () => {
          sectionDraftChanged();
          state.sectionId = sec.id;
          state.sectionLabel = nb.name + ' › ' + sec.name;
          document.querySelectorAll('.section-opt').forEach((o) => o.classList.remove('selected'));
          opt.classList.add('selected');
          updateOperationControls();
          updateDestination();
        });
        const text = document.createElement('span');
        text.textContent = sec.name;
        opt.append(radio, text);
        body.appendChild(opt);

        // Auto-select (e.g. a section the user just created).
        if (selectSectionId && sec.id === selectSectionId) {
          body.hidden = false;
          caret.textContent = '▾';
          head.classList.add('expanded');
          head.setAttribute('aria-expanded', 'true');
          radio.checked = true;
          opt.classList.add('selected');
          state.sectionId = sec.id;
          state.sectionLabel = nb.name + ' › ' + sec.name;
          updateOperationControls();
          updateDestination();
        }
      }
      head.addEventListener('click', () => {
        const open = body.hidden;
        body.hidden = !open;
        caret.textContent = open ? '▾' : '▸';
        head.classList.toggle('expanded', open);
        head.setAttribute('aria-expanded', String(open));
      });
    }

    nbEl.appendChild(body);
    root.appendChild(nbEl);
  }
  root.hidden = false;

  // Populate the "create a new section" notebook picker and reveal it.
  const sel = $('new-section-notebook');
  sel.innerHTML = '';
  for (const nb of notebooks) {
    const o = document.createElement('option');
    o.value = nb.id;
    o.textContent = nb.name;
    sel.appendChild(o);
  }
  if (notebooks.some((nb) => nb.id === selectedNotebook)) sel.value = selectedNotebook;
  $('new-section').hidden = false;

  if (selectSectionId) {
    const picked = root.querySelector('.section-opt.selected');
    if (picked) picked.scrollIntoView({ block: 'nearest' });
  }
}

function sectionDraftChanged() {
  sectionDraftVersion++;
  showError('new-section-msg', '');
}

$('new-section-name').addEventListener('input', sectionDraftChanged);
$('new-section-notebook').addEventListener('change', sectionDraftChanged);

$('btn-new-section-toggle').addEventListener('click', () => {
  const form = $('new-section-form');
  form.hidden = !form.hidden;
  sectionDraftChanged();
  if (!form.hidden) $('new-section-name').focus();
});

$('btn-create-section').addEventListener('click', async () => {
  if (destinationRequest || !isDestinationView(stepVersion)) return;
  const input = $('new-section-name');
  const notebookId = $('new-section-notebook').value;
  const draft = input.value;
  const name = draft.trim();
  $('new-section-msg').hidden = true;
  if (!name) {
    showError('new-section-msg', 'Type a name for the new section.');
    return;
  }
  if (!notebookId) {
    showError('new-section-msg', 'Choose a notebook for the new section.');
    return;
  }
  if (/[?*\\/:<>|&#%~"]/.test(name)) {
    showError('new-section-msg', 'A section name cannot contain  ?  *  \\  /  :  <  >  |  &  #  %  ~');
    return;
  }
  const version = sectionDraftVersion;
  await runDestinationRequest('create', async (ownsView) => {
    const ownsDraft = () => ownsView() && version === sectionDraftVersion &&
      input.value === draft && $('new-section-notebook').value === notebookId;
    const canSelect = () => ownsDraft() && !$('notebooks').contains(document.activeElement);
    let section;
    try {
      section = await api.createSection({ notebookId, name });
      if (!ownsDraft()) return;
      if (section?.refused) {
        showError('new-section-msg', 'Couldn’t create the section. Check the notebook and try again.');
        return;
      }
      if (!section?.id) throw new Error('Unconfirmed section');
    } catch {
      if (ownsDraft()) {
        showError('new-section-msg', 'Click Refresh and check whether the section was created before trying again.');
      }
      return;
    }

    showError('new-section-msg', section.alreadyExists
      ? 'This section is already in the notebook. Click Refresh to see it.'
      : 'Section created. Click Refresh to see it.');
    if (!canSelect()) return;

    let notebooks;
    try { notebooks = await api.listNotebooks(); } catch { return; }
    if (!canSelect() || !notebooks?.some(nb => nb.sections?.some(sec => sec.id === section.id))) return;
    showError('section-error', '');
    renderNotebooks(notebooks, section.id);
    input.value = '';
    showError('new-section-msg', '');
  });
});

$('btn-section-back').addEventListener('click', () => goStep(1));
$('btn-section-refresh').addEventListener('click', () => loadNotebooks());
$('btn-open-notebooks').addEventListener('click', () => openOneNoteFrom({
  buttonId: 'btn-open-notebooks',
  defaultLabel: 'Open OneNote',
  stepId: 'step-section',
  errorId: 'section-error',
  errorMessage: OPEN_NOTEBOOKS_ERROR,
}));
$('btn-start').addEventListener('click', startImport);

// Keep local help available even if the Electron bridge cannot start. This is
// deliberately registered before import event wiring, so troubleshooting is
// still reachable when preload or sign-in setup fails.
const helpDialog = $('help-dialog');
$('btn-help').addEventListener('click', () => {
  $('help-search').value = '';
  filterHelp('');
  helpDialog.showModal();
  $('help-search').focus();
});
$('btn-help-close').addEventListener('click', () => helpDialog.close());
$('help-search').addEventListener('input', (event) => filterHelp(event.target.value));

function filterHelp(query) {
  const words = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  let shown = 0;
  document.querySelectorAll('#help-results article').forEach((article) => {
    const haystack = (article.dataset.help + ' ' + article.textContent).toLowerCase();
    const match = words.every((word) => haystack.includes(word));
    article.hidden = !match;
    if (match) shown++;
  });
  $('help-empty').hidden = shown !== 0;
}

// ── Step 4: importing ──────────────────────────────────────────────────

let counts;
let importSummary;
const number = new Intl.NumberFormat();

api.onImportProgress((evt) => {
  if (evt.phase === 'stopping') {
    $('btn-cancel').disabled = true;
    $('btn-cancel').textContent = 'Stopping after this note…';
  } else if (evt.phase === 'parsing') {
    $('progress-line').textContent = 'Reading ' + evt.file + '…';
  } else if (evt.phase === 'start') {
    $('progress-line').textContent = '0 of ' + number.format(evt.total) + ' notes checked';
  } else if (evt.phase === 'note') {
    if (evt.status === 'importing') {
      $('progress-note').textContent = 'Sending ' + evt.title + '…';
      return;
    }
    counts[evt.status]++;
    const checked = counts.imported + counts.skipped + counts.failed;
    const percent = evt.total ? Math.floor((checked / evt.total) * 100) : 0;
    $('progress-fill').style.width = percent + '%';
    $('progressbar').setAttribute('aria-valuenow', String(percent));
    $('progress-line').textContent = number.format(checked) + ' of ' + number.format(evt.total) + ' notes checked';
    $('progress-note').textContent = '';
    $('progress-counts').textContent =
      number.format(counts.imported) + ' added · ' +
      number.format(counts.skipped) + ' already recorded · ' +
      number.format(counts.failed) + ' need attention';
    $('progress-counts').classList.toggle('tally-fail', counts.failed > 0);
  }
});

$('btn-cancel').addEventListener('click', async () => {
  $('btn-cancel').disabled = true;
  $('btn-cancel').textContent = 'Stopping after this note…';
  try {
    await api.cancelImport();
  } catch {
    $('btn-cancel').disabled = false;
    $('btn-cancel').textContent = 'Try stopping again';
  }
});

async function startImport(copyKey) {
  if (signOutPending || accountStatus.phase === 'signing-out' || !accountStatus.signedIn ||
      destinationRequest || step === 4) return;
  goStep(4);
  counts = { imported: 0, skipped: 0, failed: 0 };
  $('progress-fill').style.width = '0%';
  $('progressbar').setAttribute('aria-valuenow', '0');
  $('progress-line').textContent = 'Starting…';
  $('progress-note').textContent = '';
  $('progress-counts').textContent = '';
  $('progress-counts').classList.remove('tally-fail');
  $('btn-cancel').disabled = false;
  $('btn-cancel').textContent = 'Stop';

  const copyingOne = typeof copyKey === 'string';
  let result;
  try {
    const args = { enexPath: state.enexPath, sectionId: state.sectionId };
    if (copyingOne) args.copyKey = copyKey;
    result = await api.startImport(args);
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  if (!copyingOne) {
    importSummary = result?.ok ? result.summary : null;
    showDone(result);
    return;
  }

  if (!result?.ok) {
    showDone({ ok: true, summary: importSummary });
    showError('done-errors', friendlyError(result?.error, 'import'));
    return;
  }

  const single = result.summary;
  if (!single.cancelled) {
    const errors = importSummary.errors.flatMap((error) =>
      error.copyKey === copyKey ? single.errors : [error]);
    importSummary = {
      ...importSummary,
      imported: importSummary.imported + single.imported,
      skipped: importSummary.skipped + single.skipped,
      failed: errors.length,
      errors,
    };
  }
  showDone({ ok: true, summary: importSummary });
}

function showDone(result) {
  const summary = result?.ok ? result.summary : null;
  $('btn-open-onenote').hidden = true;
  $('btn-retry').hidden = true;
  $('done-error-details').hidden = true;
  $('done-error-details').open = false;
  $('done-error-list').textContent = '';
  $('done-big').textContent = '';
  $('done-line').textContent = '';
  showError('done-errors', '');
  showError('done-open-error', '');
  showError('done-destination', state.sectionLabel ? 'OneNote destination: ' + state.sectionLabel : '');

  if (!summary) {
    $('done-title').textContent = 'Import could not finish';
    showError('done-errors', friendlyError(result?.error, 'import'));
    $('btn-retry').textContent = 'Try again';
    $('btn-retry').hidden = false;
  } else if (summary.total === 0) {
    $('done-title').textContent = 'Nothing to import';
    $('done-line').textContent = 'This file has no notes. Export a notebook with notes and choose that file.';
  } else {
    $('done-title').textContent = summary.cancelled ? 'Import stopped' :
      summary.failed ? 'Some notes need attention' :
      summary.imported ? 'Import finished' : 'Notes already recorded';
    $('done-big').textContent = number.format(summary.imported) + ' added';
    $('done-line').textContent =
      number.format(summary.skipped) + ' already recorded · ' +
      number.format(summary.failed) + ' need attention · ' +
      number.format(summary.total) + ' in the file';
    const needsPageCheck = summary.errors?.some((error) =>
      error.copyKey || /page outcome is unknown|recorded page could not be checked|older import history/i.test(error.message));
    $('btn-open-onenote').hidden = !(summary.imported || summary.skipped || needsPageCheck);
    $('btn-retry').hidden = !(summary.cancelled || summary.failed);
    $('btn-retry').textContent = summary.cancelled ? 'Continue import' : 'Retry unfinished notes';
    if (summary.errors?.length) {
      $('done-error-summary').textContent = 'See notes that need attention (' + number.format(summary.errors.length) + ')';
      for (const error of summary.errors) {
        const item = document.createElement('li');
        item.textContent = error.title + (error.index ? ' (note ' + number.format(error.index) + ')' : '') +
          '. ' + friendlyError(error.message, 'note');
        if (error.copyKey) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn-secondary';
          button.textContent = 'Copy this note';
          button.setAttribute('aria-label', 'Copy this note: ' + error.title + ', note ' + error.index);
          button.addEventListener('click', () => startImport(error.copyKey));
          item.append(' ', button);
        }
        $('done-error-list').appendChild(item);
      }
      $('done-error-details').hidden = false;
      $('done-error-details').open = summary.errors.some((error) => error.copyKey);
    }
  }
  goStep(5);
}

$('btn-open-onenote').addEventListener('click', () => openOneNoteFrom({
  buttonId: 'btn-open-onenote',
  defaultLabel: 'Open in OneNote',
  stepId: 'step-done',
  errorId: 'done-open-error',
  errorMessage: OPEN_SECTION_ERROR,
  sectionId: state.sectionId,
}));

$('btn-retry').addEventListener('click', () => {
  resetOpenOneNote();
  return startImport();
});

$('btn-again').addEventListener('click', () => {
  resetOpenOneNote();
  state.enexPath = null;
  state.enexName = null;
  state.sectionId = null;
  $('file-chosen').hidden = true;
  $('file-name').textContent = '';
  $('btn-file-next').disabled = true;
  goStep(1);
});

// ── Help and experienced-user fast path ────────────────────────────────

$('btn-fast-path').addEventListener('click', () => api.openResource('cli'));
$('btn-safe-example').addEventListener('click', async () => {
  if (sampleOpening) return;
  const button = $('btn-safe-example');
  const status = $('sample-status');
  const request = ++sampleVersion;
  sampleOpening = true;
  button.setAttribute('aria-disabled', 'true');
  button.textContent = 'Opening sample…';
  status.textContent = 'Opening sample…';
  try {
    const result = await api.openResource('example');
    if (!result?.opened) throw new Error('Sample open refused');
    if (request === sampleVersion) {
      status.textContent = 'If the sample opens, save it and choose it here.';
    }
  } catch {
    if (request === sampleVersion) {
      status.textContent = 'Couldn’t open the sample. Try Open sample file again, or choose your own Evernote export.';
    }
  } finally {
    sampleOpening = false;
    button.setAttribute('aria-disabled', 'false');
    button.textContent = 'Open sample file';
  }
});
document.querySelectorAll('[data-resource]').forEach((button) => {
  button.addEventListener('click', () => api.openResource(button.dataset.resource));
});

// ── Boot ───────────────────────────────────────────────────────────────

api.onAccountChanged(showAccount);
goStep(1);
