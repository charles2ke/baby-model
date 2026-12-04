const state = {
  csrfToken: '',
  email: '',
  integrations: [],
  documents: [],
  models: [],
  ergoReady: false,
  statusRoute: '',
  // The document the reader shows, and what an answer quoted from it.
  readerId: undefined,
  highlight: undefined,
  // The model page on screen, and the latest word prediction asked of it.
  modelId: undefined,
  modelTrained: false,
  predictTimer: undefined,
  predictSequence: 0,
  // Trainings and deletions still running, by model id. Every model shares the
  // one model page, so these are kept per model rather than on its buttons.
  modelActions: new Map(),
};

const ROUTES = ['ask', 'add', 'documents', 'models', 'account'];
const DEFAULT_ROUTE = 'ask';
const SIGNIN_ROUTE = 'signin';
/** A single stored document, opened from the list or from an answer's citation. */
const READER_ROUTE = 'document';
const READER_PATH = /^documents\/(\d+)$/;
/** A single model: its training report, a place to try it, and its controls. */
const MODEL_ROUTE = 'model';
const MODEL_PATH = /^models\/(\d+)$/;

const THEMES = ['system', 'light', 'dark'];
const THEME_KEY = 'baby-model-theme';
const THEME_COLORS = { light: '#f4f7fc', dark: '#080d1a' };

const $ = (id) => document.getElementById(id);

/** Reads the stored preference; falls back to following the system theme. */
function storedTheme() {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return THEMES.includes(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

/**
 * Applies a theme preference. `system` follows the device setting; the
 * resolved palette is always written to `data-theme` on the root element so
 * the stylesheet only ever describes the light palette once.
 */
function applyTheme(theme) {
  const resolved =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : theme;
  document.documentElement.setAttribute('data-theme', resolved);
  $('theme-color').setAttribute('content', THEME_COLORS[resolved]);
  for (const name of THEMES) {
    $(`theme-${name}`).setAttribute('aria-pressed', String(name === theme));
  }
}

function setTheme(theme) {
  applyTheme(theme);
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // A blocked storage API only costs persistence, not the theme itself.
  }
}

/**
 * Shows a message for the page that produced it. `origin` is the route the
 * request started on, so a reply that lands after the visitor moved on is
 * dropped instead of appearing on the page now on screen.
 */
function setStatus(message, isError = false, origin = currentRoute()) {
  if (message !== '' && origin !== currentRoute()) {
    return;
  }
  const status = $('status');
  status.textContent = message;
  status.classList.toggle('error', isError);
  state.statusRoute = message === '' ? '' : origin;
}

/**
 * Runs an action with its button disabled and relabelled, so a slow request
 * is visible and cannot be submitted twice by an impatient tap.
 */
async function busy(button, label, action) {
  const original = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = label;
  try {
    await action();
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = original;
  }
}

async function api(path, { method = 'GET', body, form } = {}) {
  const headers = {};
  if (state.csrfToken) {
    headers['X-CSRF-Token'] = state.csrfToken;
  }
  let payload;
  if (form) {
    payload = form;
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

/**
 * Runs an action and surfaces any failure in the status line. The route the
 * action started on is captured up front and handed to the action, so slow
 * requests report on the page that initiated them or not at all.
 */
async function guard(action) {
  const origin = currentRoute();
  try {
    await action(origin);
  } catch (error) {
    setStatus(error.message, true, origin);
  }
}

/** Reads the page path from the location hash, e.g. `#/documents/7` -> `documents/7`. */
function pathFromHash() {
  const path = window.location.hash.replace(/^#\/?/, '');
  return ROUTES.includes(path) || READER_PATH.test(path) || MODEL_PATH.test(path) ? path : DEFAULT_ROUTE;
}

/** Reads the route from the location hash, e.g. `#/documents` -> `documents`. */
function routeFromHash() {
  const path = pathFromHash();
  if (READER_PATH.test(path)) {
    return READER_ROUTE;
  }
  return MODEL_PATH.test(path) ? MODEL_ROUTE : path;
}

/** The page actually on screen: signed-out visitors only ever see sign-in. */
function currentRoute() {
  return state.csrfToken === '' ? SIGNIN_ROUTE : routeFromHash();
}

/** Shows exactly one page, because every view of the portal does a single thing. */
function render() {
  const signedIn = state.csrfToken !== '';
  const route = currentRoute();
  // A message belongs to the page that produced it and would be confusing
  // once another page is on screen.
  if (state.statusRoute !== '' && state.statusRoute !== route) {
    setStatus('');
  }
  for (const name of [SIGNIN_ROUTE, ...ROUTES, READER_ROUTE, MODEL_ROUTE]) {
    const page = $(`${name}-page`);
    const active = name === route;
    page.hidden = !active;
    if (active) {
      page.querySelector('h1')?.focus({ preventScroll: true });
    }
  }
  $('tabbar').hidden = !signedIn;
  // An open document or model still belongs to its section.
  const section = route === READER_ROUTE ? 'documents' : route === MODEL_ROUTE ? 'models' : route;
  for (const name of ROUTES) {
    const tab = $(`tab-${name}`);
    tab.classList.toggle('active', name === section);
    if (name === route) {
      tab.setAttribute('aria-current', 'page');
    } else {
      tab.removeAttribute('aria-current');
    }
  }
  window.scrollTo(0, 0);
  // Pages showing live data load it as they open.
  if (route === READER_ROUTE) {
    const documentId = Number(READER_PATH.exec(pathFromHash())[1]);
    guard(() => openDocument(documentId));
  } else {
    closeDocument();
  }
  if (route === MODEL_ROUTE) {
    const modelId = Number(MODEL_PATH.exec(pathFromHash())[1]);
    guard(() => openModel(modelId));
  } else {
    closeModel();
  }
  if (route === 'models') {
    guard(refreshModels);
  }
  if (route === 'account') {
    guard(refreshSessions);
  }
}

/** Navigates to a page, e.g. `documents` or `documents/7`; the hash change triggers the render. */
function navigate(path) {
  const target = `#/${path}`;
  if (window.location.hash === target) {
    render();
    return;
  }
  window.location.hash = target;
}

function showSignedIn(session, path = pathFromHash()) {
  state.csrfToken = session.csrfToken;
  state.email = session.email;
  $('session-email').textContent = session.email;
  $('account-username').value = session.email;
  navigate(path);
}

/** Returns the password field to its masked state, never leaving it revealed. */
function hidePassword() {
  $('password').type = 'password';
  $('password-toggle').textContent = 'Show';
  $('password-toggle').setAttribute('aria-pressed', 'false');
}

function showSignedOut() {
  state.csrfToken = '';
  state.email = '';
  $('session-email').textContent = '';
  $('account-username').value = '';
  const answer = $('answer');
  answer.replaceChildren();
  answer.hidden = true;
  $('question').value = '';
  hidePassword();
  clearPasswordChange();
  $('sessions-summary').textContent = '';
  state.documents = [];
  clearDocumentFilters();
  $('document-filters').hidden = true;
  $('document-filter-summary').hidden = true;
  $('document-list').replaceChildren();
  applyDocumentCount(0);
  renderCategoryCounts();
  state.models = [];
  renderModels();
  renderModelOptions();
  $('model-form').reset();
  state.integrations = [];
  $('source').replaceChildren(new Option('Plain text or text file', 'text'));
  render();
}

/** Human-readable document size: bytes are precise but rarely meaningful. */
function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Formats the stored ISO timestamp in the visitor's own locale. */
function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** A share from 0 to 1 as a whole percentage, without rounding a small one down to nothing. */
function formatPercent(share) {
  return share > 0 && share < 0.005 ? '<1%' : `${Math.round(share * 100)}%`;
}

/** Keeps the vault-dependent parts of the portal in step with its contents. */
function applyDocumentCount(count) {
  $('document-count').textContent =
    count === 0
      ? 'Nothing stored yet'
      : `${count} ${count === 1 ? 'document' : 'documents'} stored`;
  $('ask-empty').hidden = count > 0;
}

async function refreshDocuments() {
  const { documents } = await api('/api/documents');
  state.documents = documents;
  applyDocumentCount(documents.length);
  renderDocuments();
  renderCategoryCounts();
}

/** A comparable form of free text, so case and Unicode variants still match. */
function searchKey(text) {
  return text.normalize('NFKC').toLocaleLowerCase();
}

function clearDocumentFilters() {
  $('document-search').value = '';
  $('document-filter').value = '';
}

/** Lists the stored documents matching the title search and category filter. */
function renderDocuments() {
  const documents = state.documents;
  const list = $('document-list');
  const summary = $('document-filter-summary');
  $('document-filters').hidden = documents.length === 0;
  if (documents.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No documents yet. Add one to teach your private model.';
    const link = document.createElement('a');
    link.href = '#/add';
    link.textContent = 'Add a document';
    empty.append(' ', link);
    list.replaceChildren(empty);
    summary.hidden = true;
    return;
  }
  const query = searchKey($('document-search').value.trim());
  const category = $('document-filter').value;
  const shown = documents.filter(
    (doc) =>
      (category === '' || doc.category === category) && searchKey(doc.title).includes(query),
  );
  summary.hidden = query === '' && category === '';
  summary.textContent = `Showing ${shown.length} of ${documents.length} ${documents.length === 1 ? 'document' : 'documents'}`;
  if (shown.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No documents match your search.';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'secondary small';
    reset.textContent = 'Clear filters';
    reset.addEventListener('click', () => {
      clearDocumentFilters();
      renderDocuments();
      $('document-search').focus();
    });
    empty.append(' ', reset);
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...shown.map(documentItem));
}

/** A stored document's category, title and size, linked to the reader. */
function documentLabel(doc) {
  const label = document.createElement('span');
  label.className = 'document-label';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = doc.category;
  const title = document.createElement('a');
  title.className = 'document-title';
  title.href = `#/documents/${doc.id}`;
  title.textContent = doc.title;
  const meta = document.createElement('span');
  meta.className = 'document-meta';
  const added = formatDate(doc.createdAt);
  meta.textContent = added ? `${formatBytes(doc.byteSize)} · added ${added}` : formatBytes(doc.byteSize);
  label.append(badge, title, meta);
  return label;
}

/** Counts things in plain words, e.g. `1 document` or `3 documents`. */
function plural(count, noun) {
  return `${count.toLocaleString()} ${count === 1 ? noun : `${noun}s`}`;
}

function documentItem(doc) {
  const item = document.createElement('li');
  const label = documentLabel(doc);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger small';
  remove.textContent = 'Delete';
  remove.setAttribute('aria-label', `Delete ${doc.title}`);
  remove.addEventListener('click', () =>
    guard(async (origin) => {
      // Deleting a document is irreversible, so it is always confirmed.
      if (!window.confirm(`Delete “${doc.title}” permanently?`)) {
        return;
      }
      let cleared = 0;
      await busy(remove, 'Deleting…', async () => {
        ({ clearedModels: cleared } = await api(`/api/documents/${doc.id}`, { method: 'DELETE' }));
      });
      // A model cannot keep what it learned from a document that is gone.
      setStatus(
        cleared === 0
          ? 'Document deleted.'
          : `Document deleted. ${plural(cleared, 'model')} that learned from it ${cleared === 1 ? 'was' : 'were'} cleared and ${cleared === 1 ? 'needs' : 'need'} training again.`,
        false,
        origin,
      );
      await refreshDocuments();
      if (cleared > 0) {
        await refreshModels();
      }
    }),
  );
  item.append(label, remove);
  return item;
}

// The server quotes documents sentence by sentence, normalised and with
// invisible characters removed; the reader mirrors that to find the quotes.
// Written without lookbehind, which older Safari versions cannot parse.
const SENTENCE_BREAK = /([.!?])\s+|\r?\n+/g;
const INVISIBLE_CHARACTERS = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Where each sentence of a text starts and ends, split as the server splits it. */
function sentenceRanges(text) {
  const ranges = [];
  const add = (from, to) => {
    const sentence = text.slice(from, to);
    const start = from + sentence.length - sentence.trimStart().length;
    const end = to - (sentence.length - sentence.trimEnd().length);
    if (end > start) {
      ranges.push([start, end]);
    }
  };
  let from = 0;
  for (const match of text.matchAll(SENTENCE_BREAK)) {
    // A sentence keeps its closing punctuation; only the break is dropped.
    add(from, match[1] === undefined ? match.index : match.index + 1);
    from = match.index + match[0].length;
  }
  add(from, text.length);
  return ranges;
}

/** A sentence as the server quotes it: normalised, with invisible characters removed. */
function quoteKey(sentence) {
  return sentence.normalize('NFKC').replace(INVISIBLE_CHARACTERS, '');
}

/**
 * Spells a passage out of whole sentences, taken in the order given and joined
 * by single spaces. Returns the indexes of the spelling whose last sentence
 * comes earliest, or undefined when the passage cannot be spelled out.
 */
function earliestSpelling(excerpt, keys) {
  // Where a sentence may start in the passage, with the lowest index it may
  // have there and the step that led there. The end of the passage counts as
  // one past its length, as though a space followed it.
  const reached = new Map([[0, { next: 0 }]]);
  for (let position = 0; position < excerpt.length; position += 1) {
    const step = reached.get(position);
    if (step === undefined) {
      continue;
    }
    for (let index = step.next; index < keys.length; index += 1) {
      const key = keys[index];
      const end = position + key.length;
      if (
        key !== '' &&
        excerpt.startsWith(key, position) &&
        (end === excerpt.length || excerpt[end] === ' ') &&
        !(reached.get(end + 1)?.next <= index + 1)
      ) {
        reached.set(end + 1, { next: index + 1, from: position, index });
      }
    }
  }
  const used = [];
  for (let step = reached.get(excerpt.length + 1); step?.from !== undefined; step = reached.get(step.from)) {
    used.unshift(step.index);
  }
  return used.length > 0 ? used : undefined;
}

/**
 * Finds the sentences a quoted passage was built from: whole sentences of the
 * document, in document order, joined by spaces. Where its sentences appear
 * more than once, the earliest place that has them all close together wins.
 * Returns their indexes, or undefined when the passage cannot be spelled out,
 * as when part of it was redacted.
 */
function spellOut(excerpt, keys) {
  const earliest = earliestSpelling(excerpt, keys);
  if (earliest === undefined) {
    return undefined;
  }
  // Spelling the passage backwards from where it ends soonest takes each
  // repeated sentence from as close to the rest of the passage as possible.
  const last = earliest[earliest.length - 1];
  const reverse = (text) => text.split('').reverse().join('');
  return earliestSpelling(reverse(excerpt), keys.slice(0, last + 1).reverse().map(reverse))
    .map((index) => last - index)
    .reverse();
}

/** Whether a passage contains this sentence whole, not just part of a longer one. */
function containsSentence(excerpt, key) {
  if (key === '') {
    return false;
  }
  for (let index = excerpt.indexOf(key); index !== -1; index = excerpt.indexOf(key, index + 1)) {
    const end = index + key.length;
    if ((index === 0 || excerpt[index - 1] === ' ') && (end === excerpt.length || excerpt[end] === ' ')) {
      return true;
    }
  }
  return false;
}

/** Rebuilds the server's 600-character sections from the document's sentence ranges. */
function sectionRanges(ranges) {
  const sections = [];
  let current = [];
  let length = 0;
  for (const range of ranges) {
    const size = range[1] - range[0];
    if (current.length && length + size + 1 > 600) {
      sections.push(current);
      const previous = current[current.length - 1];
      const previousSize = previous[1] - previous[0];
      current = previousSize + size + 1 <= 600 ? [previous] : [];
      length = current.length ? previousSize : 0;
    }
    length += (current.length ? 1 : 0) + size;
    current.push(range);
  }
  if (current.length) {
    sections.push(current);
  }
  return sections;
}

/** Maps an end in the normalized section back to the original document. */
function cappedRanges(text, ranges, position, sourceEnd) {
  const section = sectionRanges(ranges)[position] ?? [];
  const result = [];
  let remaining = sourceEnd;
  for (const [start, end] of section) {
    if (remaining <= 0) break;
    const sentence = text.slice(start, end);
    const size = quoteKey(sentence).length;
    if (remaining >= size) {
      result.push([start, end]);
      remaining -= size + 1;
      continue;
    }
    let low = 0;
    let high = sentence.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (quoteKey(sentence.slice(0, mid)).length < remaining) low = mid + 1;
      else high = mid;
    }
    if (low < sentence.length && /[\uD800-\uDBFF]/.test(sentence[low - 1]) &&
      /[\uDC00-\uDFFF]/.test(sentence[low])) low += 1;
    if (low > 0) result.push([start, start + low]);
    break;
  }
  return result;
}

/**
 * Shows a document as written, marking the sentences an answer quoted from it.
 * Built from text nodes, so nothing in a document is ever parsed as markup.
 * Returns the first marked sentence, if any.
 */
function fillReader(text, excerpt, highlight) {
  const ranges = sentenceRanges(text);
  let quoted;
  if (highlight?.sourceEnd !== undefined) {
    quoted = cappedRanges(text, ranges, highlight.position, highlight.sourceEnd);
  } else {
    const keys = ranges.map(([start, end]) => quoteKey(text.slice(start, end)));
    const used = excerpt === '' ? [] : spellOut(excerpt, keys);
    // Where redaction changed the quote, the sentences it still holds whole are marked.
    quoted = used
      ? used.map((index) => ranges[index])
      : ranges.filter((_, index) => containsSentence(excerpt, keys[index]));
  }
  const nodes = [];
  let cursor = 0;
  for (const [start, end] of quoted) {
    const mark = document.createElement('mark');
    mark.textContent = text.slice(start, end);
    nodes.push(text.slice(cursor, start), mark);
    cursor = end;
  }
  nodes.push(text.slice(cursor));
  $('reader-content').replaceChildren(...nodes);
  return quoted.length > 0 ? $('reader-content').querySelector('mark') : null;
}

/** Opens a stored document, highlighting what the answer it was cited in quoted or drew on. */
async function openDocument(documentId) {
  const highlight = state.highlight?.documentId === documentId ? state.highlight : undefined;
  closeDocument();
  state.readerId = documentId;
  $('reader-title').textContent = 'Opening document…';
  const reply = await api(`/api/documents/${documentId}`).catch((error) => {
    if (state.readerId === documentId) {
      $('reader-title').textContent = 'Document unavailable';
    }
    throw error;
  });
  // The visitor may have moved on while the document was loading.
  if (state.readerId !== documentId) {
    return;
  }
  const stored = reply.document;
  $('reader-title').textContent = stored.title;
  const added = formatDate(stored.createdAt);
  $('reader-meta').textContent = [stored.category, formatBytes(stored.byteSize), added && `added ${added}`]
    .filter(Boolean)
    .join(' · ');
  const first = fillReader(stored.content, highlight?.excerpt ?? '', highlight);
  // An answer Amazon Ergo wrote drew on the passage rather than quoting it.
  $('reader-note').textContent = highlight?.written
    ? 'The passage your answer cited is highlighted.'
    : 'The passage your answer quoted is highlighted.';
  $('reader-note').hidden = first === null;
  first?.scrollIntoView({ block: 'center' });
}

/**
 * Empties the reader, so a document's text does not linger once it is closed.
 * A highlight only ever applies to the document its citation opened.
 */
function closeDocument() {
  state.readerId = undefined;
  state.highlight = undefined;
  $('reader-title').textContent = '';
  $('reader-meta').textContent = '';
  $('reader-note').hidden = true;
  $('reader-content').replaceChildren();
}

const MODEL_STATUS = { untrained: 'Not trained', trained: 'Trained', stale: 'Out of date' };
const MODEL_SECTIONS = ['model-report', 'model-try', 'model-learned'];
// The server's word pattern, anchored to the end of the text: the word a
// completion replaces. Written without lookbehind for older Safari versions.
const LAST_WORD = /[$£€¥]?[\p{L}\p{N}]+(?:['’.,:/@&+-][\p{L}\p{N}]+)*$/u;

/** Maps the normalized last word back to the original prediction input. */
function completionStart(text) {
  const normalized = quoteKey(text);
  const typed = LAST_WORD.exec(normalized);
  if (!typed) {
    return undefined;
  }
  // A compatibility character can expand across the word boundary, so retain
  // only an original prefix that is also a prefix of the normalized text.
  for (let index = text.length; index >= 0; index -= 1) {
    const prefix = quoteKey(text.slice(0, index));
    if (prefix.length <= typed.index && normalized.startsWith(prefix)) {
      return index;
    }
  }
}

/** A category's display name, as the Add page offers it. */
function categoryLabel(category) {
  const option = [...$('category').options].find(({ value }) => value === category);
  return option ? option.textContent : category;
}

/** One line saying what a model learns from, how far back it looks and when it last learned. */
function describeModel(model) {
  const parts = [
    `Learns from ${model.categories.map(categoryLabel).join(', ')}`,
    `${plural(model.order - 1, 'previous word')} of context`,
  ];
  const trained = model.trainedAt ? formatDate(model.trainedAt) : '';
  if (trained) {
    parts.push(`trained ${trained}`);
  }
  return parts.join(' · ');
}

async function refreshModels() {
  const token = state.csrfToken;
  const { models } = await api('/api/models');
  if (state.csrfToken !== token) {
    return;
  }
  state.models = models;
  renderModels();
  renderModelOptions();
}

function renderModels() {
  const list = $('model-list');
  if (state.models.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No models yet. Create one below and choose what it learns from.';
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...state.models.map(modelItem));
}

function modelItem(model) {
  const item = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'document-label';
  const badge = document.createElement('span');
  badge.className = model.status === 'trained' ? 'badge' : 'badge pending';
  badge.textContent = MODEL_STATUS[model.status];
  const title = document.createElement('a');
  title.className = 'document-title';
  title.href = `#/models/${model.id}`;
  title.textContent = model.name;
  const meta = document.createElement('span');
  meta.className = 'document-meta';
  meta.textContent = describeModel(model);
  label.append(badge, title, meta);
  item.append(label);
  return item;
}

/** Offers the models on the Ask page, keeping the one chosen while it can still answer. */
function renderModelOptions() {
  const select = $('ask-model');
  const chosen = select.value;
  select.replaceChildren(new Option('All my documents', ''));
  for (const model of state.models) {
    const untrained = model.status === 'untrained';
    const option = new Option(untrained ? `${model.name} (not trained)` : model.name, String(model.id));
    // An untrained model has nothing to answer from.
    option.disabled = untrained;
    select.append(option);
  }
  const available = state.models.some(
    (model) => String(model.id) === chosen && model.status !== 'untrained',
  );
  select.value = available ? chosen : '';
  $('ask-model-field').hidden = state.models.length === 0;
}

/** A checkbox for one category a model can learn from. */
function categoryChoice(option) {
  const choice = document.createElement('label');
  choice.className = 'choice';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.name = 'categories';
  box.value = option.value;
  const name = document.createElement('span');
  name.textContent = option.textContent;
  const count = document.createElement('span');
  count.className = 'choice-count';
  choice.append(box, name, count);
  return choice;
}

/** Shows how many stored documents each category a model can learn from holds. */
function renderCategoryCounts() {
  for (const box of $('model-categories').querySelectorAll('input')) {
    const count = state.documents.filter((doc) => doc.category === box.value).length;
    box.parentElement.querySelector('.choice-count').textContent = plural(count, 'document');
  }
}

/** Opens a model's page: what it learned, a place to try it, and its controls. */
async function openModel(modelId) {
  closeModel();
  state.modelId = modelId;
  $('model-title').textContent = 'Opening model…';
  await showModel(modelId).catch((error) => {
    if (state.modelId === modelId) {
      $('model-title').textContent = 'Model unavailable';
    }
    throw error;
  });
}

/** Loads a model and fills its page, unless the visitor has moved on meanwhile. */
async function showModel(modelId) {
  const { model, documents } = await api(`/api/models/${modelId}`);
  if (state.modelId !== modelId) {
    return;
  }
  $('model-title').textContent = model.name;
  $('model-meta').textContent = describeModel(model);
  fillModelNotice(model);
  const trained = model.status !== 'untrained';
  state.modelTrained = trained;
  renderModelActions();
  $('model-actions').hidden = false;
  $('ask-model-button').hidden = !trained;
  for (const id of MODEL_SECTIONS) {
    $(id).hidden = !trained;
  }
  if (!trained) {
    return;
  }
  fillReport(model);
  $('model-documents').replaceChildren(
    ...documents.map((doc) => {
      const item = document.createElement('li');
      item.append(documentLabel(doc));
      return item;
    }),
  );
  schedulePrediction(0);
}

/**
 * Sets the model page's buttons for the model on screen. A training or deletion
 * still running for another model must neither show here nor lock them.
 */
function renderModelActions() {
  const running = state.modelActions.get(state.modelId);
  const buttons = [
    [$('train-button'), 'train', 'Training…', state.modelTrained ? 'Retrain model' : 'Train model'],
    [$('delete-model-button'), 'delete', 'Deleting…', 'Delete model'],
  ];
  for (const [button, action, busyLabel, label] of buttons) {
    // One action at a time per model, so it is never deleted while it trains.
    button.disabled = running !== undefined;
    button.textContent = running === action ? busyLabel : label;
    if (running === action) {
      button.setAttribute('aria-busy', 'true');
    } else {
      button.removeAttribute('aria-busy');
    }
  }
}

/**
 * Trains or deletes a model, remembering the action against that model until
 * it settles. A failure is reported only while its model is still on screen;
 * once the visitor has moved on it resolves to nothing instead.
 */
async function runModelAction(modelId, action, request) {
  state.modelActions.set(modelId, action);
  renderModelActions();
  try {
    return await request();
  } catch (error) {
    if (state.modelId === modelId) {
      throw error;
    }
    return undefined;
  } finally {
    state.modelActions.delete(modelId);
    renderModelActions();
  }
}

/** Says what a model still needs before it is up to date, if anything. */
function fillModelNotice(model) {
  const notice = $('model-notice');
  const added = model.newDocuments;
  if (model.status === 'trained') {
    notice.replaceChildren();
  } else if (model.status === 'stale') {
    notice.textContent = `${plural(added, 'document')} ${added === 1 ? 'was' : 'were'} added to its categories since it was trained. Retrain it to learn from ${added === 1 ? 'it' : 'them'}.`;
  } else if (added === 0) {
    const link = document.createElement('a');
    link.href = '#/add';
    link.textContent = 'Add a document';
    notice.replaceChildren(
      'There are no documents in its categories yet, so there is nothing to learn from. ',
      link,
      '.',
    );
  } else {
    notice.textContent = `This model is not trained. Train it to learn from the ${plural(added, 'document')} in its categories.`;
  }
  notice.hidden = model.status === 'trained';
}

/** Shows what a model learned from and how well it predicts text it never saw. */
function fillReport(model) {
  const { report } = model;
  const { evaluation } = report;
  const stats = [
    ['Documents', report.documents.toLocaleString()],
    ['Sentences', report.sentences.toLocaleString()],
    ['Words', report.words.toLocaleString()],
    ['Distinct words', report.vocabulary.toLocaleString()],
    ['Perplexity', evaluation ? evaluation.perplexity.toLocaleString() : 'Not measured'],
    ['Training time', `${report.durationMs.toLocaleString()} ms`],
  ];
  $('report-stats').replaceChildren(
    ...stats.map(([term, value]) => {
      const row = document.createElement('div');
      const name = document.createElement('dt');
      name.textContent = term;
      const figure = document.createElement('dd');
      figure.textContent = value;
      row.append(name, figure);
      return row;
    }),
  );
  $('report-note').textContent = evaluation
    ? `Perplexity is measured on ${plural(evaluation.sentences, 'sentence')} held out of training: on average the model was as unsure of each next word as if it were choosing between ${evaluation.perplexity.toLocaleString()} equally likely words, so lower is better. ${formatPercent(evaluation.unseenWordRate)} of their words were new to it. The model then learned from every sentence.`
    : 'Perplexity is measured on sentences held out of training, so it needs documents holding at least 10 sentences.';
}

/** Asks for suggestions once typing pauses, rather than on every keystroke. */
function schedulePrediction(delay = 250) {
  clearTimeout(state.predictTimer);
  state.predictSequence += 1;
  $('suggestions-label').textContent = '';
  $('suggestions').replaceChildren();
  state.predictTimer = setTimeout(() => guard(predictWords), delay);
}

async function predictWords() {
  const modelId = state.modelId;
  state.predictSequence += 1;
  const sequence = state.predictSequence;
  // The model only ever looks at the end of the last sentence.
  const text = $('try-text').value.slice(-500);
  let prediction;
  try {
    prediction = await api(`/api/models/${modelId}/predict`, { method: 'POST', body: { text } });
  } catch (error) {
    if (sequence === state.predictSequence && state.modelId === modelId) {
      throw error;
    }
    return;
  }
  // A slow reply to earlier typing must not replace a newer one.
  if (sequence === state.predictSequence && state.modelId === modelId) {
    renderSuggestions(prediction);
  }
}

function renderSuggestions({ mode, words }) {
  const complete = mode === 'complete';
  let label = complete ? 'Finish the word with' : 'Next word';
  if (words.length === 0) {
    label = complete ? 'No word it learned starts like that.' : 'It has no suggestion here.';
  }
  $('suggestions-label').textContent = label;
  $('suggestions').replaceChildren(
    ...words.map(({ word, probability }) => {
      const item = document.createElement('li');
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      const chance = document.createElement('span');
      chance.className = 'chip-probability';
      chance.textContent = formatPercent(probability);
      chip.append(word, chance);
      chip.setAttribute('aria-label', `${word}, ${formatPercent(probability)}`);
      chip.addEventListener('click', () => acceptSuggestion(word, complete));
      item.append(chip);
      return item;
    }),
  );
}

/** Writes a suggested word into the text, finishing the word being typed if that is what it suggests. */
function acceptSuggestion(word, complete) {
  const field = $('try-text');
  const text = field.value;
  const input = text.slice(-500);
  const start = complete ? completionStart(input) : undefined;
  if (start !== undefined) {
    field.value = `${text.slice(0, text.length - input.length + start)}${word} `;
  } else {
    field.value = `${text === '' || /\s$/.test(text) ? text : `${text} `}${word} `;
  }
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
  schedulePrediction(0);
}

/** Empties the model page, so nothing typed into it lingers once it is closed. */
function closeModel() {
  state.modelId = undefined;
  state.modelTrained = false;
  clearTimeout(state.predictTimer);
  state.predictSequence += 1;
  $('model-title').textContent = '';
  $('model-meta').textContent = '';
  $('model-notice').replaceChildren();
  $('model-notice').hidden = true;
  $('model-actions').hidden = true;
  for (const id of MODEL_SECTIONS) {
    $(id).hidden = true;
  }
  $('report-stats').replaceChildren();
  $('report-note').textContent = '';
  $('try-text').value = '';
  $('suggestions-label').textContent = '';
  $('suggestions').replaceChildren();
  $('model-documents').replaceChildren();
}

/** Says how many other devices or browsers are signed in to the account. */
async function refreshSessions() {
  const { others } = await api('/api/account/sessions');
  $('sessions-summary').textContent =
    others === 0
      ? 'No other session is signed in to your account.'
      : `${others} other ${others === 1 ? 'session is' : 'sessions are'} signed in to your account.`;
}

/** Empties the password change form, so no password is left behind in it. */
function clearPasswordChange() {
  for (const id of ['current-password', 'new-password', 'confirm-password']) {
    $(id).value = '';
  }
}

/** Loads the real-world import sources offered by the server. */
async function refreshIntegrations() {
  const { integrations } = await api('/api/integrations');
  state.integrations = integrations;
  const select = $('source');
  select.replaceChildren(new Option('Plain text or text file', 'text'));
  for (const integration of integrations) {
    const option = document.createElement('option');
    option.value = integration.id;
    option.textContent = integration.label;
    select.append(option);
  }
  applySource();
}

/** Returns the integration currently selected on the Add page, if any. */
function selectedIntegration() {
  return state.integrations.find((integration) => integration.id === $('source').value);
}

/** Adapts the Add form to the selected source: hints, file filter, title. */
function applySource() {
  const integration = selectedIntegration();
  $('source-hint').textContent = integration ? integration.description : '';
  $('file-label').textContent = integration
    ? `Upload the export file (${integration.fileExtensions.join(', ')})`
    : '…or upload a UTF-8 text file';
  $('file').setAttribute(
    'accept',
    integration ? integration.fileExtensions.join(',') : '.txt,.md,.csv,.json,text/*',
  );
  $('content-label').textContent = integration
    ? '…or paste the contents of the export'
    : 'Paste text';
  $('title').required = !integration;
  if (integration) {
    $('category').value = integration.defaultCategory;
  }
}

function renderAnswer(result) {
  const container = $('answer');
  container.replaceChildren();
  const heading = document.createElement('h2');
  // An answer from a model names it, since it only had that model's documents to go on.
  const source = result.model ? result.model.name : 'your documents';
  heading.textContent = result.grounded
    ? `Answer from ${source}`
    : result.model
      ? `No grounded answer from ${source}`
      : 'No grounded answer';
  const paragraph = document.createElement('p');
  paragraph.textContent = result.answer;
  container.append(heading, paragraph);
  if (result.skill) {
    const skill = document.createElement('p');
    skill.className = 'skill';
    skill.textContent = `Skill applied: ${result.skill.name}`;
    container.append(skill);
  }
  if (result.ergo) {
    const note = document.createElement('p');
    note.className = 'ergo';
    note.textContent = result.ergo.fallback
      ? 'Amazon Ergo gave no usable answer, so this one is quoted from your documents directly.'
      : result.grounded
        ? 'Written by Amazon Ergo from the passages cited below.'
        : 'Amazon Ergo read the passages that best match your question and found no answer in them.';
    container.append(note);
  }
  if (result.citations.length > 0) {
    const list = document.createElement('ul');
    list.className = 'citations';
    for (const citation of result.citations) {
      const item = document.createElement('li');
      // An answer written by Ergo cites passages by number, as in [2].
      if (citation.number !== undefined) {
        item.append(`[${citation.number}] `);
      }
      const link = document.createElement('a');
      link.href = `#/documents/${citation.documentId}`;
      link.textContent = citation.documentTitle;
      // The reader then marks the sentences this citation quoted, or the whole
      // passage when Ergo wrote the answer from it.
      link.addEventListener('click', () => {
        state.highlight = {
          documentId: citation.documentId,
          excerpt: citation.excerpt,
          position: citation.position,
          sourceEnd: citation.sourceEnd,
          written: citation.number !== undefined,
        };
      });
      item.append(
        link,
        ` (${citation.category}, section ${citation.position + 1}) — relevance ${citation.score}`,
      );
      list.append(item);
    }
    container.append(list);
  }
  container.hidden = false;
  // Moves the reader straight to the result instead of leaving it below the fold.
  container.focus({ preventScroll: true });
  container.scrollIntoView({ block: 'nearest' });
}

async function handleAuth(action) {
  const email = $('email').value;
  const password = $('password').value;
  const session = await api(`/api/auth/${action}`, { method: 'POST', body: { email, password } });
  showSignedIn(session, DEFAULT_ROUTE);
  $('password').value = '';
  hidePassword();
  setStatus(action === 'register' ? 'Vault created.' : 'Signed in.');
  await refreshIntegrations();
  await refreshDocuments();
  await refreshModels();
}

function wire() {
  window.addEventListener('hashchange', render);

  for (const name of THEMES) {
    $(`theme-${name}`).addEventListener('click', () => setTheme(name));
  }
  // Keeps `system` in step with the OS switching between light and dark.
  const systemTheme = window.matchMedia('(prefers-color-scheme: light)');
  const syncSystemTheme = () => applyTheme(storedTheme());
  if (typeof systemTheme.addEventListener === 'function') {
    systemTheme.addEventListener('change', syncSystemTheme);
  } else if (typeof systemTheme.addListener === 'function') {
    systemTheme.addListener(syncSystemTheme);
  }

  $('auth-form').addEventListener('submit', (event) => {
    event.preventDefault();
    guard(() => busy($('login-button'), 'Signing in…', () => handleAuth('login')));
  });

  $('register-button').addEventListener('click', () =>
    guard(() => busy($('register-button'), 'Creating…', () => handleAuth('register'))),
  );

  // Typos are the usual reason a long password is rejected, so it can be read back.
  $('password-toggle').addEventListener('click', () => {
    const field = $('password');
    const reveal = field.type === 'password';
    field.type = reveal ? 'text' : 'password';
    $('password-toggle').textContent = reveal ? 'Hide' : 'Show';
    $('password-toggle').setAttribute('aria-pressed', String(reveal));
    field.focus();
  });

  $('logout-button').addEventListener('click', () =>
    guard(async () => {
      await api('/api/auth/logout', { method: 'POST' });
      showSignedOut();
      setStatus('Signed out.');
    }),
  );

  $('upload-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const submit = $('save-button');
    guard(() =>
      busy(submit, 'Saving…', async () => {
        const integration = selectedIntegration();
        const form = new FormData();
        form.append('title', $('title').value);
        form.append('category', $('category').value);
        form.append('content', $('content').value);
        const file = $('file').files[0];
        if (file) {
          form.append('file', file);
        }
        const path = integration ? `/api/integrations/${integration.id}/import` : '/api/documents';
        await api(path, { method: 'POST', form });
        $('upload-form').reset();
        applySource();
        // A filter left on from earlier could hide the document just stored.
        clearDocumentFilters();
        await refreshDocuments();
        navigate('documents');
        setStatus(
          integration ? `Imported from ${integration.label} and encrypted.` : 'Document stored and encrypted.',
        );
      }),
    );
  });

  $('source').addEventListener('change', applySource);

  // The category filter offers the same categories a document can be stored
  // under, and a model learns from any of those same categories.
  for (const option of $('category').options) {
    $('document-filter').append(new Option(option.textContent, option.value));
    $('model-categories').append(categoryChoice(option));
  }
  $('document-search').addEventListener('input', renderDocuments);
  $('document-filter').addEventListener('change', renderDocuments);

  $('model-form').addEventListener('submit', (event) => {
    event.preventDefault();
    guard(() =>
      busy($('create-model-button'), 'Creating…', async () => {
        const categories = [...$('model-categories').querySelectorAll('input:checked')].map(
          (box) => box.value,
        );
        if (categories.length === 0) {
          throw new Error('Choose at least one category for the model to learn from.');
        }
        const { model } = await api('/api/models', {
          method: 'POST',
          body: { name: $('model-name').value, categories, order: Number($('model-order').value) },
        });
        $('model-form').reset();
        await refreshModels();
        navigate(`models/${model.id}`);
        setStatus('Model created. Train it to start using it.');
      }),
    );
  });

  $('train-button').addEventListener('click', () =>
    guard(async (origin) => {
      const modelId = state.modelId;
      const trained = await runModelAction(modelId, 'train', () =>
        api(`/api/models/${modelId}/train`, { method: 'POST' }),
      );
      if (!trained) {
        return;
      }
      await refreshModels();
      // Another model may be on screen by now, and this is not news about it.
      if (state.modelId !== modelId) {
        return;
      }
      const { report } = trained.model;
      setStatus(
        `Trained on ${plural(report.documents, 'document')} and ${plural(report.words, 'word')}.`,
        false,
        origin,
      );
      await showModel(modelId);
    }),
  );

  $('ask-model-button').addEventListener('click', () => {
    $('ask-model').value = String(state.modelId);
    navigate('ask');
  });

  $('delete-model-button').addEventListener('click', () =>
    guard(async () => {
      const modelId = state.modelId;
      const name = $('model-title').textContent;
      // Deleting a model is irreversible, so it is always confirmed.
      if (!window.confirm(`Delete the model “${name}”? The documents it learned from are kept.`)) {
        return;
      }
      const deleted = await runModelAction(modelId, 'delete', () =>
        api(`/api/models/${modelId}`, { method: 'DELETE' }),
      );
      if (!deleted) {
        return;
      }
      await refreshModels();
      // Only the deleted model's own page gives way to the list.
      if (state.modelId === modelId) {
        navigate('models');
        setStatus('Model deleted.');
      }
    }),
  );

  $('try-text').addEventListener('input', () => schedulePrediction());

  $('ask-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.ergoReady) {
      return;
    }
    const submit = $('ask-button');
    guard(() =>
      busy(submit, 'Asking…', async () => {
        setStatus('');
        const question = $('question').value;
        const modelId = $('ask-model').value;
        const result = await api('/api/ask', {
          method: 'POST',
          body: modelId === '' ? { question } : { question, modelId: Number(modelId) },
        });
        renderAnswer(result);
      }),
    );
  });

  $('export-button').addEventListener('click', () =>
    guard((origin) =>
      busy($('export-button'), 'Preparing…', async () => {
        const data = await api('/api/account/export');
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = 'baby-model-export.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 0);
        setStatus('Export downloaded.', false, origin);
      }),
    ),
  );

  $('password-form').addEventListener('submit', (event) => {
    event.preventDefault();
    guard((origin) =>
      busy($('change-password-button'), 'Changing…', async () => {
        const newPassword = $('new-password').value;
        if (newPassword !== $('confirm-password').value) {
          throw new Error('The new password and its confirmation do not match.');
        }
        const { csrfToken, signedOutSessions } = await api('/api/account/password', {
          method: 'POST',
          body: { currentPassword: $('current-password').value, newPassword },
        });
        // The server replaces this session along with the password.
        state.csrfToken = csrfToken;
        clearPasswordChange();
        setStatus(
          signedOutSessions === 0
            ? 'Password changed.'
            : `Password changed and ${signedOutSessions} other ${signedOutSessions === 1 ? 'session' : 'sessions'} signed out.`,
          false,
          origin,
        );
        await refreshSessions();
      }),
    );
  });

  $('sign-out-others-button').addEventListener('click', () =>
    guard(async (origin) => {
      if (!window.confirm('Sign out every other device and browser using your account?')) {
        return;
      }
      let signedOut = 0;
      await busy($('sign-out-others-button'), 'Signing out…', async () => {
        ({ signedOut } = await api('/api/account/sessions/others', { method: 'DELETE' }));
      });
      setStatus(
        signedOut === 0
          ? 'No other session was signed in.'
          : `Signed out ${signedOut} other ${signedOut === 1 ? 'session' : 'sessions'}.`,
        false,
        origin,
      );
      await refreshSessions();
    }),
  );

  $('delete-account-button').addEventListener('click', () =>
    guard(async () => {
      if (!window.confirm('Permanently delete your account, every document and every model?')) {
        return;
      }
      await busy($('delete-account-button'), 'Deleting…', async () => {
        await api('/api/account', { method: 'DELETE' });
      });
      showSignedOut();
      setStatus('Account and all documents erased.');
    }),
  );
  $('ergo-retry').addEventListener('click', () => refreshErgo());
}

function isCrossRegion(value) {
  return value !== null && typeof value === 'object' &&
    (value.scope === 'global' || value.scope === 'unknown' ||
      (value.scope === 'geographic' && typeof value.geography === 'string' && value.geography !== ''));
}

/**
 * A Bedrock cross-Region inference profile may run a request outside the
 * Region its host names, so say where it may run instead. Ends with a space.
 */
function crossRegionNote(crossRegion) {
  if (!crossRegion) {
    return '';
  }
  if (crossRegion.scope === 'unknown') {
    return 'Depending on the inference profile it uses, AWS may process them in AWS Regions other than ' +
      'the one its host names. ';
  }
  const regions = crossRegion.scope === 'global'
    ? 'any supported commercial AWS Region worldwide'
    : `any AWS Region in the ${crossRegion.geography} geography`;
  return `Through the cross-Region inference profile it uses, AWS may process them in ${regions}, ` +
    'not only the Region its host names. ';
}

/**
 * Says on the sign-in page, on the Ask page and in the footer whether, and
 * where, questions are sent to Amazon Ergo. Until the server has said, the
 * page claims neither.
 */
async function refreshErgo() {
  let ergo;
  $('ergo-retry').disabled = true;
  try {
    ergo = await api('/api/ergo');
    if (typeof ergo.enabled !== 'boolean' || (ergo.enabled &&
      (typeof ergo.host !== 'string' || !ergo.host || typeof ergo.model !== 'string' || !ergo.model ||
        (ergo.location !== undefined && (typeof ergo.location !== 'string' || !ergo.location)) ||
        (ergo.crossRegion !== undefined && !isCrossRegion(ergo.crossRegion))))) {
      throw new Error('Invalid Ergo configuration');
    }
  } catch {
    $('ergo-error').hidden = false;
    $('ergo-retry').disabled = false;
    return;
  }
  const encrypted = 'Documents are encrypted at rest with a key unique to your account';
  const where = ergo.enabled ? `${ergo.host}${ergo.location ? ` (${ergo.location})` : ''}` : '';
  const processing = ergo.enabled ? crossRegionNote(ergo.crossRegion) : '';
  $('privacy-note').textContent = ergo.enabled
    ? `${encrypted}. To write answers, this server sends your question and the passages of your ` +
      `documents that best match it, with their titles and categories, to Amazon Ergo at ${where}. ` +
      `${processing}Nothing else from your vault leaves this server.`
    : `${encrypted} and are never shared with any third party or external model provider.`;
  const requests = ergo.enabled
    ? 'no third-party requests other than to Amazon Ergo'
    : 'no third-party requests';
  $('footer-note').textContent =
    `Private by design: no analytics, ${requests}, encrypted storage, full export and erasure controls.`;
  $('ask-ergo').textContent = ergo.enabled
    ? `Answers are written by Amazon Ergo (${ergo.model}) at ${where} from the passages that ` +
      `best match your question, which are sent there with it.${processing ? ` ${processing.trim()}` : ''}`
    : '';
  $('ask-ergo').hidden = !ergo.enabled;
  $('ergo-error').hidden = true;
  state.ergoReady = true;
  $('ask-button').disabled = false;
  $('ergo-retry').disabled = false;
}

async function boot() {
  applyTheme(storedTheme());
  wire();
  // The Ask button remains disabled until this disclosure is known.
  refreshErgo();
  try {
    const session = await api('/api/auth/me');
    showSignedIn(session);
    await refreshIntegrations();
    await refreshDocuments();
    await refreshModels();
  } catch {
    showSignedOut();
  }
}

boot();
