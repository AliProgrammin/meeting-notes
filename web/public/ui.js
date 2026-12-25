// Small parts that each page uses: elements, icons, calls to the server, menus, dialogs and messages.
export const $ = id => document.getElementById(id);

/** Make an element. Text always goes in as text, never as HTML. */
export function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k in e && !k.includes('-') && k !== 'list') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...children.flat(9).filter(c => c !== null && c !== undefined && c !== false));
  return e;
}

const PATHS = {
  plus: 'M12 5v14M5 12h14', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-4-4', back: 'M15 5l-7 7 7 7',
  check: 'M5 12.5l4.5 4.5L19 7.5', close: 'M6 6l12 12M18 6L6 18', more: 'M5 12h.01M12 12h.01M19 12h.01', down: 'M12 5v14M6 13l6 6 6-6',
  copy: 'M9 9h10v11H9zM5 15V4h10', save: 'M12 4v11M7 11l5 5 5-5M5 20h14', mail: 'M4 6h16v12H4zM4 7l8 6 8-6', print: 'M7 9V4h10v5M7 17H4V9h16v8h-3M7 14h10v6H7z',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13', again: 'M19 12a7 7 0 1 1-2-5M19 4v4h-4', send: 'M12 19V6M6 11l6-6 6 6', edit: 'M4 20l1-4L16 5l3 3L8 19z',
  mic: 'M12 4a3 3 0 0 0-3 3v4a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3ZM6 11a6 6 0 0 0 12 0M12 17v3', off: 'M9 9v2a3 3 0 0 0 4.5 2.6M15 11V7a3 3 0 0 0-5.7-1.3M6 11a6 6 0 0 0 9 5.2M18 11a6 6 0 0 1-.4 2.2M12 17v3M4 4l16 16',
  pause: 'M9 6v12M15 6v12', play: 'M8 5.5v13l11-6.5z', window: 'M4 6h16v12H4zM12 12h6v4h-6z', tab: 'M3 5h18v14H3zM3 9.5h18M10 5v4.5', room: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM16.5 11a2.5 2.5 0 1 0 0-5M3 19c0-3 2-5 5-5s5 2 5 5M15.5 14c3 0 5 2 5 5',
  screen: 'M4 5h16v11H4zM9 20h6M12 16v4', sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M18.4 5.6l-1.1 1.1M6.7 17.3l-1.1 1.1', moon: 'M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z', warn: 'M12 4l9 16H3zM12 10v4M12 17h.01', stop: 'M7 7h10v10H7z',
};
export function icon(name, size = 20) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', class: 'icon' })) s.setAttribute(k, v);
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', PATHS[name]);
  s.append(p);
  return s;
}

// ---------------------------------------------------------------- the server

export class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }
const SIGNED_OUT = 'Your sign-in ended. Reload this page and sign in again.';

/** The person of this page. Each call names them, because somebody else can sign in on the same browser. */
export const me = { email: '' };
export const headersFor = email => ({ 'X-App': 'meeting-notes', ...(email && { 'X-For': encodeURIComponent(email) }) });

async function request(method, path, body, { owner = me.email, signal, ms = 25_000, ...options } = {}) {
  let r;
  for (let tries = 0; ; tries++) {
    const slow = new AbortController(), timer = setTimeout(() => slow.abort(), ms); // until the answer begins
    try {
      r = await fetch(`/api${path}`, { method, headers: { ...headersFor(owner), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), redirect: 'manual', ...options, signal: AbortSignal.any([slow.signal, ...(signal ? [signal] : [])]) });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ApiError(slow.signal.aborted ? 'The website does not answer. Try again in a minute.' : 'No connection. Check your internet and try again.', 0);
    } finally { clearTimeout(timer); }
    // The host can stop the website after some time with no visit. The first request starts it and gets a 503.
    if (r.status !== 503 || tries === 40 || options.keepalive) break;
    if (!tries) $('waking').hidden = false;
    await new Promise(done => setTimeout(done, 2000));
  }
  $('waking').hidden = true;
  if (r.type === 'opaqueredirect' || r.status === 401) throw new ApiError(SIGNED_OUT, 401);
  if (!r.ok) throw new ApiError((await r.json().catch(() => ({}))).error ?? 'Something went wrong. Try again.', r.status);
  return r;
}
export const api = async (method, path, body, options) => {
  const r = await request(method, path, body, options);
  try { return await r.json(); } catch { throw new ApiError('The website gave a wrong answer. Try again.', 502); }
};
export const signedIn = (async () => {
  for (;;) {
    try { return Object.assign(me, await api('GET', '/me')); } catch (e) { if (e.status === 401) throw e; }
    await new Promise(done => setTimeout(done, 3000));
  }
})();
signedIn.catch(() => {});
/** Call `onText` with the whole answer each time that more of it is there. */
export async function stream(path, body, onText, signal) {
  const reader = (await request('POST', path, body, { signal, ms: 90_000 })).body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  for (;;) {
    let part;
    try { part = await reader.read(); } catch (e) { if (e.name === 'AbortError') throw e; throw new ApiError('The answer stopped. Try again.', 0); }
    if (part.done) return text;
    onText(text += part.value);
  }
}

// ---------------------------------------------------------------- messages

/** A short message at the bottom. With `action`, it has one button. Returns a function that closes it. */
export function toast(text, { action, run, done, kind = '', ms = 4500, here = false, of = '' } = {}) {
  let left = kind === 'error' ? Math.max(ms, 9000) : ms, over = false;
  const close = used => {
    if (over) return;
    over = true;
    clearInterval(timer);
    if (used !== true) done?.();
    t.classList.add('leaving');
    setTimeout(() => t.remove(), 220);
  };
  const t = el('div', { class: `toast ${kind}` }, kind === 'error' && icon('warn', 18), el('span', {}, text),
    action && el('button', { 'data-action': '', onclick: () => { close(true); run(); } }, action),
    kind === 'error' && el('button', { class: 'round', 'aria-label': 'Close', onclick: () => close() }, icon('close', 16)));
  t.close = close;
  if (here) addEventListener('hashchange', () => close(), { once: true });
  // One message says a thing one time, and good news removes an old error.
  const old = [...$('toasts').children].filter(o => !o.classList.contains('leaving'));
  for (const o of old) if (o.dataset.text === text || (kind !== 'error' && o.classList.contains('error'))) o.close();
  if (old.length > 2) old[0].close();
  t.dataset.text = text;
  t.dataset.of = of;
  $('toasts').append(t);
  const timer = setInterval(() => { if (!t.matches(':hover') && !t.querySelector(':focus-visible') && (left -= 250) <= 0) close(); }, 250);
  return close;
}
export const closeToasts = of => { for (const t of $('toasts').children) if (t.dataset.of === of) t.close(); };
/** Tell something to a screen reader only. */
export const announce = text => { $('said').textContent = ''; setTimeout(() => { $('said').textContent = text; }, 50); };
export const failed = e => { if (e?.name !== 'AbortError') toast(e?.message ?? 'Something went wrong. Try again.', { kind: 'error' }); };

/** Run the action of a button one time at once, and show its error. */
export const action = run => async e => {
  const b = e?.currentTarget;
  if (b?.getAttribute('aria-busy') === 'true') return;
  b?.setAttribute('aria-busy', 'true');
  try { await run(e); } catch (x) { failed(x); } finally { b?.removeAttribute('aria-busy'); }
};

// ---------------------------------------------------------------- menus and dialogs

/** A menu below a button. items: [text, icon, run, kind], or null for a line. */
export function menu(button, items) {
  const open = document.querySelector('.menu');
  if (open) { open.close(); if (open.owner === button) return; }
  const box = el('div', { class: 'menu', role: 'menu' }, items.filter(i => i !== false).map(i => (i === null ? el('hr') : i instanceof Node ? i
    : el('button', { role: i[4] === undefined ? 'menuitem' : 'menuitemradio', 'aria-checked': i[4] === undefined ? null : String(i[4]), class: i[3] ?? '', onclick: () => { box.close(); button.focus({ preventScroll: true }); i[2](); } }, icon(i[1], 18), el('span', {}, i[0]), i[4] && icon('check', 16)))));
  box.owner = button;
  const buttons = () => [...box.querySelectorAll('button')];
  const outside = e => { if (!box.contains(e.target) && !button.contains(e.target)) box.close(); };
  const keys = e => {
    const all = buttons(), at = all.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); all.at(to % all.length).focus(); }
    if (e.key === 'Escape' || e.key === 'Tab') { e.stopPropagation(); box.close(); button.focus(); }
  };
  box.close = () => {
    box.remove(); button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true); window.removeEventListener('resize', box.close); window.removeEventListener('hashchange', box.close);
  };
  box.addEventListener('keydown', keys);
  document.body.append(box);
  button.setAttribute('aria-expanded', 'true');
  const b = button.getBoundingClientRect(), m = { width: box.offsetWidth, height: box.offsetHeight };
  box.style.left = `${Math.max(12, Math.min(b.right - m.width, innerWidth - m.width - 12))}px`;
  box.style.top = `${b.bottom + 6 + m.height > innerHeight - 12 ? Math.max(12, b.top - m.height - 6) : b.bottom + 6}px`;
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('resize', box.close);
  window.addEventListener('hashchange', box.close);
  buttons()[0]?.focus({ preventScroll: true });
}

/** Ask for one short text. Gives the text, or null when the person closes it. */
export function askText({ title, text, value = '', label, button }) {
  return new Promise(done => {
    const input = el('input', { value, maxLength: 40, 'aria-label': label, placeholder: label, dir: 'auto', autocomplete: 'off' });
    const d = el('dialog', { 'aria-labelledby': 'dialog-title', onclose: () => { d.remove(); done(d.returnValue === 'ok' ? input.value.trim() : null); }, onclick: e => { if (e.target === d) d.close(); } },
      el('form', { method: 'dialog' }, el('h2', { id: 'dialog-title' }, title), el('p', {}, text), input,
        el('div', { class: 'row end' }, el('button', { type: 'button', onclick: () => d.close() }, 'Cancel'), el('button', { class: 'primary', value: 'ok' }, button))));
    document.body.append(d);
    d.showModal();
    input.select();
  });
}

// ---------------------------------------------------------------- words

export const clock = s => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
export const length = s => { const m = Math.round(s / 60); return s < 59.5 ? `${Math.max(1, Math.round(s))} sec` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
export const hour = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** The time of the last days, and the date of older meetings. */
export const when = t => ((midnight(Date.now()) - midnight(t)) / 86_400_000 < 6.5 ? hour(t) : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }));
export const isArabic = text => (text.match(/[\u0600-\u06ff]/g)?.length ?? 0) > (text.match(/[a-z]/gi)?.length ?? 0);
/** Many Arabic sentences begin with an English name, so the first letter does not tell the direction. */
export const dirOf = text => (isArabic(text) ? 'rtl' : 'ltr');
/** The text with each phone number in its own order, for Arabic lines. */
export const inOrder = text => text.split(/(\+?\d[\d ]{6,}\d)/).map((t, i) => (i % 2 ? el('bdi', { dir: 'ltr' }, t) : t));
export const onPhone = navigator.userAgentData?.mobile ?? /iPhone|iPad|Android/.test(navigator.userAgent);
const midnight = t => new Date(t).setHours(0, 0, 0, 0);
export function dayName(t, long) {
  const days = Math.round((midnight(Date.now()) - midnight(t)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const year = new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  if (long) return new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year });
  if (days > 1 && days < 7) return new Date(t).toLocaleDateString([], { weekday: 'long' });
  return new Date(t).toLocaleDateString([], { month: 'long', year });
}
