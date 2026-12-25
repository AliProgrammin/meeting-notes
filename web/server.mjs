// The Meeting Notes website: serves the page, keeps the recordings in a bucket and writes the notes.
// The person comes from the X-Gate-User header, so the app must stay behind a sign-in proxy that sets it.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.mjs';
import { writeNotes } from './notes.mjs';

const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
};
const MAX_PIECE = 4 * 1024 * 1024;
const MAX_SECONDS = 4 * 3600;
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
async function json(req) {
  try { return JSON.parse((await body(req, 20_000)).toString() || '{}'); } catch (e) { throw e.status ? e : new HttpError(400, 'Not valid JSON.'); }
}
const month = () => new Date().toISOString().slice(0, 7);

export function createApp({ store, notes = writeNotes, maxHours = Number(process.env.MAX_HOURS_PER_MONTH ?? 240), devUser = process.env.DEV_USER, log = console }) {
  const base = (user, id) => `meetings/${user}/${id}`;
  // Its own folder, so that a rule of the bucket can delete old sound.
  const sound = (user, id) => `audio/${user}/${id}`;

  async function meeting(user, id) {
    if (!ID.test(id)) throw new HttpError(404, 'Meeting not found.');
    const m = await store.getJson(`${base(user, id)}/meeting.json`);
    if (!m) throw new HttpError(404, 'Meeting not found.');
    return m;
  }
  const save = (user, m) => store.putJson(`${base(user, m.id)}/meeting.json`, m);
  const usedSeconds = async () => (await store.keys(`usage/${month()}/`)).reduce((n, k) => n + Number(k.split('-').at(-1)), 0);

  async function finish(user, m, seconds) {
    if (m.status !== 'recording') return m;
    const pieces = await store.keys(`${sound(user, m.id)}/`);
    if (!pieces.length) throw new HttpError(409, 'This recording has no sound.');
    seconds = Math.max(1, Math.min(MAX_SECONDS, Math.round(Number(seconds) || pieces.length * 5)));
    if (await usedSeconds() + seconds > maxHours * 3600) throw new HttpError(429, `The team used its ${maxHours} hours for this month. The recording is saved. Ask the owner to raise the limit.`);
    Object.assign(m, { status: 'transcribing', duration: seconds, finishedAt: new Date().toISOString() });
    await store.putJson(`usage/${month()}/${m.id}-${seconds}`, {});
    await store.putJson(`pending/${user}/${m.id}`, { at: Date.now() });
    await save(user, m);
    // This write starts the speech server.
    await store.putJson(`jobs/${user}/${m.id}.json`, { duration: seconds });
    return m;
  }

  async function makeNotes(user, m, transcript) {
    const text = transcript.segments.map(s => `${s.who}: ${s.text}`).join('\n');
    if (!text) return { empty: true };
    return notes(text);
  }

  /** Move each waiting meeting one step on: transcript there -> write the notes. Runs each 10 seconds. */
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      for (const key of await store.keys('pending/')) {
        const [, user, id] = key.split('/');
        try { await step(key, user, id); } catch (e) { log.error('step failed', id, e.message); }
      }
    } catch (e) { log.error('tick failed', e.message); } finally { busy = false; }
  }
  async function step(key, user, id) {
    const m = await store.getJson(`${base(user, id)}/meeting.json`);
    if (!m) return store.remove([key]);
    const transcript = await store.getJson(`${base(user, id)}/transcript.json`);
    const pending = await store.getJson(key);
    if (!transcript) {
      // The start signal can get lost, for example when no server was free. Send it again each 10 minutes.
      if (pending && Date.now() - pending.at > 600_000) {
        await store.putJson(key, { ...pending, at: Date.now() });
        await store.putJson(`jobs/${user}/${id}.json`, { duration: m.duration });
      }
      return;
    }
    if (transcript.error) Object.assign(m, { status: 'failed', error: transcript.error });
    else {
      try {
        const n = await makeNotes(user, m, transcript);
        await store.putJson(`${base(user, id)}/notes.json`, n);
        Object.assign(m, { status: 'ready', duration: transcript.duration || m.duration });
        if (!m.named && n.title) m.title = n.title;
      } catch (e) {
        const tries = (pending?.tries ?? 0) + 1;
        log.error('notes failed', id, tries, e.message);
        if (tries < 3) return store.putJson(key, { ...pending, tries });
        Object.assign(m, { status: 'ready', notesError: true });
      }
    }
    // The person can delete the meeting while the notes are being written.
    if (await store.getJson(`${base(user, id)}/meeting.json`)) await save(user, m);
    await store.remove([key]);
  }

  async function removeMeeting(user, id) {
    await store.remove([`${base(user, id)}/meeting.json`, `pending/${user}/${id}`, `jobs/${user}/${id}.json`, `claims/${user}/${id}.json`]);
    for (const folder of [base(user, id), sound(user, id)]) await store.remove(await store.keys(`${folder}/`));
  }

  async function api(req, path, user) {
    const [, , root, id, action, part, piece] = path.split('/');
    const is = (method, ok = true) => req.method === method && ok;
    if (root === 'me' && is('GET')) return { email: req.email, usedHours: Math.round(await usedSeconds() / 360) / 10, maxHours };
    if (root !== 'meetings') throw new HttpError(404, 'Not found.');
    if (!id) {
      if (is('GET')) {
        const keys = (await store.keys(`meetings/${user}/`)).filter(k => k.endsWith('/meeting.json'));
        const all = await Promise.all(keys.map(k => store.getJson(k)));
        return { meetings: all.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
      }
      if (is('POST')) {
        const { title } = await json(req);
        const m = { id: randomUUID(), title: String(title || '').trim().slice(0, 120) || 'New meeting', named: !!String(title || '').trim(), createdAt: new Date().toISOString(), status: 'recording' };
        await save(user, m);
        return m;
      }
      throw new HttpError(405, 'Not allowed.');
    }
    const m = await meeting(user, id);
    if (!action) {
      if (is('GET')) {
        const [transcript, n] = await Promise.all(['transcript', 'notes'].map(f => store.getJson(`${base(user, id)}/${f}.json`)));
        return { ...m, transcript: transcript?.segments ?? null, notes: n };
      }
      if (is('PATCH')) {
        const title = String((await json(req)).title ?? '').trim().slice(0, 120);
        if (!title) throw new HttpError(400, 'Give a title.');
        await save(user, Object.assign(m, { title, named: true }));
        return m;
      }
      if (is('DELETE')) { await removeMeeting(user, id); return { deleted: true }; }
    }
    if (action === 'audio' && is('PUT', PART.test(part) && /^\d{1,6}$/.test(piece))) {
      if (m.status !== 'recording') throw new HttpError(409, 'This recording is finished.');
      const data = await body(req, MAX_PIECE);
      if (data.length) await store.put(`${sound(user, id)}/${part}/${piece.padStart(6, '0')}.webm`, data);
      return { saved: data.length };
    }
    if (action === 'finish' && is('POST')) return finish(user, m, (await json(req)).seconds);
    if (action === 'notes' && is('POST')) {
      if (m.status !== 'ready') throw new HttpError(409, 'The transcript is not ready.');
      const n = await makeNotes(user, m, await store.getJson(`${base(user, id)}/transcript.json`));
      await store.putJson(`${base(user, id)}/notes.json`, n);
      delete m.notesError;
      await save(user, m);
      return n;
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req, res) {
    const send = (status, type, data, extra = {}) => { res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra }); res.end(data); };
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path === '/healthz') return send(200, 'text/plain', 'ok');
      if (path.startsWith('/api/')) {
        const email = String(req.headers['x-gate-user'] ?? devUser ?? '').trim().toLowerCase();
        if (!email.includes('@')) throw new HttpError(401, 'Sign in first.');
        // Another website cannot send this header, so it cannot act for the person.
        if (req.method !== 'GET' && req.headers['x-app'] !== 'meeting-notes') throw new HttpError(403, 'Not allowed.');
        req.email = email;
        const user = createHash('sha256').update(email).digest('hex').slice(0, 32);
        return send(200, 'application/json', JSON.stringify(await api(req, path, user)));
      }
      const file = normalize(path === '/' ? '/index.html' : path);
      const type = TYPES[extname(file)];
      if (!type || file.includes('..')) throw new HttpError(404, 'Not found.');
      const data = await readFile(join(PUBLIC, file)).catch(() => { throw new HttpError(404, 'Not found.'); });
      return send(200, type, data);
    } catch (e) {
      if (!e.status) log.error(req.method, path, e);
      return send(e.status ?? 500, 'application/json', JSON.stringify({ error: e.status ? e.message : 'Something went wrong. Try again.' }));
    }
  }
  return { handle, tick };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp({ store: createStore() });
  createServer(app.handle).listen(process.env.PORT ?? 8080, () => console.log('ready'));
  setInterval(app.tick, 10_000);
}
