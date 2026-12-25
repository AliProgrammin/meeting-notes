import { canRecord, canRecordMeeting, NoSound, openMeeting, openMic, Recording } from './capture.js';

const $ = id => document.getElementById(id);
const page = $('page');
const DOWNLOAD = 'https://github.com/AliProgrammin/meeting-notes#install';
let recording = null;
let refresh = null;

/** Make an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return e;
}

async function api(method, path, body) {
  let r;
  for (let tries = 0; ; tries++) {
    try {
      r = await fetch(`/api${path}`, { method, headers: { 'X-App': 'meeting-notes', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), redirect: 'manual' });
    } catch { throw new Error('No connection. Check your internet and try again.'); }
    // The host can stop the website after some time with no visit. The first request starts it and gets a 503.
    if (r.status !== 503 || tries === 30) break;
    if (!tries) message('The website is starting. One moment...', 'info');
    await new Promise(done => setTimeout(done, 3000));
  }
  document.querySelector('.message.info')?.remove();
  if (r.type === 'opaqueredirect' || r.status === 401) throw new Error('Your sign-in ended. Open this page again in a new tab and sign in.');
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? 'Something went wrong. Try again.');
  return data;
}

const time = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
const day = t => new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const STATUS = { recording: 'Not finished', transcribing: 'Writing the notes', ready: 'Ready', failed: 'Failed' };

function message(text, kind = 'error') {
  document.querySelector('.message')?.remove();
  if (text) page.prepend(el('p', { className: `message ${kind}`, role: 'alert' }, text));
}
/** Run the action of a button once at a time and show its error. */
const action = run => async e => {
  const b = e.currentTarget;
  b.disabled = true;
  message('');
  try { await run(e); } catch (x) { message(x.message); } finally { b.disabled = false; }
};

// ---------------------------------------------------------------- record

async function start(kind) {
  if (recording) throw new Error('A recording is running already.');
  let meeting = null, mic = null;
  if (kind === 'meeting') {
    try { meeting = await openMeeting(); } catch (e) {
      if (e instanceof NoSound) throw new Error('You shared no sound. Click Record a meeting again, pick the meeting tab and leave "Also share tab audio" on.');
      if (e.name === 'NotAllowedError') throw new Error('Nothing was shared. Click Record a meeting again and pick the tab of the meeting. If you did pick it, allow screen recording for the browser in the settings of your computer.');
      throw e;
    }
  }
  try { mic = await openMic(); } catch {
    if (!meeting) throw new Error('The browser cannot use the microphone. Allow it with the icon beside the address, then try again.');
  }
  let m;
  try { m = await api('POST', '/meetings', { title: $('title')?.value }); } catch (e) {
    for (const s of [meeting, mic]) s?.getTracks().forEach(t => t.stop());
    throw e;
  }
  recording = new Recording(m.id, { meeting, mic });
  const r = recording;
  r.addEventListener('meeting-ended', stop);
  r.addEventListener('limit', stop);
  r.addEventListener('offline', () => { r.hint = 'No connection. The recording goes on and is sent later. Keep this tab open.'; });
  r.addEventListener('online', () => { r.hint = ''; });
  r.addEventListener('mic-lost', () => { r.micLost = true; });
  navigator.wakeLock?.request('screen').catch(() => {});
  let quiet = 0;
  $('bar').hidden = false;
  $('stop').disabled = false;
  document.title = 'Recording - Meeting Notes';
  r.timer = setInterval(() => {
    $('clock').textContent = time(r.seconds);
    for (const t of ['tab', 'mic']) {
      const level = r.level(t);
      $(`meter-${t}`).hidden = level === null;
      $(`meter-${t}`).querySelector('b').style.width = `${Math.round((level ?? 0) * 100)}%`;
      if (t === 'tab') quiet = level === null || level > 0.005 ? 0 : quiet + 0.2;
    }
    $('hint').textContent = r.hint || (r.micLost || !r.mic ? 'Your microphone is off. Only the others are recorded.' : '')
      || (quiet > 30 ? 'No sound from the meeting for a while. Is it the correct tab?' : '');
  }, 200);
  location.hash = '#/';
  await home();
}

async function stop() {
  const r = recording;
  if (!r || r.stopped) return;
  $('stop').disabled = true;
  $('hint').textContent = 'Saving the last seconds...';
  clearInterval(r.timer);
  const seconds = await r.stop();
  try { await api('POST', `/meetings/${r.id}/finish`, { seconds }); } catch (e) { $('hint').textContent = ''; setTimeout(() => message(e.message)); }
  recording = null;
  $('bar').hidden = true;
  document.title = 'Meeting Notes';
  if (location.hash === `#/${r.id}`) await route(); else location.hash = `#/${r.id}`;
}
$('stop').addEventListener('click', stop);
window.addEventListener('beforeunload', e => { if (recording) e.preventDefault(); });

// ---------------------------------------------------------------- pages

function recordCard() {
  if (recording) {
    return el('section', { className: 'card' }, el('h1', {}, 'Recording'),
      el('p', {}, 'Go back to your meeting. Keep this tab open. When the meeting ends, come back and click "Stop and write notes".'));
  }
  if (!canRecord()) return el('section', { className: 'card' }, el('h1', {}, 'This browser cannot record'), el('p', {}, 'Open this page in Chrome or Edge on a computer.'));
  const meeting = canRecordMeeting();
  return el('section', { className: 'card' },
    el('h1', {}, 'Record a meeting'),
    el('ol', {},
      el('li', {}, 'Open Google Meet or Teams in another tab of this browser and join.'),
      el('li', {}, 'Click ', el('strong', {}, 'Record a meeting'), ', pick that tab and leave ', el('strong', {}, 'Also share tab audio'), ' on.'),
      el('li', {}, 'Tell the others that you record, and get their consent.')),
    el('label', { htmlFor: 'title' }, 'Title (optional)'),
    el('input', { id: 'title', maxLength: 120, placeholder: 'The notes get a title if you leave this empty', autocomplete: 'off' }),
    el('div', { className: 'row' },
      meeting && el('button', { className: 'primary', onclick: action(() => start('meeting')) }, 'Record a meeting'),
      el('button', { onclick: action(() => start('room')) }, 'Record people in this room')),
    !meeting && el('p', { className: 'note' }, 'This browser cannot record an online meeting. Use Chrome or Edge on a computer.'),
    el('details', {}, el('summary', {}, 'You use the Teams app, not the browser?'),
      el('p', {}, 'Open the meeting link in Chrome or Edge and choose "Continue on this browser". It is the simplest way.'),
      el('p', {}, 'On Windows you can also pick ', el('strong', {}, 'Entire screen'), ' and turn on ', el('strong', {}, 'Also share system audio'), '. This records each sound of the computer.'),
      el('p', {}, 'The ', el('a', { href: DOWNLOAD, target: '_blank', rel: 'noopener' }, 'desktop app'), ' records any program and keeps the sound on your computer.')));
}

async function home() {
  const { meetings } = await api('GET', '/meetings');
  const rows = meetings.filter(m => m.id !== recording?.id).map(m => el('a', { className: 'meeting', href: `#/${m.id}` },
    el('span', { className: 'name', dir: 'auto' }, m.title),
    el('span', { className: 'when' }, `${day(m.createdAt)}${m.duration ? `, ${Math.max(1, Math.round(m.duration / 60))} min` : ''}`),
    el('span', { className: `status ${m.status}` }, STATUS[m.status])));
  const title = $('title')?.value;
  page.replaceChildren(recordCard(), el('h2', {}, 'Your meetings'),
    rows.length ? el('div', { className: 'list' }, ...rows) : el('p', { className: 'note' }, 'No meetings yet. Only you can see your meetings.'));
  if (title && $('title')) $('title').value = title;
  if (meetings.some(m => m.status === 'transcribing')) again(10_000);
}

const bullets = items => el('ul', {}, ...items.map(t => el('li', { dir: 'auto' }, t)));
function asText(m) {
  const n = m.notes;
  return [m.title, day(m.createdAt), '', 'Summary', ...n.summary.map(s => `- ${s}`),
    ...(n.decisions.length ? ['', 'Decisions', ...n.decisions.map(s => `- ${s}`)] : []),
    ...(n.tasks.length ? ['', 'Tasks', ...n.tasks.map(t => `- ${t.task}${t.owner ? ` (${t.owner})` : ''}${t.due ? `, ${t.due}` : ''}`)] : []),
    ...(n.questions.length ? ['', 'Open questions', ...n.questions.map(s => `- ${s}`)] : [])].join('\n');
}

function notesView(m) {
  const n = m.notes;
  if (n?.empty) return el('section', { className: 'card' }, el('p', {}, 'Nobody spoke in this recording, or the meeting had no sound.'));
  if (!n) {
    return el('section', { className: 'card' }, el('p', {}, 'The summary could not be written. The transcript is below.'),
      el('button', { className: 'primary', onclick: action(async () => { await api('POST', `/meetings/${m.id}/notes`); await route(); }) }, 'Write the summary again'));
  }
  return el('section', { className: 'card notes' },
    el('h2', {}, 'Summary'), bullets(n.summary),
    n.decisions.length > 0 && el('div', {}, el('h2', {}, 'Decisions'), bullets(n.decisions)),
    n.tasks.length > 0 && el('div', {}, el('h2', {}, 'Tasks'), el('div', { className: 'scroll' }, el('table', {},
      el('tr', {}, ...['Task', 'Who', 'When'].map(t => el('th', {}, t))),
      ...n.tasks.map(t => el('tr', {}, ...[t.task, t.owner, t.due].map(v => el('td', { dir: 'auto' }, v || '-'))))))),
    n.questions.length > 0 && el('div', {}, el('h2', {}, 'Open questions'), bullets(n.questions)),
    el('p', { className: 'note' }, 'A computer wrote these notes. Check names, numbers and dates before you send them.'),
    el('div', { className: 'row' }, el('button', { onclick: action(async e => {
      await navigator.clipboard.writeText(asText(m));
      const b = e.target; b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy the notes'; }, 1500);
    }) }, 'Copy the notes')));
}

async function one(id) {
  const m = await api('GET', `/meetings/${id}`);
  const title = el('input', { className: 'title', value: m.title, maxLength: 120, dir: 'auto', 'aria-label': 'Title of the meeting',
    onchange: async () => { try { await api('PATCH', `/meetings/${id}`, { title: title.value }); } catch (e) { message(e.message); } } });
  const parts = [el('a', { className: 'back', href: '#/' }, 'All meetings'), title,
    el('p', { className: 'when' }, `${day(m.createdAt)}${m.duration ? `, ${time(m.duration)}` : ''}`)];
  if (m.status === 'recording') {
    parts.push(el('section', { className: 'card' }, el('p', {}, 'This recording was not finished, for example because the tab was closed. The sound until then is saved.'),
      el('button', { className: 'primary', onclick: action(async () => { await api('POST', `/meetings/${id}/finish`, {}); await route(); }) }, 'Write notes from the saved part')));
  }
  if (m.status === 'transcribing') {
    parts.push(el('section', { className: 'card' }, el('h2', {}, 'Writing the notes'),
      el('p', {}, 'This takes some minutes, longer for a long meeting. You can close this page and come back later.'), el('progress', {})));
    again(8000);
  }
  if (m.status === 'failed') parts.push(el('section', { className: 'card' }, el('p', {}, m.error)));
  if (m.status === 'ready') parts.push(notesView(m));
  if (m.transcript?.length) {
    parts.push(el('details', { className: 'card transcript', open: !m.notes?.summary }, el('summary', {}, 'Transcript'),
      ...m.transcript.map(s => el('p', {}, el('span', { className: `who ${s.who}` }, `${s.who} ${time(s.start)}`), el('span', { dir: 'auto' }, s.text)))));
  }
  parts.push(el('button', { className: 'quiet', onclick: action(async () => {
    if (!confirm('Delete this meeting, with its notes and transcript? You cannot undo this.')) return;
    await api('DELETE', `/meetings/${id}`);
    location.hash = '#/';
  }) }, 'Delete this meeting'));
  page.replaceChildren(...parts);
}

/** Load the page again later, but not while the person types. */
function again(ms) { refresh = setTimeout(() => (document.activeElement?.tagName === 'INPUT' ? again(ms) : route()), ms); }
async function route() {
  clearTimeout(refresh);
  const id = location.hash.slice(2);
  try { await (id && id !== recording?.id ? one(id) : home()); } catch (e) {
    if (!page.children.length) page.replaceChildren(el('a', { href: '#/', className: 'back' }, 'All meetings'));
    message(e.message);
  }
}
window.addEventListener('hashchange', route);
api('GET', '/me').then(me => { $('person').textContent = me.email; }, () => {});
route();
