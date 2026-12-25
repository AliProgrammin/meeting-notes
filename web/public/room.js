// The recording: start, the live room with the waves and the text, the small window, and the end.
import { $, action, api, clock, dirOf, el, failed, icon, inOrder, isArabic, me, onPhone, signedIn, toast } from './ui.js';
import { sendPads, typed } from './pads.js';
import { NoSound, openMeeting, openMic, Recording } from './capture.js';

export let now = null; // the recording that runs
let changed = () => {}; // tells the app that a recording started or ended
export const onChange = run => { changed = run; };

// ---------------------------------------------------------------- the waves

/** Two voices that move to the left: the others above the line, you below it. */
export class Wave {
  constructor(size = 3, single = false) { this.single = single; this.canvas = el('canvas', { class: 'wave', 'aria-hidden': 'true' }); this.size = size; this.bars = []; }
  push(others, you) {
    // A bar follows its neighbor a little, so that the wave looks like a voice and not like noise.
    const last = this.bars.at(-1) ?? [0, 0], soft = (x, y) => (x === null ? null : x * 0.65 + (y ?? 0) * 0.35);
    this.bars.push([soft(others, last[0]), soft(you, last[1])]); if (this.bars.length > 600) this.bars.shift();
  }
  draw() {
    const c = this.canvas, w = c.clientWidth, h = c.clientHeight, scale = Math.min(2, c.ownerDocument.defaultView?.devicePixelRatio ?? 1);
    if (!w) return;
    if (c.width !== Math.round(w * scale) || c.height !== Math.round(h * scale)) { c.width = Math.round(w * scale); c.height = Math.round(h * scale); }
    const g = c.getContext('2d'), style = getComputedStyle(c), step = this.size * 2, middle = h / 2;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, w, h);
    const colors = [this.single ? style.color : style.outlineColor, style.color];
    const n = Math.ceil(w / step);
    for (let i = 0; i < n; i++) {
      let bar = this.bars[this.bars.length - 1 - i] ?? [0, 0];
      if (this.single) bar = [bar[1], bar[1]]; // one voice stands around the line
      const x = w - (i + 1) * step + this.size / 2;
      g.globalAlpha = 0.16 + 0.84 * Math.min(1, (x / w) * 1.7);
      for (const side of [0, 1]) {
        const tall = bar[side] === null ? 0 : this.size / 2 + Math.sqrt(bar[side]) * (middle - 6);
        if (!tall) continue;
        g.fillStyle = colors[side];
        g.beginPath();
        g.roundRect(x, side ? middle + 1.5 : middle - 1.5 - tall, this.size, tall, this.size / 2);
        g.fill();
      }
    }
  }
}

// ---------------------------------------------------------------- start

const refused = 'Nothing was shared. Click again and pick the tab of your meeting. If you did pick it, allow screen recording for this browser in the settings of your computer.';

async function shareTab() {
  try { return await openMeeting(); } catch (e) {
    if (e instanceof NoSound) throw new Error('That share has no sound. Pick a browser tab and keep "Also share tab audio" on.');
    if (e.name === 'NotAllowedError') throw new Error(refused);
    throw e;
  }
}

export async function start({ kind, title, language }) {
  if (now || starting) return;
  starting = true;
  try { await begin({ kind, title, language }); } finally { starting = false; }
}
let starting = false;
async function begin({ kind, title, language }) {
  await Promise.race([signedIn, new Promise(done => setTimeout(done, 3000))]);
  if (!me.email) throw new Error('The website does not answer. Check your internet and try again.');
  let tab = null, mic = null;
  if (kind === 'online') tab = await shareTab();
  try { mic = await openMic(); } catch {
    if (!tab) throw new Error('The browser cannot use your microphone. Allow it for this website in the browser, then try again.');
  }
  let meeting;
  try { meeting = await api('POST', '/meetings', { title, kind, language }); } catch (e) {
    for (const s of [tab, mic]) s?.getTracks().forEach(t => t.stop());
    throw e;
  }
  const r = new Recording(meeting, { tab, mic });
  now = { r, meeting, kind, lines: [], draft: [], ready: false, pad: '', quiet: performance.now(), wave: new Wave(3, kind === 'room'), mini: null, ended: null, noMic: !mic };
  r.addEventListener('limit', () => { toast('Four hours is the longest recording. The notes are coming.'); finish().catch(failed); });
  r.addEventListener('meeting-ended', tabClosed);
  r.addEventListener('mic-gone', () => { now.looking = true; state(); });
  r.addEventListener('mic-back', () => { now.looking = false; state(); });
  r.addEventListener('mic-lost', () => {
    now.looking = false;
    now.noMic = true;
    if (r.silent) r.setPaused(true);
    else toast('Your microphone went away. Only the others are recorded now.', { kind: 'error' });
    state();
  });
  r.addEventListener('gone', async () => {
    const n = now;
    if (n?.r !== r) return;
    if (!r.stopped) await r.stop();
    close(n);
    toast('This recording was ended or deleted in another tab, so it stopped here too.', { kind: 'error', ms: 60_000 });
  });
  lock();
  now.clock = setInterval(beat, 60);
  now.reader = setTimeout(read, 1200);
  changed();
  location.hash = '#/live';
}

async function lock() { try { if (now) now.awake = await navigator.wakeLock?.request('screen'); } catch { /* not important */ } }
document.addEventListener('visibilitychange', () => { if (now && document.visibilityState === 'visible') lock(); });
addEventListener('beforeunload', e => { if (now) e.preventDefault(); });
// The tab really closes: the website then writes the notes by itself after some minutes.
addEventListener('pagehide', () => { if (now) { sessionStorage.setItem('stopped', now.meeting.id); fetch(`/api/meetings/${now.meeting.id}/left`, { method: 'POST', headers: { 'X-App': 'meeting-notes' }, keepalive: true }).catch(() => {}); } });

/** The meeting tab closed, or the person stopped to share it. Most times the meeting is over. */
function tabClosed() {
  const n = now;
  if (!n || n.r.stopped) return;
  clearInterval(n.countdown);
  n.ended = 15;
  if (location.hash !== '#/live') toast('The meeting tab closed. The notes start in some seconds.', { action: 'Look', run: () => { location.hash = '#/live'; }, ms: 14_000 });
  n.countdown = setInterval(() => {
    if (now !== n) return clearInterval(n.countdown);
    n.ended -= 1;
    state();
    if (n.ended <= 0) finish().catch(failed);
  }, 1000);
  state();
}
function goOn() { clearInterval(now.countdown); now.ended = null; now.quiet = performance.now(); now.r.setPaused(false); state(); }
async function useMic() {
  const n = now;
  if (n.opening) return;
  let mic;
  n.opening = true;
  try { mic = await openMic(); } catch { throw new Error('The browser cannot use a microphone. Connect one, or allow it for this website, then try again.'); } finally { n.opening = false; }
  if (now !== n || n.r.stopped || n.r.streams.mic) return mic.getTracks().forEach(t => t.stop());
  const was = n.r.silent;
  n.r.useMic(mic);
  n.noMic = false;
  if (was) n.r.setPaused(false);
  state();
}

export async function finish() {
  const n = now;
  if (!n || n.r.stopped) return;
  clearInterval(n.countdown);
  n.ended = null;
  n.saving = true;
  state();
  n.slow = setTimeout(() => { n.cannotEnd = true; hint(); }, 9000);
  const seconds = await n.r.stop();
  if (n.r.gone) return;
  clearTimeout(n.reader);
  sendPads();
  let error = null;
  for (;;) {
    // The typed notes go with it, so the summary has them for sure.
    try { await api('POST', `/meetings/${n.meeting.id}/finish`, { seconds, title: n.title, pad: n.pad || undefined, here: true }); break; } catch (e) {
      n.r.signedOut = e.status === 401;
      if (e.status && e.status !== 401 && e.status < 500) { error = e; break; }
      n.cannotEnd = true;
      await new Promise(done => setTimeout(done, 3000)); // no network or no sign-in: the recording is safe, try again
    }
  }
  close(n);
  if (error) throw error;
}
function close(n) {
  clearTimeout(n.slow);
  clearInterval(n.clock);
  clearInterval(n.countdown);
  clearTimeout(n.reader);
  n.awake?.release?.().catch(() => {});
  n.mini?.close();
  now = null;
  document.body.classList.remove('paused');
  changed(n.meeting.id);
  if (['#/live', '#/', ''].includes(location.hash)) location.hash = `#/${n.meeting.id}`;
}

// ---------------------------------------------------------------- each moment

const gently = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
let beats = 0;
function beat() {
  const n = now;
  if (!n) return;
  const others = n.r.level('tab'), you = n.r.level('mic');
  if (!n.r.paused && !n.saving) n.wave.push(others, you);
  if (others === null || others > 0.004 || n.r.paused) n.quiet = performance.now();
  if (n.wave.canvas.isConnected && !document.hidden) n.wave.draw();
  if (n.mini) { n.miniWave.bars = n.wave.bars; n.miniWave.draw(); }
  if (++beats % 4) return;
  const t = clock(n.r.seconds);
  for (const e of [$('clock'), $('now-clock'), n.miniClock]) if (e && e.textContent !== t) e.textContent = t;
  document.title = n.ended !== null ? `Notes in ${n.ended} s - Meeting Notes` : n.saving ? 'Saving - Meeting Notes' : `${n.r.paused ? 'Paused' : t} - Meeting Notes`;
  if (beats % 16 === 0) hint();
}

function hintText(n) {
  if (n.r.signedOut) return ['Your sign-in ended. Open this website in a new tab, sign in, and keep this tab open. Nothing is lost.', 'warn'];
  if (n.saving) return n.r.offline || n.cannotEnd ? ['No connection. The last sound waits on this device. Keep this tab open.', 'warn'] : ['Saving the last seconds', 'busy'];
  if (n.looking) return ['Your microphone went away. Looking for another one.', 'warn'];
  if (n.ended !== null || n.r.silent) return null;
  if (n.r.offline) return ['No connection. The recording goes on, and the text comes later. Keep this tab open.', 'warn'];
  if (n.r.paused) return ['Paused. Nothing is recorded.', ''];
  if (performance.now() - n.quiet > 25_000) return ['No sound from the meeting for some time. Is it the correct tab?', 'warn'];
  if (n.noMic) return ['Your microphone is off. Only the others are recorded.', 'warn'];
  if (n.kind === 'online' && !n.r.streams.tab) return ['Only your microphone is recorded now.', 'warn'];
  if (n.r.muted) return ['You are muted in the recording. Your voice is not written.', ''];
  return null;
}
/** The short state for the bar at the side, which is on each page. */
const sideText = n => (n.ended !== null ? `Notes start in ${n.ended} s` : n.saving ? 'Saving' : n.r.silent ? 'No microphone' : n.r.signedOut ? 'Sign in again' : n.r.offline ? 'No connection' : n.r.paused ? 'Paused' : n.meeting.named ? n.meeting.title : 'Recording');
let hinted = '';
function hint() {
  const h = $('hint');
  if (!now) return;
  const [text, kind] = hintText(now) ?? ['', ''];
  if (hinted !== text) { hinted = text; if (now.mini) showLines(now, now.lines.length); }
  const side = $('now-name'), short = sideText(now);
  if (side && side.textContent !== short) side.textContent = short;
  if (!h) return;
  if (h.textContent !== text) { h.textContent = text; h.className = `hint ${kind}`; h.hidden = !text; }
}

/** Get the new lines from the server. */
async function read() {
  const n = now;
  if (!n || n.saving) return;
  try {
    const got = await (await fetch(`/api/meetings/${n.meeting.id}/live?from=${n.lines.length}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })).json();
    if (Array.isArray(got.lines)) {
      const was = n.ready;
      n.ready = got.ready;
      n.lines.splice(got.from, Infinity, ...got.lines);
      const draft = JSON.stringify(got.draft) !== JSON.stringify(n.draft);
      n.draft = got.draft;
      if (got.lines.length || draft || was !== n.ready) showLines(n, got.from);
    }
  } catch { /* the next try gets it */ }
  if (now === n) n.reader = setTimeout(read, 1300);
}

export function line(s, names, before) {
  return el('p', { class: `line ${s.who === 'You' ? 'you' : 'others'}${before?.who === s.who ? ' same' : ''}`, dir: dirOf(s.text) }, el('span', { class: 'who' }, el('b', {}, names?.[s.who] ?? s.who), el('time', {}, clock(s.start))),
    el('span', { class: 'said', lang: isArabic(s.text) ? 'ar' : null }, inOrder(s.text)));
}

/** Final lines, then the words that the speech server still works on, in a soft color. */
function showLines(n, from) {
  const box = $('text');
  if (box) {
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (!n.lines.length && !n.draft.length) box.replaceChildren(waiting(n));
    else {
      box.querySelector('.waiting')?.remove();
      box.querySelectorAll('.draft, .more').forEach(e => e.remove());
      n.lines.slice(from).forEach((s, i) => {
        const old = box.children[from + i];
        if (!old) box.append(line(s, n.meeting.names));
        else if (old.querySelector('.said').textContent !== s.text) old.replaceWith(line(s, n.meeting.names));
      });
      const last = n.lines.at(-1);
      n.draft.forEach((s, i) => {
        // The same person goes on: the words come behind the line that is there.
        if (!i && last?.who === s.who && s.start - last.end < 1.6) box.children[n.lines.length - 1].querySelector('.said').append(el('span', { class: 'more', 'aria-hidden': 'true' }, ` ${s.text}`));
        else { const e = line(s, n.meeting.names); e.classList.add('draft'); e.setAttribute('aria-hidden', 'true'); box.append(e); }
      });
      if (atEnd) box.scrollTo({ top: box.scrollHeight, behavior: gently() });
      $('latest').hidden = atEnd;
    }
  }
  if (n.mini) {
    const last = n.draft.at(-1) ?? n.lines.at(-1), note = n.r.silent && n.ended === null && !n.saving ? ['Nothing is recorded. The microphone went away.', 'warn'] : n.ended !== null ? [`The meeting tab closed. The notes start in ${n.ended} s.`, 'warn'] : hintText(n);
    n.miniText.replaceChildren(note ? el('p', { class: `hint ${note[1]}` }, note[0]) : last ? line({ ...last, text: last.text.length > 110 ? `...${last.text.slice(-110)}` : last.text }, n.meeting.names) : el('span', { class: 'quiet' }, n.ready ? 'Listening' : 'The live text starts in some seconds'));
  }
}
const waiting = n => el('div', { class: 'waiting' }, el('div', { class: 'dots', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
  el('p', {}, n.ready ? 'Listening. The text comes some seconds after the words.' : 'The live text starts in about half a minute. Everything is recorded from the first second.'));

// ---------------------------------------------------------------- the room

function controls(n, small) {
  const b = (name, i, text, run, kind = '', { short, ...extra } = {}) => el('button', { class: `control ${kind}`, title: text, 'aria-label': text, 'data-control': name, onclick: run, ...extra }, icon(i), small ? short && el('span', {}, short) : el('span', {}, text));
  return [
    !(n.r.silent && n.noMic) && b('pause', n.r.paused ? 'play' : 'pause', n.r.paused ? 'Resume' : 'Pause', () => { n.r.setPaused(!n.r.paused); state(); }),
    n.noMic && b('mute', 'mic', 'Use my microphone', action(useMic)),
    !n.noMic && n.kind === 'online' && b('mute', n.r.muted ? 'off' : 'mic', n.r.muted ? 'Unmute me' : 'Mute me', () => { n.r.setMuted(!n.r.muted); state(); }, n.r.muted ? 'on' : ''),
    !small && !onPhone && 'documentPictureInPicture' in window && b('mini', 'window', 'Small window', action(openMini)),
    b('end', 'stop', 'End and write notes', action(() => finish()), 'end', { short: 'End' }),
  ];
}

/** Draw the parts of the room that change with the state. The text and the typed notes stay. */
function state() {
  const n = now;
  if (!n) return;
  const silent = n.r.silent && !n.looking && !n.saving && n.ended === null;
  let refocus = $('over')?.contains(document.activeElement) && 'pause';
  for (const box of document.querySelectorAll('[data-controls]')) {
    const had = box.contains(document.activeElement) ? document.activeElement.dataset.control : null;
    refocus ||= had;
    box.replaceChildren(...(n.ended === null && !silent ? controls(n) : []).filter(Boolean));
    for (const b of box.children) b.disabled = !!n.saving;
  }
  const look = [n.ended === null, n.r.paused, n.r.muted, n.noMic, n.saving, silent].join();
  if (n.mini && n.miniLook !== look) {
    n.miniLook = look;
    const had = n.mini.document.activeElement?.dataset.control;
    n.miniControls.replaceChildren(...(n.ended === null ? controls(n, true) : [!n.noMic && el('button', { onclick: goOn }, 'Go on'), el('button', { class: 'primary', onclick: action(() => finish()) }, 'Write the notes now')]).filter(Boolean));
    if (had) (n.miniControls.querySelector(`[data-control=${had}]`) ?? n.miniControls.lastChild).focus();
  }
  if (n.mini) showLines(n, n.lines.length);
  const over = $('over');
  if (over) {
    over.hidden = n.ended === null && !silent;
    const kind = silent ? 'silent' : `ended ${n.noMic}`;
    if (over.dataset.kind !== kind) { over.dataset.kind = kind; over.replaceChildren(); }
    if (silent && !over.firstChild) {
      over.append(el('div', {}, el('strong', {}, 'Nothing is recorded now'), el('p', {}, 'The microphone went away. Everything until then is saved.')),
        el('div', { class: 'row' }, el('button', { onclick: action(() => finish()) }, 'Write the notes now'), el('button', { class: 'primary', onclick: action(useMic) }, 'Use the microphone again')));
    }
    if (n.ended !== null) {
      if (!over.firstChild) {
        over.append(el('div', {}, el('strong', {}, 'The meeting tab closed'), el('span', { class: 'hidden' }, 'The notes start in 15 seconds.'), el('p', { id: 'over-text', 'aria-hidden': 'true' })),
          el('div', { class: 'row' },
            !n.noMic && el('button', { onclick: goOn }, 'Go on with my microphone'),
            el('button', { onclick: action(async () => { clearInterval(n.countdown); try { n.r.useTab(await shareTab()); goOn(); } catch (e) { tabClosed(); throw e; } }) }, 'Share again'),
            el('button', { class: 'primary', onclick: action(() => finish()) }, 'Write the notes now')));
      }
      $('over-text').textContent = `The notes start in ${n.ended} ${n.ended === 1 ? 'second' : 'seconds'}.`;
    } else if (!silent) over.replaceChildren();
  }
  // The pressed button was drawn again, or gave its place to other buttons.
  if (refocus && !document.activeElement?.closest('.room')) (document.querySelector(`[data-controls] [data-control=${refocus}]`) ?? over?.querySelector('.primary'))?.focus();
  document.body.classList.toggle('paused', n.r.paused);
  hint();
}

/** The page of the running recording. */
export function room() {
  const n = now;
  const text = el('div', { id: 'text', class: 'lines', role: 'log', 'aria-label': 'Live text', tabindex: '0', onscroll: () => { $('latest').hidden = text.scrollHeight - text.scrollTop - text.clientHeight < 80 || !n.lines.length; } });
  const title = el('input', { class: 'title', value: n.title ?? (n.meeting.named ? n.meeting.title : ''), placeholder: 'Title (optional)', maxLength: 120, dir: 'auto', 'aria-label': 'Title',
    onkeydown: e => e.key === 'Enter' && title.blur(),
    oninput: () => { n.title = title.value; },
    // When this fails, the title goes with the end of the recording.
    onchange: async () => { if (title.value.trim()) try { n.meeting = await api('PATCH', `/meetings/${n.meeting.id}`, { title: title.value }); changed(); } catch { /* later */ } } });
  const pad = el('textarea', { value: n.pad, placeholder: 'Type what matters to you. The notes will cover it.', dir: 'auto', maxLength: 50_000, 'aria-label': 'My notes',
    oninput: () => { n.pad = pad.value; typed(n.meeting.id, n.pad); } });
  queueMicrotask(() => { state(); showLines(n, 0); text.scrollTop = text.scrollHeight; });
  return el('div', { class: 'room' }, el('h1', { class: 'hidden' }, 'Recording'),
    el('a', { class: 'back', href: '#/' }, icon('back', 18), 'Meetings'),
    el('section', { class: 'stage live', 'aria-label': 'Recording' },
      el('div', { class: 'stage-top' }, el('span', { class: 'rec' }, el('i', { class: 'dot' }), el('span', { id: 'clock', role: 'timer' }, clock(n.r.seconds))), title),
      n.wave.canvas,
      el('div', { class: 'legend' }, el('div', { class: 'voices' }, n.kind === 'online' && el('span', { class: 'others' }, 'Others'), el('span', { class: 'you' }, n.kind === 'online' ? 'You' : 'Room')), el('span', { id: 'hint', class: 'hint', role: 'status', hidden: true })),
      el('div', { class: 'controls', 'data-controls': '' }),
      el('div', { id: 'over', role: 'alert', hidden: true })),
    el('div', { class: 'split' },
      el('section', { class: 'pane' }, el('h2', {}, 'Live text'), text, el('button', { id: 'latest', class: 'latest', hidden: true, onclick: () => text.scrollTo({ top: text.scrollHeight, behavior: gently() }) }, icon('down', 16), 'Latest')),
      el('section', { class: 'pane' }, el('h2', {}, 'My notes'), pad)));
}

/** A small window that stays above the meeting. */
async function openMini() {
  const n = now;
  if (n.mini) return n.mini.focus();
  const w = await documentPictureInPicture.requestWindow({ width: 380, height: 230 });
  w.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
  w.document.head.append(el('title', {}, 'Meeting Notes'), el('link', { rel: 'stylesheet', href: new URL('/style.css', location).href }));
  w.document.documentElement.lang = 'en';
  n.miniLook = null;
  n.miniWave = new Wave(2, n.wave.single);
  w.document.body.className = 'mini';
  w.document.body.append(
    el('div', { class: 'mini-top' }, el('span', { class: 'rec' }, el('i', { class: 'dot' }), n.miniClock = el('span', {}, clock(n.r.seconds))), n.miniWave.canvas),
    n.miniText = el('div', { class: 'mini-text' }), n.miniControls = el('div', { class: 'controls' }));
  n.mini = w;
  w.addEventListener('pagehide', () => { n.mini = null; n.miniClock = null; });
  state();
  showLines(n, n.lines.length);
}
