// The Meeting Notes website: serves the page, keeps the recordings in a bucket and writes the notes.
// The person comes from the X-Gate-User header, so the app must stay behind a sign-in proxy that sets it.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createStore } from './store.mjs';
import { answer, isLanguage, writeNotes } from './notes.mjs';
import { plain } from './public/words.js';

const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
};
const MAX_PIECE = 4 * 1024 * 1024;
const MAX_SECONDS = 4 * 3600;
const MAX_PAD = 50_000;
const WARM_EVERY = 45_000;
const STALLED = 120_000; // the speech server gives a silent recording back after 150 seconds
const LEFT = 3 * 60_000; // the tab of the recording was closed
const ABANDONED = 5 * 3600_000; // no sign of the tab: it can still come back with sound, for example after a long loss of the network
const LIVE = 15_000;
const KEEP_SOUND = 7 * 86_400_000; // of a recording that was cut off: the rest can still come from the computer of the person
const MAX_AT_ONCE = 3; // recordings of one person
const MAX_PIECES = 7000; // of one part: more than 4 hours
const MAX_QUESTIONS = 300; // calls of the model for one person on one day
const PART = /^(mic|tab)-\d{1,9}$/;
const ID = /^[0-9a-f-]{36}$/;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

async function body(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Too large.');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function json(req, limit = 20_000) {
  let o;
  try { o = JSON.parse((await body(req, limit)).toString() || '{}'); } catch (e) { throw e.status ? e : new HttpError(400, 'Not valid JSON.'); }
  if (!o || typeof o !== 'object') throw new HttpError(400, 'Not valid JSON.');
  return o;
}
const month = () => new Date().toISOString().slice(0, 7);
const cleanTitle = v => { const t = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 120); return /[^\p{C}\p{Z}]/u.test(t) ? t : ''; };

export function createApp({ store, notes = writeNotes, ask = answer, maxHours = Number(process.env.MAX_HOURS_PER_MONTH ?? 240), devUser = process.env.DEV_USER, log = console }) {
  const base = (user, id) => `meetings/${user}/${id}`;
  // Its own folder, so that a rule of the bucket can delete old sound.
  const sound = (user, id) => `audio/${user}/${id}`;
  const heard = new Map(); // meeting id -> the last time that its page called
  const sounded = new Map(); // meeting id -> the last piece of sound
  const born = Date.now();
  const isLive = m => m.status === 'recording' && Date.now() - (heard.get(m.id) ?? 0) < LIVE;
  const withLive = m => (isLive(m) ? { ...m, live: true } : m);
  const notLive = m => { if (isLive(m)) throw new HttpError(409, 'This meeting is being recorded in another tab. End it there.'); };
  let warmed = 0;
  let today = { day: '', calls: new Map() };
  /** Each call of the model costs money. */
  function count(user) {
    const day = new Date().toISOString().slice(0, 10);
    if (today.day !== day) today = { day, calls: new Map() };
    const n = (today.calls.get(user) ?? 0) + 1;
    if (n > MAX_QUESTIONS) throw new HttpError(429, 'You used all questions and new notes for today. Try again tomorrow.');
    today.calls.set(user, n);
  }

  // Two requests that change the same meeting wait for each other. The website runs as one copy.
  const lines = new Map();
  async function alone(id, run) {
    const before = lines.get(id);
    const mine = (async () => { await before?.catch(() => {}); return run(); })();
    lines.set(id, mine);
    try { return await mine; } finally { if (lines.get(id) === mine) lines.delete(id); }
  }

  async function meeting(user, id) {
    if (!ID.test(id)) throw new HttpError(404, 'Meeting not found.');
    const m = await store.getJson(`${base(user, id)}/meeting.json`);
    if (!m) throw new HttpError(404, 'Meeting not found.');
    return m;
  }
  const save = (user, m) => store.putJson(`${base(user, m.id)}/meeting.json`, m);
  const change = (user, id, run) => alone(id, async () => { const m = await meeting(user, id); await run(m); await save(user, m); return m; });
  const usedSeconds = async () => (await store.keys(`usage/${month()}/`)).reduce((n, k) => n + Number(k.split('-').at(-1)), 0);
  const job = (user, id, finished, keep) => store.putJson(`jobs/${user}/${id}.json`, { finished, ...(keep && { keep }) });

  /** Somebody will record soon: start the speech server, because it needs about half a minute. */
  async function warm() {
    if (Date.now() - warmed > WARM_EVERY) {
      warmed = Date.now();
      await store.putJson('warm/now', {});
    }
    return speechReady();
  }
  async function speechReady() {
    const r = await store.getJson('warm/ready');
    return { ready: !!r && Date.now() / 1000 - r.at < 20 };
  }

  async function create(user, { title, language, kind }) {
    if (await usedSeconds() >= maxHours * 3600) throw new HttpError(429, `The team used its ${maxHours} hours for this month. Ask the owner to raise the limit.`);
    if ((await allMeetings(user)).filter(isLive).length >= MAX_AT_ONCE) throw new HttpError(429, 'You already record in other tabs. End one of them first.');
    const name = cleanTitle(title);
    const m = {
      id: randomUUID(), title: name || 'New meeting', named: !!name, createdAt: new Date().toISOString(), status: 'recording',
      ...(kind === 'room' ? { kind, names: { You: 'Room' } } : { kind: 'online' }), language: isLanguage(language) ? language : 'auto',
    };
    await save(user, m);
    await store.putJson(`pending/${user}/${m.id}`, { at: Date.now() });
    // This write starts the speech server. It writes the text while people talk.
    await job(user, m.id, false);
    heard.set(m.id, Date.now());
    return m;
  }

  async function piece(req, user, id, part, n) {
    const m = await meeting(user, id);
    if (m.status !== 'recording') await openAgain(user, m);
    if (Number(n) >= MAX_PIECES) throw new HttpError(413, 'This recording is too long.');
    const data = await body(req, MAX_PIECE);
    if (data.length) await store.put(`${sound(user, id)}/${part}/${n.padStart(6, '0')}.webm`, data);
    // After a long pause or a lost network, the speech server took another job. Call it again.
    if (Date.now() - (sounded.get(id) ?? 0) > STALLED) await job(user, id, false);
    sounded.set(id, Date.now());
    heard.set(id, Date.now());
    return { saved: data.length };
  }

  /** The network of a recording came back after its notes were written: write them again, with all of the sound. */
  async function openAgain(user, { id, cut, status }) {
    if (!cut) throw new HttpError(409, 'This recording is finished.');
    if (status === 'transcribing') throw new HttpError(503, 'The notes of the first part are being written. Send this later.');
    await change(user, id, async m => {
      if (m.status === 'recording') return;
      if (!(await store.keys(`${sound(user, id)}/`)).length) throw new HttpError(409, 'This recording is finished.');
      await store.putJson(`pending/${user}/${id}`, { at: Date.now() });
      await store.remove([`usage/${m.finishedAt.slice(0, 7)}/${id}-${m.duration}`, ...['transcript', 'notes', 'before', 'ticks'].map(f => `${base(user, id)}/${f}.json`)]);
      for (const old of ['cut', 'duration', 'finishedAt', 'notesError', 'error']) delete m[old];
      m.status = 'recording';
    });
    sounded.delete(id);
  }

  const finish = (user, id, { seconds, title, pad, here } = {}) => alone(id, async () => {
    const m = await meeting(user, id);
    if (typeof pad === 'string') await store.putJson(`${base(user, id)}/pad.json`, { text: pad.slice(0, MAX_PAD) });
    if (m.status !== 'recording') return m;
    if (!here) notLive(m);
    if (cleanTitle(title)) Object.assign(m, { title: cleanTitle(title), named: true });
    const pieces = await store.keys(`${sound(user, id)}/`);
    if (!pieces.length) throw new HttpError(409, 'This recording has no sound.');
    const perPart = Object.values(Object.groupBy(pieces, k => k.split('/').at(-2))).map(k => k.length);
    seconds = Math.max(1, Math.min(MAX_SECONDS, Math.round(Number(seconds) || Math.max(...perPart) * 3)));
    // Without the page of the recording, some sound can still wait on the computer of the person.
    Object.assign(m, { status: 'transcribing', duration: seconds, finishedAt: new Date().toISOString(), ...(!here && { cut: true }) });
    await Promise.all([store.putJson(`usage/${month()}/${id}-${seconds}`, {}), store.putJson(`pending/${user}/${id}`, { at: Date.now() }), save(user, m), job(user, id, true, m.cut)]);
    return m;
  });

  async function forModel(user, m) {
    const [transcript, pad] = await Promise.all(['transcript', 'pad'].map(f => store.getJson(`${base(user, m.id)}/${f}.json`)));
    const lines = transcript?.segments ?? [];
    return { transcript: lines.map(s => `${m.names?.[s.who] ?? s.who}: ${s.text}`).join('\n'), pad: pad?.text?.trim() ?? '', language: m.language };
  }
  async function makeNotes(user, m) {
    const input = await forModel(user, m);
    return input.transcript || input.pad ? notes(input) : { empty: true };
  }

  /** Move each waiting meeting one step on. The page of a meeting does the same when it asks for the state. */
  let busy = false, swept = 0;
  /** A server that worked on a meeting at the moment of its deletion can leave a text behind. */
  async function sweep() {
    swept = Date.now();
    const keys = await store.keys('meetings/'), folder = k => k.slice(0, k.lastIndexOf('/'));
    const real = new Set(keys.filter(k => k.endsWith('/meeting.json')).map(folder));
    await store.remove(keys.filter(k => !real.has(folder(k))));
    for (const [id, all] of Object.entries(Object.groupBy(await store.keys('audio/'), k => k.split('/').slice(1, 3).join('/')))) {
      const m = await store.getJson(`meetings/${id}/meeting.json`);
      if (!m || (m.status !== 'recording' && Date.now() - Date.parse(m.finishedAt) > KEEP_SOUND)) await store.remove(all);
    }
  }
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      for (const key of await store.keys('pending/')) {
        const [, user, id] = key.split('/');
        try { await step(user, id); } catch (e) { log.error('step failed', id, e.message); }
      }
      if (Date.now() - swept > 3600_000) await sweep();
    } catch (e) { log.error('tick failed', e.message); } finally { busy = false; }
  }

  const working = new Map();
  const writing = new Set(); // meetings whose notes are written again
  /** At most one step for a meeting at a time: the page and the clock can both ask for it. */
  function step(user, id) {
    if (!working.has(id)) working.set(id, move(user, id).finally(() => working.delete(id)));
    return working.get(id);
  }
  async function move(user, id) {
    const key = `pending/${user}/${id}`;
    const m = await store.getJson(`${base(user, id)}/meeting.json`);
    if (!m) return store.remove([key]);
    if (m.status === 'recording') {
      // The tab was closed, or the computer sleeps. After some time nobody comes back: write the notes of the sound that is there.
      const last = heard.get(id) ?? 0, { left = 0 } = await store.getJson(key) ?? {};
      if (Date.now() - (Math.max(last, left) || born) < (left > last ? LEFT : ABANDONED)) return;
      if ((await store.keys(`${sound(user, id)}/`)).length) await finish(user, id);
      else await removeMeeting(user, id);
      return;
    }
    const [transcript, pending] = await Promise.all([store.getJson(`${base(user, id)}/transcript.json`), store.getJson(key)]);
    if (!pending) return;
    if (!transcript) {
      // The start signal can get lost, for example when no server was free. Send it again each 5 minutes.
      if (Date.now() - pending.at > 300_000) {
        await store.putJson(key, { ...pending, at: Date.now() });
        await job(user, id, true, m.cut);
      }
      return;
    }
    let made = null, failed = false;
    if (!transcript.error) {
      try { made = await makeNotes(user, m); } catch (e) {
        const tries = (pending.tries ?? 0) + 1;
        log.error('notes failed', id, tries, e.message);
        if (tries < 3) return store.putJson(key, { ...pending, tries });
        failed = true;
      }
    }
    // The person can rename or delete the meeting while the notes are being written.
    await change(user, id, async now => {
      if (transcript.error) return Object.assign(now, { status: 'failed', error: transcript.error });
      if (made) await store.putJson(`${base(user, id)}/notes.json`, made);
      Object.assign(now, { status: 'ready', duration: transcript.duration || now.duration, ...(failed && { notesError: true }) });
      if (!now.named && made?.title) now.title = made.title;
      // The page told the length. The sound tells the truth.
      const month = m.finishedAt?.slice(0, 7), real = transcript.duration;
      if (month && real && real !== m.duration) {
        await store.putJson(`usage/${month}/${id}-${real}`, {});
        await store.remove([`usage/${month}/${id}-${m.duration}`]);
      }
    }).catch(e => { if (e.status !== 404) throw e; });
    await store.remove([key]);
    heard.delete(id);
    sounded.delete(id);
  }

  async function removeMeeting(user, id) {
    heard.delete(id);
    sounded.delete(id);
    await store.remove([`${base(user, id)}/meeting.json`, `pending/${user}/${id}`, `jobs/${user}/${id}.json`]);
    for (const folder of [base(user, id), sound(user, id)]) await store.remove(await store.keys(`${folder}/`));
  }

  /** What the speech server wrote until now, from line `from` on. The last line can still grow, so it comes again. */
  async function live(user, id, from) {
    heard.set(id, Date.now());
    const [text, speech] = await Promise.all([store.getJson(`${base(user, id)}/live.json`), speechReady()]);
    const all = text?.segments ?? [];
    const start = Math.max(0, Math.min(from - 1, all.length));
    return { ready: speech.ready || all.length > 0, from: start, lines: all.slice(start), draft: text?.draft ?? [], upto: Math.max(0, ...Object.entries(text?.upto ?? {}).map(([part, s]) => Number(part.split('-')[1]) / 1000 + s)) };
  }

  async function allMeetings(user) {
    const keys = (await store.keys(`meetings/${user}/`)).filter(k => k.endsWith('/meeting.json'));
    const all = await Promise.all(keys.map(k => store.getJson(k)));
    return all.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Each meeting that has all the words, with the place where they are. */
  async function search(user, query) {
    const wanted = plain(query).split(/\s+/).filter(Boolean).slice(0, 8);
    if (!wanted.length) return { found: [] };
    const found = await Promise.all((await allMeetings(user)).map(async m => {
      const [n, t, p] = await Promise.all(['notes', 'transcript', 'pad'].map(f => store.getJson(`${base(user, m.id)}/${f}.json`)));
      const parts = [m.title, m.names?.Others ?? '', ...(n?.summary ?? []), ...(n?.decisions ?? []), ...(n?.tasks ?? []).map(x => [x.task, x.owner, x.due].filter(Boolean).join(', ')), ...(n?.questions ?? []), p?.text ?? '', ...(t?.segments ?? []).map(s => s.text)];
      const whole = plain(parts.join('\n'));
      if (!wanted.every(w => whole.includes(w))) return null;
      const where = parts.slice(1).findIndex(x => wanted.some(w => plain(x).includes(w))) + 1, place = where ? parts[where] : '';
      const lines = t?.segments?.length ?? 0;
      const at = Math.max(0, ...wanted.map(w => plain(place).indexOf(w)));
      return { id: m.id, tab: where && where >= parts.length - lines ? 'transcript' : where && where === parts.length - lines - 1 ? 'mine' : '', text: (at > 50 ? '...' : '') + place.slice(at > 50 ? at - 40 : 0, at + 110) };
    }));
    return { found: found.filter(Boolean) };
  }

  async function answerQuestion(req, user, m, res) {
    const { questions } = await json(req, 250_000);
    const asked = (Array.isArray(questions) ? questions : []).slice(-9)
      .map(q => ({ role: q?.role === 'assistant' ? 'assistant' : 'user', content: String(q?.content ?? '').slice(0, 6000) })).filter(q => q.content.trim());
    if (asked.at(-1)?.role !== 'user') throw new HttpError(400, 'Write a question.');
    if (m.status !== 'ready') throw new HttpError(409, 'The transcript is not ready.');
    count(user);
    const pieces = ask(await forModel(user, m), asked)[Symbol.asyncIterator]();
    let next;
    try { next = await pieces.next(); } catch (e) { log.error('question failed', m.id, e.message); throw new HttpError(502, 'The answer did not come. Try again.'); }
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'X-Accel-Buffering': 'no' });
    try {
      for (; !next.done && !res.destroyed; next = await pieces.next()) res.write(next.value);
      await pieces.return?.(); // the person stopped it
      res.end();
    } catch (e) { log.error('question failed', m.id, e.message); res.destroy(); }
  }

  async function api(req, res, url, user) {
    const [, , root, id, action, part, n] = url.pathname.split('/');
    const is = (method, ok = true) => req.method === method && ok;
    if (root === 'me' && is('GET')) return { email: req.email, usedHours: Math.round(await usedSeconds() / 360) / 10, maxHours };
    if (root === 'warm' && is('POST')) return warm();
    if (root === 'warm' && is('GET')) return speechReady();
    if (root === 'search' && is('GET')) return search(user, String(url.searchParams.get('q') ?? '').slice(0, 200));
    if (root !== 'meetings') throw new HttpError(404, 'Not found.');
    if (!id) {
      if (is('GET')) return { meetings: (await allMeetings(user)).map(withLive) };
      if (is('POST')) return create(user, await json(req));
      throw new HttpError(405, 'Not allowed.');
    }
    if (action === 'audio' && is('PUT', PART.test(part) && /^\d{1,6}$/.test(n))) return piece(req, user, id, part, n);
    const m = await meeting(user, id);
    const file = f => `${base(user, id)}/${f}.json`;
    if (!action) {
      if (is('GET')) {
        if (m.status === 'transcribing') step(user, id).catch(e => log.error('step failed', id, e.message));
        const [transcript, made, pad, ticks] = await Promise.all(['transcript', 'notes', 'pad', 'ticks'].map(f => store.getJson(file(f))));
        return { ...withLive(m), transcript: transcript?.segments ?? null, notes: made, pad: pad?.text ?? '', ticks: ticks?.done ?? [] };
      }
      if (is('PATCH')) {
        const wish = await json(req);
        return change(user, id, now => {
          if (wish.title !== undefined) {
            const title = cleanTitle(wish.title);
            if (!title) throw new HttpError(400, 'Give a title.');
            Object.assign(now, { title, named: true });
          }
          if (wish.others !== undefined) {
            const name = cleanTitle(wish.others).slice(0, 40);
            now.names = { ...now.names, Others: name || undefined };
          }
        });
      }
      if (is('DELETE')) { notLive(m); await alone(id, () => removeMeeting(user, id)); return { deleted: true }; }
    }
    if (action === 'live' && is('GET')) return live(user, id, Number(url.searchParams.get('from')) || 0);
    if (action === 'finish' && is('POST')) return finish(user, id, await json(req, MAX_PAD * 4));
    if (action === 'left' && is('POST')) {
      heard.delete(id);
      if (m.status === 'recording') await store.putJson(`pending/${user}/${id}`, { at: Date.now(), left: Date.now() });
      return { saved: true };
    }
    if (action === 'pad' && is('PUT')) {
      const text = String((await json(req, MAX_PAD * 4)).text ?? '').slice(0, MAX_PAD);
      await alone(id, async () => { await meeting(user, id); await store.putJson(file('pad'), { text }); });
      return { saved: true };
    }
    if (action === 'ticks' && is('PUT')) {
      const { done } = await json(req);
      await store.putJson(file('ticks'), { done: (Array.isArray(done) ? done : []).filter(Number.isInteger).slice(0, 50) });
      return { saved: true };
    }
    if (action === 'notes' && is('POST')) {
      if (m.status !== 'ready') throw new HttpError(409, 'The transcript is not ready.');
      const { language, undo } = await json(req);
      if (writing.has(id)) throw new HttpError(409, 'The notes are being written now. Wait some seconds.');
      if (undo) {
        const old = await store.getJson(file('before'));
        if (!old) throw new HttpError(409, 'There are no older notes.');
        const now = await change(user, id, async x => {
          await Promise.all([store.putJson(file('notes'), old.notes), store.putJson(file('ticks'), { done: old.ticks }), store.remove([file('before')])]);
          Object.assign(x, { language: old.language, ...(!x.named && { title: old.title }) });
        });
        return { ...now, notes: old.notes, ticks: old.ticks };
      }
      if (isLanguage(language)) m.language = language;
      count(user);
      writing.add(id);
      let made;
      try { made = await makeNotes(user, m); } catch (e) { log.error('notes failed', id, e.message); throw new HttpError(502, 'The notes could not be written now. Try again in a minute.'); } finally { writing.delete(id); }
      const now = await change(user, id, async x => {
        const [old, ticks] = await Promise.all([store.getJson(file('notes')), store.getJson(file('ticks'))]);
        if (old) await store.putJson(file('before'), { notes: old, ticks: ticks?.done ?? [], title: x.title, language: x.language });
        await store.putJson(file('notes'), made);
        await store.remove([file('ticks')]); // the tasks are new
        x.language = m.language;
        delete x.notesError;
        if (!x.named && made.title) x.title = made.title;
      });
      return { ...now, notes: made, ticks: [] };
    }
    if (action === 'ask' && is('POST')) return answerQuestion(req, user, m, res);
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req, res) {
    const send = (status, type, data, extra = {}) => {
      const small = data.length > 1400 && /text|json|svg/.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
      res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...(small && { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }), ...extra });
      res.end(small ? gzipSync(data) : data);
    };
    let path = '';
    try {
      let url;
      try { url = new URL(`http://x${req.url}`); } catch { throw new HttpError(400, 'Not a valid address.'); }
      path = url.pathname;
      if (path === '/healthz') return send(200, 'text/plain', 'ok');
      if (path.startsWith('/api/')) {
        const email = String(req.headers['x-gate-user'] ?? devUser ?? '').trim().toLowerCase();
        if (!email.includes('@')) throw new HttpError(401, 'Sign in first.');
        // The page says whose data it sends. When another person signed in on this browser, the data waits for its owner.
        const owner = req.headers['x-for'];
        if (owner && decodeURIComponent(owner) !== email) throw new HttpError(401, 'Another person is signed in.');
        // Another website cannot send this header, so it cannot act for the person.
        if (req.method !== 'GET' && req.headers['x-app'] !== 'meeting-notes') throw new HttpError(403, 'Not allowed.');
        req.email = email;
        const user = createHash('sha256').update(email).digest('hex').slice(0, 32);
        const out = await api(req, res, url, user);
        return res.headersSent ? undefined : send(200, 'application/json', JSON.stringify(out));
      }
      const file = normalize(path === '/' ? '/index.html' : path);
      const type = TYPES[extname(file)];
      if (!type || file.includes('..')) throw new HttpError(404, 'Not found.');
      const data = await readFile(join(PUBLIC, file)).catch(() => { throw new HttpError(404, 'Not found.'); });
      if (type === 'font/woff2') return send(200, type, data, { 'Cache-Control': 'private, max-age=31536000, immutable' });
      const tag = `"${createHash('sha256').update(data).digest('hex').slice(0, 20)}"`;
      const fresh = { 'Cache-Control': 'private, no-cache', ETag: tag };
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ...HEADERS, ...fresh }); return res.end(); }
      return send(200, type, data, fresh);
    } catch (e) {
      if (!e.status) log.error(req.method, path, e);
      if (res.headersSent) return res.destroy();
      return send(e.status ?? 500, 'application/json', JSON.stringify({ error: e.status ? e.message : 'Something went wrong. Try again.' }));
    }
  }
  return { handle, tick, heard };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp({ store: createStore() });
  createServer(app.handle).listen(process.env.PORT ?? 8080, () => console.log('ready'));
  setInterval(app.tick, 15_000);
}
