// The list of meetings, the start page and the page of one meeting. The recording itself is in room.js.
import { $, action, announce, api, closeToasts, when, signedIn, askText, clock, dayName, dirOf, el, failed, hour, icon, inOrder, isArabic, length, menu, onPhone, stream, toast } from './ui.js';
import { canRecord, canRecordMeeting, sendLeft } from './capture.js';
import { line, now, onChange, room, start, Wave } from './room.js';
import { onPad, sendPads, typed, unsavedPad } from './pads.js';
import { pieces, plain } from './words.js';

const page = $('page');
const DOWNLOAD = 'https://github.com/AliProgrammin/meeting-notes#install';
let meetings = null; // the list, newest first
let person = null;
let speech = false; // the speech server is ready
let leave = () => {}; // stops the timers of the page that is open
const hiddenNow = new Set(); // deleted on the screen, and on the server when the message with Undo is gone

const visible = () => (meetings ?? []).filter(m => !hiddenNow.has(m.id) && m.id !== now?.meeting.id);

// ---------------------------------------------------------------- the list

let found = null; // the result of a search: Map of id -> text
function drawList() {
  const list = $('list'), focused = list.contains(document.activeElement) && document.activeElement.getAttribute('href');
  const trouble = (text, run) => list.replaceChildren(el('div', { class: 'empty', role: 'status' }, el('p', {}, text), el('button', { onclick: action(run) }, 'Try again')));
  if (!meetings && noList) return trouble('Your meetings did not load.', load);
  if (searchFailed) return trouble('The search did not work.', searchNow);
  if (!meetings) return list.replaceChildren(...[1, 2, 3, 4].map(() => el('div', { class: 'row-ghost' }, el('i'), el('i'))));
  const rows = visible().filter(m => !found || found.has(m.id));
  const open = location.hash.slice(2).split('/')[0];
  const out = [];
  let day = null;
  for (const m of rows) {
    const d = dayName(m.createdAt);
    if (d !== day) out.push(el('h2', {}, day = d));
    out.push(el('a', { class: 'item', href: `#/${m.id}${found?.get(m.id)?.tab ? `/${found.get(m.id).tab}` : ''}`, 'aria-current': m.id === open ? 'page' : null, onclick: e => { if (location.hash === e.currentTarget.getAttribute('href')) show(); } },
      el('span', { class: 'name', dir: dirOf(m.title), lang: isArabic(m.title) ? 'ar' : null }, m.title),
      el('span', { class: 'about' }, m.status === 'transcribing' ? [el('span', { class: 'spinner' }), 'Writing the notes']
        : m.status === 'recording' ? (m.live ? [el('i', { class: 'dot' }), 'Recording in another tab'] : [`${when(m.createdAt)},`, el('span', { class: 'open' }, 'not finished')]) : m.status === 'failed' ? [`${when(m.createdAt)},`, el('span', { class: 'open' }, 'no text')]
          : `${when(m.createdAt)}, ${length(m.duration)}`),
      found?.get(m.id)?.text && el('span', { class: 'match', dir: dirOf(found.get(m.id).text) }, mark(found.get(m.id).text, $('search').value))));
  }
  if (!rows.length) out.push(el('p', { class: 'empty', role: 'status' }, found ? 'No meeting has these words.' : 'Your meetings come here. Only you can see them.'));
  list.replaceChildren(...out);
  if (focused) list.querySelector(`a[href="${focused}"]`)?.focus({ preventScroll: true });
}
/** The text with the searched words marked. */
const mark = (text, query) => pieces(text, query.trim().split(/\s+/).filter(w => w.length > 1)).map(([t, hit]) => (hit ? el('mark', {}, t) : t));

let noList = false, reload = null, searchFailed = false;
async function load() {
  const waited = new Set((meetings ?? []).filter(m => m.status === 'transcribing').map(m => m.id));
  try { meetings = (await api('GET', '/meetings')).meetings; } catch (e) {
    if (!meetings) { noList = true; clearTimeout(reload); reload = setTimeout(() => load().catch(() => {}), 6000); drawList(); }
    throw e;
  }
  noList = false;
  drawList();
  for (const m of meetings) if (waited.has(m.id) && m.status === 'ready' && !location.hash.startsWith(`#/${m.id}`)) toast(`The notes are ready: ${short(m.title)}`, { action: 'Open', run: () => { location.hash = `#/${m.id}`; }, ms: 9000, of: `ready ${m.id}` });
}
const short = t => (t.length > 40 ? `${t.slice(0, 40)}...` : t);
// A recording of another tab or device ends without a sign to this page.
setInterval(async () => {
  if (document.hidden || !visible().some(m => m.status === 'recording')) return;
  await load().catch(() => {});
  const m = visible().find(x => x.id === shown?.id);
  if (m && shown.status === 'recording' && location.hash.startsWith(`#/${m.id}`) && (m.status !== 'recording' || !m.live !== !shown.live)) show();
}, 8000);
setInterval(() => { if (!document.hidden && visible().some(m => m.status === 'transcribing' && !location.hash.startsWith(`#/${m.id}`))) load().catch(() => {}); }, 4000);

let searching = null;
async function searchNow() {
  clearTimeout(searching);
  const q = $('search').value.trim();
  searchFailed = false;
  if (!q) { found = null; return drawList(); }
  let r;
  try { r = await api('GET', `/search?q=${encodeURIComponent(q)}`); } catch (e) { if ($('search').value.trim() === q) { searchFailed = true; drawList(); } throw e; }
  if ($('search').value.trim() !== q) return;
  found = new Map(r.found.map(f => [f.id, f]));
  drawList();
}
function search() {
  clearTimeout(searching);
  if (!$('search').value.trim()) return searchNow();
  searching = setTimeout(() => searchNow().catch(failed), 220);
}

function drawNow() {
  const a = $('now');
  a.hidden = !now;
  $('new').hidden = !!now;
  document.body.classList.toggle('recording', !!now);
  if (now) a.replaceChildren(el('i', { class: 'dot' }), el('span', { id: 'now-name', class: 'name', dir: 'auto' }, now.meeting.named ? now.meeting.title : 'Recording'), el('span', { id: 'now-clock' }, clock(now.r.seconds)));
  document.title = 'Meeting Notes';
}

// ---------------------------------------------------------------- the start page

/** Ask the server to be ready, and show when it is. */
async function warm() {
  if (now || !canRecord()) return;
  try { speech = (await api('POST', '/warm')).ready; } catch { return; }
  for (let i = 0; i < 40 && !speech; i++) {
    drawReady();
    await new Promise(done => setTimeout(done, 2500));
    if (now) return;
    try { speech = (await api('GET', '/warm')).ready; } catch { /* try again */ }
  }
  drawReady();
}
function drawReady() {
  const r = $('ready');
  if (r) r.replaceChildren(el('i', { class: speech ? 'dot good' : 'dot wait' }), speech ? 'Live text is ready' : 'The live text starts soon. You can record now.');
}

/** The hours of this month are used: say it before somebody shares a tab. */
function limit() {
  const box = $('problem');
  if (!box || !person || person.usedHours < person.maxHours) return;
  box.replaceChildren(icon('warn', 18), el('span', {}, `The team used its ${person.maxHours} hours for this month. Ask the owner of this website to raise the limit.`));
  box.hidden = false;
  for (const b of page.querySelectorAll('.choice')) b.disabled = true;
}

function home() {
  if (!canRecord()) {
    return el('div', { class: 'home' }, el('section', { class: 'stage' }, el('h1', {}, 'This browser cannot record'), el('p', { class: 'lead' }, /iPhone|iPad/.test(navigator.userAgent) ? 'Update your iPhone or iPad to the newest version, or record on a computer. You can read your meetings here.' : 'Open this page in Chrome, Edge or Brave to record. You can read your meetings here.')));
  }
  const online = canRecordMeeting();
  const saved = { language: localStorage.getItem('language') ?? 'auto' };
  const wave = new Wave(4);
  const title = el('input', { id: 'title', maxLength: 120, placeholder: 'Title (optional)', autocomplete: 'off', 'aria-label': 'Title of the meeting', dir: 'auto',
    onkeydown: e => { if (e.key === 'Enter') page.querySelector('.choice').click(); } });
  const language = el('select', { 'aria-label': 'Language of the notes', onchange: () => localStorage.setItem('language', language.value) },
    ...[['auto', 'Notes: meeting language'], ['en', 'Notes: English'], ['ar', 'Notes: Arabic']].map(([v, t]) => el('option', { value: v, selected: v === saved.language }, t)));
  const problem = el('p', { id: 'problem', class: 'problem', role: 'alert', hidden: true });
  const go = kind => action(async () => {
    problem.hidden = true;
    try { await start({ kind, title: title.value, language: language.value }); } catch (e) { problem.replaceChildren(icon('warn', 18), el('span', {}, e.message)); problem.hidden = false; }
  });

  // Two people talk in turns while nothing is recorded.
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let t = 0;
  const breathe = () => {
    t += 1 / 34;
    const loud = Math.sin((t % 1) * Math.PI) ** 0.7 * (0.1 + 0.4 * Math.random()), other = 0.015 * Math.random();
    wave.push(...(Math.floor(t) % 2 ? [other, loud] : [loud, other]));
  };
  for (let i = 0; i < 400; i++) breathe();
  const timer = setInterval(() => { if (document.hidden) return; if (!still) breathe(); wave.draw(); }, still ? 1000 : 70);
  leave = () => clearInterval(timer);
  queueMicrotask(() => { wave.draw(); drawReady(); limit(); });

  return el('div', { class: 'home' },
    el('section', { class: 'stage' },
      el('p', { id: 'ready', class: 'ready', role: 'status' }),
      el('h1', {}, 'Talk. The notes write themselves.'),
      wave.canvas,
      el('div', { class: 'fields' }, title, language),
      el('div', { class: 'choices' },
        online && el('button', { class: 'choice main', onclick: go('online') }, icon('tab', 26), el('span', {}, el('b', {}, 'Record an online meeting'), el('small', {}, 'Google Meet, Teams or Zoom in a browser tab'))),
        el('button', { class: `choice ${online ? '' : 'main'}`, onclick: go('room') }, icon('room', 26), el('span', {}, el('b', {}, 'Record this room'), el('small', {}, 'People around you, with the microphone')))),
      problem,
      el('p', { class: 'consent' }, 'Tell the others that you record, and get their consent.')),
    online ? el('section', { class: 'how' },
      el('h2', {}, 'When the browser asks what to share'),
      el('ol', { class: 'steps' },
        el('li', {}, el('div', { class: 'pic pick', 'aria-hidden': 'true' }, el('i'), el('i', { class: 'on' }), el('i')), el('p', {}, el('b', {}, 'Pick the tab of the meeting.'), ' A tab gives the best sound.')),
        el('li', {}, el('div', { class: 'pic switch', 'aria-hidden': 'true' }, el('span', {}, 'Also share tab audio'), el('i')), el('p', {}, el('b', {}, 'Keep the tab audio on.'), ' Without it, only your voice is written.')),
        el('li', {}, el('div', { class: 'pic share', 'aria-hidden': 'true' }, el('i'), el('b', {}, 'Share')), el('p', {}, el('b', {}, 'Click Share.'), ' No robot joins, and no video is saved.'))),
      el('details', {}, el('summary', {}, 'You use the Teams or Zoom app?'),
        el('p', {}, 'The browser cannot hear another program on a Mac. Open the meeting link in Chrome, Edge or Brave and choose "Continue on this browser" or "Join from your browser".'),
        el('p', {}, 'On Windows you can also share the entire screen with "Also share system audio" on.'),
        el('p', {}, 'The ', el('a', { href: DOWNLOAD, target: '_blank', rel: 'noopener' }, 'desktop app'), ' for Windows, Mac and Linux records any program and keeps the sound on your computer.')))
      : el('section', { class: 'how' }, el('p', {}, 'To record an online meeting, open this page in Chrome, Edge or Brave on a computer.')));
}

// ---------------------------------------------------------------- one meeting

const WORDS = {
  en: { summary: 'Summary', by: 'Written by AI from a recording. Check names, numbers and dates.', decisions: 'Decisions', tasks: 'Tasks', questions: 'Open questions', you: 'You' },
  ar: { summary: 'الملخص', by: 'كتبها الذكاء الاصطناعي من تسجيل. راجع الأسماء والأرقام والتواريخ.', decisions: 'القرارات', tasks: 'المهام', questions: 'أسئلة مفتوحة', you: 'أنت' },
};
const wordsFor = n => WORDS[isArabic([...n.summary, ...n.decisions].join(' ')) ? 'ar' : 'en'];
/** The name of the person from the address: sara.ali@example.com is Sara Ali. */
const myName = () => (person?.email ?? '').split('@')[0].split(/[^\p{L}]+/u).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ') || 'You';
const isMe = owner => ['you', 'أنت'].includes(owner.toLowerCase());
const fullDate = (m, ar) => new Date(m.createdAt).toLocaleString(ar ? 'ar-u-nu-latn' : [], { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The notes as text for other people: with # and [ ] for a file, or plain for a message. */
function asText(m, marked) {
  const n = m.notes, w = wordsFor(n), ar = w === WORDS.ar, h = (t, level = '##') => (marked ? `${level} ${t}` : t), part = (t, items) => (items.length ? ['', h(t), ...(marked ? [''] : []), ...items] : []);
  const task = t => [t.task, [isMe(t.owner) ? myName() : t.owner, t.due].filter(Boolean).join(ar ? '، ' : ', ')].filter(Boolean).join(' - ');
  return [h(m.title, '#'), ...(marked ? [''] : []), fullDate(m, ar),
    ...part(w.summary, n.summary.map(s => `- ${s}`)), ...part(w.tasks, n.tasks.map((t, i) => `- ${marked ? (m.ticks.includes(i) ? '[x] ' : '[ ] ') : ''}${task(t)}`)),
    ...part(w.decisions, n.decisions.map(s => `- ${s}`)), ...part(w.questions, n.questions.map(s => `- ${s}`)), '', w.by].join('\n');
}
const transcriptText = m => m.transcript.map(s => `${m.names?.[s.who] ?? (s.who === 'You' ? myName() : s.who)} ${clock(s.start)}\n${s.text}`).join('\n\n');
async function toClipboard(text) {
  try { await navigator.clipboard.writeText(text); } catch { throw new Error('The browser did not allow to copy. Click in the page and try again.'); }
}
async function copy(text, message = 'Copied') {
  await toClipboard(text);
  toast(message, { ms: 1800 });
}
async function email(m) {
  // Mail programs cut a long link, so long notes go through the clipboard.
  const link = body => `mailto:?subject=${encodeURIComponent(m.title)}&body=${encodeURIComponent(body)}`;
  let to = link(asText(m));
  if (to.length > 1900) { await copy(asText(m), 'The notes are copied. Paste them in the email.'); to = link(''); }
  location.href = to;
}
function download(name, text) {
  const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/markdown' })), download: `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.md` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

let ticking = Promise.resolve();
function notesView(m, fresh) {
  const n = m.notes;
  if (n?.empty) return el('div', { class: 'nothing' }, icon('off', 32), el('h2', {}, 'Nobody spoke in this recording'), el('p', {}, m.kind === 'online' ? 'If people did speak, the tab had no sound. Next time, keep "Also share tab audio" on.' : 'If people did speak, check the microphone of this device.'));
  if (!n) return el('div', { class: 'nothing' }, icon('warn', 32), el('h2', {}, 'The notes were not written'), el('p', {}, 'Your transcript is safe. You can try again.'), el('button', { class: 'primary', onclick: action(() => again(m)) }, 'Write the notes'));
  const w = wordsFor(n), rtl = w === WORDS.ar;
  const part = (key, items) => items.length > 0 && el('section', { class: `part ${key}` }, el('h2', {}, w[key]), items);
  const list = items => (items.length ? [el('ul', {}, items.map(t => el('li', { dir: dirOf(t) }, inOrder(t))))] : []);
  const tasks = n.tasks.map((t, i) => el('li', {}, el('label', { class: 'task' },
    el('input', { type: 'checkbox', checked: m.ticks.includes(i), onchange: async e => {
      const box = e.target;
      m.ticks = box.checked ? [...m.ticks, i] : m.ticks.filter(x => x !== i);
      try { await (ticking = ticking.catch(() => {}).then(() => api('PUT', `/meetings/${m.id}/ticks`, { done: m.ticks }))); } catch (x) { box.checked = !box.checked; m.ticks = box.checked ? [...m.ticks, i] : m.ticks.filter(y => y !== i); failed(x); }
    } }),
    el('span', { class: 'what', dir: dirOf(t.task) }, inOrder(t.task)), (t.owner || t.due) && el('span', { class: 'chips' }, t.owner && el('span', { class: `chip ${isMe(t.owner) ? 'you' : ''}`, dir: 'auto' }, isMe(t.owner) ? w.you : t.owner), t.due && el('span', { class: 'chip due', dir: 'auto' }, t.due)))));
  return el('article', { class: `notes ${fresh ? 'fresh' : ''}`, dir: rtl ? 'rtl' : 'ltr', lang: rtl ? 'ar' : null },
    part('summary', list(n.summary)), part('tasks', tasks.length ? [el('ul', { class: 'todo' }, tasks)] : []), part('decisions', list(n.decisions)), part('questions', list(n.questions)),
    el('p', { class: 'checked', dir: 'ltr', lang: 'en' }, 'AI wrote these notes. Check names, numbers and dates before you send them.'));
}

/** A button that copies, and says so in its own place. */
function copyButton(name, text, extra = {}) {
  const words = el('span', { class: extra.wide ? 'wide' : '' }, name), b = el('button', { 'aria-label': name, title: name, class: 'copy', onclick: action(async () => {
    await toClipboard(text());
    b.style.minWidth = `${b.offsetWidth}px`;
    b.firstChild.replaceWith(icon('check', 16));
    words.textContent = 'Copied';
    announce('Copied');
    clearTimeout(timer);
    timer = setTimeout(() => { b.firstChild.replaceWith(icon('copy', 16)); words.textContent = name; }, 1800);
  }) }, icon('copy', 16), words);
  let timer;
  return b;
}

function transcriptView(m) {
  if (!m.transcript?.length) return el('div', { class: 'nothing' }, icon('off', 32), el('h2', {}, 'There is no text'), el('p', {}, 'Nobody spoke in this recording.'));
  const rename = action(async () => {
    const others = await askText({ title: 'Who was the other person?', text: 'If you met one person, the transcript shows this name in place of "Others". Leave it empty for a group.', label: 'Name', value: m.names?.Others ?? '', button: 'Save' });
    if (others === null) return;
    Object.assign(m, { names: undefined }, await api('PATCH', `/meetings/${m.id}`, { others }));
    await show();
    if (m.notes?.summary && others) toast('Saved. Write the notes again with this name?', { action: 'Write again', run: () => again(m).catch(failed), ms: 9000, here: true });
  });
  const others = m.transcript.some(s => s.who === 'Others');
  const box = el('div', { class: 'lines still all' }, m.transcript.map((s, i) => line(s, m.names, m.transcript[i - 1])));
  const filter = el('input', { type: 'search', dir: 'auto', placeholder: 'Find in the transcript', 'aria-label': 'Find in the transcript', oninput: () => {
    const q = filter.value.trim();
    let n = 0;
    [...box.children].forEach((p, i) => { const s = m.transcript[i], hit = !q || plain(`${m.names?.[s.who] ?? s.who}\n${s.text}`).includes(plain(q)); p.hidden = !hit; n += hit; p.querySelector('.said').replaceChildren(...(q ? pieces(s.text, [q]).map(([t, hit]) => (hit ? el('mark', {}, t) : t)) : inOrder(s.text))); });
    none.hidden = n > 0;
    box.classList.toggle('all', !q);
  } });
  const none = el('p', { class: 'empty', role: 'status', hidden: true }, 'These words are not in the transcript.');
  // Somebody came from the search: mark the words and go to the first one.
  if (found?.get(m.id)?.tab === 'transcript') {
    const q = $('search').value;
    [...box.children].forEach((p, i) => { const parts = mark(m.transcript[i].text, q); if (parts.some(x => x instanceof Node)) p.querySelector('.said').replaceChildren(...parts); });
    setTimeout(() => box.querySelector('mark')?.scrollIntoView({ block: 'center' }), 0);
  }
  return el('div', {}, el('div', { class: 'tools' }, el('label', { class: 'search' }, filter), others && el('button', { onclick: rename }, icon('edit', 16), m.names?.Others ? 'Change the name' : 'Name the other person'),
    copyButton('Copy transcript', () => transcriptText(m))), box, none);
}

function padView(m) {
  const status = el('span', { class: 'quiet', role: 'status' });
  onPad(state => { status.textContent = state === 'Not saved' ? 'Not saved yet. Your text is safe in this browser and is sent again soon.' : state; });
  const pad = el('textarea', { class: 'pad', value: m.pad, dir: 'auto', maxLength: 50_000, placeholder: 'Only you see this text. To use it in the notes, click the button below.', 'aria-label': 'My notes',
    oninput: () => { m.pad = paper.textContent = pad.value; typed(m.id, m.pad); } });
  const paper = el('div', { class: 'pad-paper', dir: 'auto' }, m.pad);
  return el('div', {}, pad, paper, el('div', { class: 'tools' }, status, el('button', { onclick: action(async () => { await sendPads(); await again(m); }) }, icon('again', 16), 'Write the notes again with this')));
}

async function again(m, wish) {
  const close = toast(wish?.undo ? 'Bringing the old notes back' : 'Writing the notes again', { ms: 90_000 }), had = !!m.notes?.summary, old = page.querySelector('.notes');
  old?.classList.add('busy');
  let got;
  try { got = await api('POST', `/meetings/${m.id}/notes`, wish ?? {}, { ms: 200_000 }); } finally { close(); old?.classList.remove('busy'); }
  Object.assign(m, { notesError: undefined }, got);
  const row = meetings?.find(x => x.id === m.id);
  if (row) row.title = m.title;
  drawList();
  if (location.hash.startsWith(`#/${m.id}`)) { shown = m; if (location.hash === `#/${m.id}`) await show(true); else location.hash = `#/${m.id}`; }
  if (!wish?.undo) toast('The new notes are ready', had ? { action: 'Undo', run: () => again(m, { undo: true }).catch(failed), ms: 9000, of: `again ${m.id}` } : {});
}

function remove(m) {
  closeToasts(`again ${m.id}`);
  hiddenNow.add(m.id);
  shown = null;
  location.hash = '#/';
  drawList();
  let undone = false; // or really deleted
  const real = () => { if (!undone && hiddenNow.has(m.id)) { undone = true; removeEventListener('pagehide', real); return api('DELETE', `/meetings/${m.id}`, undefined, { keepalive: true }).then(() => { meetings = meetings.filter(x => x.id !== m.id); }, e => { failed(e); }).finally(() => { hiddenNow.delete(m.id); drawList(); }); } };
  addEventListener('pagehide', real);
  toast(`"${short(m.title)}" is deleted`, { action: 'Undo', ms: 7000, done: real, run: () => { undone = true; removeEventListener('pagehide', real); hiddenNow.delete(m.id); drawList(); location.hash = `#/${m.id}`; } });
}

function more(e, m) {
  const n = m.notes?.summary && m.notes, spoken = m.transcript?.length > 0;
  const as = (v, t) => [t, 'again', () => again(m, { language: v }).catch(failed), '', (m.language ?? 'auto') === v];
  menu(e.currentTarget, [
    n && ['Send by email', 'mail', () => email(m).catch(failed)],
    n && ['Save as a file', 'save', () => download(m.title, asText(m, true) + (spoken ? `\n\n## Transcript\n\n${transcriptText(m)}\n` : '\n'))],
    n && ['Print or save as PDF', 'print', () => { location.hash = `#/${m.id}`; setTimeout(() => print(), 150); }],
    ...(m.status === 'ready' && spoken ? [n && null, el('p', { class: 'menu-title' }, 'Write the notes again'), as('auto', 'In the language of the meeting'), as('en', 'In English'), as('ar', 'In Arabic')] : []),
    (n || spoken) && null,
    !m.live && ['Delete', 'trash', () => remove(m), 'danger'],
  ].filter(i => i !== undefined && i !== 0 && i !== ''));
}

// Questions about a meeting. They stay until the page is loaded again, and an answer goes on when the person looks elsewhere.
const talks = new Map(); // meeting id -> { items, coming: the answer until now or null, draw, stop }
const IDEAS = ['What did I promise to do?', 'Write a follow-up email', 'What was not decided?'];
function askBox(m) {
  if (!talks.has(m.id)) talks.set(m.id, { items: [], coming: null });
  const talk = talks.get(m.id);
  const log = el('div', { class: 'talk' });
  const input = el('textarea', { rows: 1, placeholder: 'Ask about this meeting', 'aria-label': 'Ask about this meeting', dir: 'auto', maxLength: 2000,
    oninput: () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; can(); },
    onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(input.value); } } });
  const send = el('button', { class: 'round primary', 'aria-label': 'Ask', disabled: true, onclick: () => (talk.coming === null ? ask(input.value) : talk.stop.abort()) }, icon('send', 18));
  const can = () => {
    const busy = talk.coming !== null, name = busy ? 'Stop the answer' : 'Ask';
    send.disabled = !busy && !input.value.trim();
    if (send.ariaLabel === name) return;
    send.ariaLabel = send.title = name;
    send.replaceChildren(icon(busy ? 'stop' : 'send', 18));
  };
  const ideas = el('div', { class: 'ideas' }, IDEAS.map(t => el('button', { onclick: () => ask(t) }, t)));
  // On a phone the whole window scrolls, on a computer only the page.
  const scroller = () => (getComputedStyle(page).overflowY === 'visible' ? document.scrollingElement : page);
  const toEnd = () => { const s = scroller(); s.scrollTop = s.scrollHeight; };
  /** Lines that begin with "- " are a list. */
  const rich = text => {
    const out = [];
    for (const row of text.trim().split('\n')) {
      const item = row.match(/^\s*[-*•] +(.+)/)?.[1], last = out.at(-1);
      if (item) (last?.tagName === 'UL' ? last : out[out.push(el('ul')) - 1]).append(el('li', { dir: dirOf(item) }, inOrder(item)));
      else if (row.trim() || (last && last.tagName !== 'UL')) out.push(el('div', { dir: dirOf(row) }, row ? inOrder(row) : el('br')));
    }
    return out;
  };
  const bubble = (role, content) => el('div', { class: `bubble ${role}`, dir: typeof content === 'string' ? dirOf(content) : null }, typeof content !== 'string' ? content : role === 'user' ? inOrder(content) : rich(content));
  const reply = q => el('div', { class: 'reply' }, bubble('assistant', q.content), el('button', { class: 'round', 'aria-label': 'Copy the answer', title: 'Copy', onclick: action(() => copy(q.content)) }, icon('copy', 16)));
  let wait = null;
  talk.draw = more => {
    const s = scroller(), low = s.scrollHeight - s.scrollTop - s.clientHeight < 160;
    if (more && wait?.isConnected) { wait.replaceChildren(...rich(talk.coming)); wait.dir = dirOf(talk.coming); }
    else {
      wait = talk.coming === null ? null : bubble('assistant', talk.coming || el('span', { class: 'dots', role: 'img', 'aria-label': 'Thinking' }, el('i'), el('i'), el('i')));
      log.replaceChildren(...talk.items.map(q => (q.role !== 'user' ? reply(q) : !q.failed ? bubble('user', q.content) : el('div', { class: 'unanswered' }, bubble('user', q.content),
        el('button', { onclick: () => { if (talk.coming === null) { talk.items.splice(talk.items.indexOf(q), 1); ask(q.content, false); } } }, icon('again', 16), 'Ask again')))), ...(wait ? [wait] : []));
      ideas.hidden = talk.items.length > 0;
      can();
    }
    if (low && log.isConnected && talk.items.length) toEnd();
  };
  async function ask(text, typed = true) {
    text = text.trim();
    if (!text || talk.coming !== null) return;
    if (typed) { input.value = ''; input.style.height = 'auto'; }
    const question = { role: 'user', content: text };
    talk.items.push(question);
    talk.coming = '';
    talk.stop = new AbortController();
    talk.draw();
    if (!onPhone) input.focus({ preventScroll: true });
    toEnd();
    try {
      const got = await stream(`/meetings/${m.id}/ask`, { questions: talk.items.filter(q => !q.failed).slice(-9) }, t => { talk.coming = t; talk.draw(true); }, talk.stop.signal);
      talk.items.push({ role: 'assistant', content: got.trim() || 'No answer came. Ask again.' });
      announce(got);
    } catch (e) {
      // A stopped answer stays as far as it came.
      if (talk.stop.signal.aborted && talk.coming) talk.items.push({ role: 'assistant', content: talk.coming });
      else { question.failed = true; if (!talk.stop.signal.aborted) failed(e); }
    }
    talk.coming = null;
    talk.draw();
  }
  talk.draw();
  return [el('section', { class: 'ask', 'aria-label': 'Questions and answers' }, log, ideas), el('div', { class: 'composer' }, input, send)];
}

const TABS = [['', 'Notes'], ['transcript', 'Transcript'], ['mine', 'My notes']];
let shown = null; // the meeting that is on the page

function meetingView(m, tab, fresh) {
  const title = el('textarea', { class: 'title', rows: 1, value: m.title, maxLength: 120, dir: 'auto', 'aria-label': 'Title of the meeting', spellcheck: false,
    oninput: () => fit(), onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); title.blur(); } if (e.key === 'Escape') { title.value = m.title; title.blur(); } },
    onchange: () => rename() });
  const rename = action(async () => {
      if (!title.value.trim()) { title.value = m.title; return; }
      let got;
      try { got = await api('PATCH', `/meetings/${m.id}`, { title: title.value }); } catch (e) { return toast(`The title is not saved. ${e.message}`, { kind: 'error', action: 'Try again', run: rename, here: true }); }
      m.title = title.value = got.title; m.named = true;
      const row = meetings?.find(x => x.id === m.id);
      if (row) row.title = got.title;
      document.title = `${got.title} - Meeting Notes`;
      drawList(); fit();
    });
  const fit = () => { title.style.height = 'auto'; title.style.height = `${title.scrollHeight}px`; };
  requestAnimationFrame(fit);
  const ready = m.status === 'ready';
  const has = ready && m.notes?.summary;
  const tabs = el('div', { class: 'tabs', role: 'tablist', onkeydown: e => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const at = TABS.findIndex(([id]) => id === tab), to = TABS.at((at + step) % TABS.length)[0];
    location.hash = `#/${m.id}${to && `/${to}`}`;
    setTimeout(() => page.querySelector('[role=tab][aria-selected=true]')?.focus(), 30);
  } }, TABS.map(([id, text]) => el('a', { role: 'tab', id: `tab-${id || 'notes'}`, 'aria-selected': String(id === tab), 'aria-controls': 'panel', tabindex: id === tab ? 0 : -1, href: `#/${m.id}${id && `/${id}`}` }, text)));
  return el('div', { class: 'meeting' },
    el('header', { class: 'head' },
      el('a', { class: 'back', href: '#/' }, icon('back', 18), 'Meetings'),
      el('h1', { class: 'hidden' }, m.title), title,
      el('div', { class: 'meta' }, el('span', { class: 'on-screen' }, `${dayName(m.createdAt, true)}, ${hour(m.createdAt)}`), el('span', { class: 'on-paper', dir: m.notes?.summary && wordsFor(m.notes) === WORDS.ar ? 'rtl' : 'ltr' }, fullDate(m, m.notes?.summary && wordsFor(m.notes) === WORDS.ar)), m.duration && el('span', {}, length(m.duration)),
        el('div', { class: 'actions' }, has && copyButton('Copy notes', () => asText(m), { wide: true }),
          el('button', { class: 'round', 'aria-label': 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: e => more(e, m) }, icon('more', 20)))),
      ready && tabs),
    el('div', { id: 'panel', role: ready ? 'tabpanel' : null, 'aria-labelledby': ready ? `tab-${tab || 'notes'}` : null }, ready ? (tab === 'transcript' ? transcriptView(m) : tab === 'mine' ? padView(m) : notesView(m, fresh)) : stateView(m)),
    ready && m.transcript?.length > 0 && tab !== 'mine' && askBox(m));
}

/** A meeting without notes: not finished, in work, or failed. */
function stateView(m) {
  if (m.status === 'failed') return el('div', { class: 'nothing' }, icon('warn', 32), el('h2', {}, 'This recording has no text'), el('p', {}, m.error));
  if (m.status === 'recording' && m.live) return el('div', { class: 'nothing' }, icon('mic', 32), el('h2', {}, 'This meeting is being recorded'), el('p', {}, 'It runs in another tab or on another device. The notes come here when it ends.'), el('button', { onclick: () => show() }, 'Look again'));
  if (m.status === 'recording') {
    return el('div', { class: 'nothing' }, icon('mic', 32), el('h2', {}, 'This recording was not finished'), el('p', {}, 'The tab was closed or lost its connection. The sound until then is saved. The notes come later without a click, or now with this button.'),
      el('button', { class: 'primary', onclick: action(async () => { await api('POST', `/meetings/${m.id}/finish`, {}); await load(); await show(); }) }, 'Write the notes from the saved part'));
  }
  return el('div', { class: 'writing' }, el('div', { class: 'writing-top' }, el('span', { class: 'spinner big' }), el('div', {}, el('h2', { id: 'step', role: 'status' }, 'Writing the last words'), el('p', { id: 'step-text' }, 'This takes some seconds.'))),
    el('div', { class: 'ghost', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'), el('i'), el('i')), el('div', { id: 'text', class: 'lines still all' }));
}

/** While the notes are written: show the text that is there, and go to the notes when they are ready. */
function follow(m) {
  let timer = null, over = false, lines = [];
  const began = Date.now();
  leave = () => { over = true; clearTimeout(timer); };
  const look = async () => {
    try {
      const [got, live] = await Promise.all([api('GET', `/meetings/${m.id}`), api('GET', `/meetings/${m.id}/live?from=0`)]);
      if (over) return;
      if (got.status !== 'transcribing') {
        shown = got;
        await load();
        if (over) return;
        announce(got.status === 'ready' ? 'The notes are ready' : 'This recording has no text');
        return show(true);
      }
      lines = got.transcript ?? (live.lines.length ? live.lines : lines);
      $('text').replaceChildren(...lines.slice(-6).map((s, i, all) => line(s, m.names, all[i - 1])));
      const left = Math.max(0, m.duration - live.upto), slow = Date.now() - began > 4000;
      const say = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
      say('step', got.transcript ? 'Writing the notes' : live.ready ? 'Writing the last words' : 'Starting the speech server');
      say('step-text', got.transcript ? 'Almost there.' : !live.ready ? 'This takes about half a minute. You can close this page, the notes come anyway.'
        : slow && left > 40 ? `${length(left)} of sound to go. You can close this page, the notes come anyway.` : 'This takes some seconds.');
    } catch (e) { if (e.status === 404) return show(); }
    if (!over) timer = setTimeout(look, 1000);
  };
  timer = setTimeout(look, 500);
}

// ---------------------------------------------------------------- the pages

let turn = 0;
async function show(fresh = false) {
  const mine = ++turn;
  leave(); leave = () => {};
  onPad(() => {});
  const [id, tab = ''] = location.hash.startsWith('#/') ? location.hash.slice(2).split('/') : [''];
  document.body.classList.toggle('at-list', !id);
  document.body.classList.toggle('at-room', id === 'live');
  drawList();
  const put = (view, top = true, name = 'Meeting Notes') => {
    const had = document.activeElement, was = !had || had === document.body || page.contains(had) || had.closest('.item, .new, .now, .skip, .brand, .toast'), onTab = had?.role === 'tab';
    page.replaceChildren(view);
    page.setAttribute('aria-label', name);
    if (top) page.scrollTop = 0;
    // The keyboard and a screen reader go on at the new content. The first page does not take the focus.
    if (was && mine > 1) (onTab && page.querySelector('[role=tab][aria-selected=true]') || page).focus({ preventScroll: true });
  };
  if (id === 'live' && !now) { location.replace('#/'); return; }
  document.title = 'Meeting Notes';
  closeToasts(`ready ${id}`);
  if (id === 'live' || (id && id === now?.meeting.id)) return put(room(), true, 'Recording');
  if (!id) return put(now ? room() : home());
  try {
    if (hiddenNow.has(id)) throw Object.assign(new Error(), { status: 404 });
    if (shown?.id !== id) {
      page.replaceChildren(el('div', { class: 'meeting' }, el('div', { class: 'ghost', 'aria-label': 'Loading' }, el('i'), el('i'), el('i'), el('i'))));
      const m = await api('GET', `/meetings/${id}`);
      if (mine !== turn) return;
      shown = m;
      m.pad = unsavedPad(id) ?? m.pad;
    } else if (!fresh && shown.status !== 'ready') {
      const m = await api('GET', `/meetings/${id}`);
      if (mine !== turn) return;
      shown = m;
    }
    const same = page.querySelector('.meeting')?.dataset.id === id;
    const view = meetingView(shown, tab, fresh);
    view.dataset.id = id;
    put(view, !same || fresh, shown.title);
    document.title = `${shown.title} - Meeting Notes`;
    if (shown.status === 'transcribing') follow(shown);
  } catch (e) {
    if (mine !== turn) return;
    put(el('div', { class: 'meeting' }, el('a', { class: 'back', href: '#/' }, icon('back', 18), 'Meetings'), el('div', { class: 'nothing' }, icon('warn', 32), el('h2', {}, e.status === 404 ? 'This meeting is not here' : 'This page did not load'), el('p', {}, e.status === 404 ? 'It was deleted, or it belongs to another person.' : e.message),
      e.status !== 404 && el('button', { onclick: () => show() }, 'Try again'))));
  }
}

function account(e) {
  const theme = localStorage.getItem('theme') ?? 'auto';
  const set = v => { localStorage.setItem('theme', v); document.documentElement.dataset.theme = v; };
  menu(e.currentTarget, [
    el('div', { class: 'who-am-i' }, el('b', {}, person?.email ?? ''), person && el('span', {}, `The team used ${person.usedHours} of ${person.maxHours} hours this month`)), null,
    el('p', { class: 'menu-title' }, 'Appearance'), ['Same as my device', 'screen', () => set('auto'), '', theme === 'auto'], ['Light', 'sun', () => set('light'), '', theme === 'light'], ['Dark', 'moon', () => set('dark'), '', theme === 'dark'],
    ...(onPhone ? [] : [null, ['Get the desktop app', 'save', () => open(DOWNLOAD, '_blank', 'noopener')]]),
  ]);
}

onChange(id => {
  drawNow();
  if (id) { shown = null; if (meetings) load().catch(failed); }
  else load().catch(failed);
});
$('new').append(icon('plus', 18), 'New recording');
$('account').addEventListener('click', account);
$('search').addEventListener('input', search);
// On a phone, the list takes the place of the start page while somebody searches.
$('search').addEventListener('focus', () => document.body.classList.add('searching'));
$('search').addEventListener('blur', () => { if (!$('search').value) document.body.classList.remove('searching'); });
$('search').addEventListener('keydown', e => { if (e.key === 'Escape') { $('search').value = ''; search(); $('search').blur(); } if (e.key === 'Enter') searchNow().then(() => $('list').querySelector('a')?.click(), failed); });
addEventListener('keydown', e => {
  const field = document.activeElement?.matches('input:not([type=checkbox]), textarea, select');
  if (field || document.querySelector('dialog[open], .menu')) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { const undo = [...document.querySelectorAll('.toast:not(.leaving) [data-action]')].findLast(b => b.textContent === 'Undo'); if (undo) { e.preventDefault(); undo.click(); } }
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); $('search').focus(); }
});
$('skip').addEventListener('click', () => page.focus());
addEventListener('hashchange', () => show());
addEventListener('offline', () => toast('No connection. Your recordings are safe.', { kind: 'error' }));
let away = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { away = Date.now(); return; }
  if (Date.now() - away > 60_000 && !now) { speech = false; warm(); load().catch(() => {}); }
});

// On a phone, the list stands below the page.
const narrow = matchMedia('(max-width: 820px), (max-height: 500px) and (pointer: coarse)'), searchBox = $('search').closest('.search');
const place = () => (narrow.matches ? $('below') : $('side')).append(searchBox, $('list'));
narrow.addEventListener('change', place);
place();

show();
load().catch(() => {}); // the list tells it
const stopped = sessionStorage.getItem('stopped');
sessionStorage.removeItem('stopped');
if (stopped) toast('The recording stopped when the page closed. The sound is saved, and the notes come in some minutes.', { action: 'Open', run: () => { location.hash = `#/${stopped}`; }, ms: 15_000, of: `ready ${stopped}` });
signedIn.then(me => { person = me; $('account').textContent = me.email[0]; limit(); }, () => {});
warm();

/** Sound that an earlier page could not send, for example after a crash. */
let rescuing = null;
const rescue = () => {
  clearTimeout(rescuing);
  sendLeft().then(async ({ saved, lost, waits }) => {
    if (waits) rescuing = setTimeout(rescue, 15_000);
    if (lost) toast('Some sound of an earlier recording came too late. Its meeting is already finished.', { kind: 'error' });
    if (!saved) return;
    toast('The rest of an earlier recording is saved now. Its notes come soon.');
    await load();
    if (shown?.status !== 'transcribing' && meetings.some(m => m.id === shown?.id && m.status !== shown.status)) { shown = null; show(); }
  }).catch(() => {});
};
rescue();
addEventListener('online', rescue);
