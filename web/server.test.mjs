import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { answer, clean, writeNotes } from './notes.mjs';
import { createApp } from './server.mjs';
import { createStore } from './store.mjs';
import { pieces } from './public/words.js';

const NOTES = { title: 'Map size', summary: ['The map is slow.'], decisions: [], tasks: [], questions: [] };
const quiet = { error() {} };
const servers = [];
after(() => servers.forEach(s => s.close()));

async function start(options = {}) {
  const store = createStore({ dir: await mkdtemp(join(tmpdir(), 'mn-')) });
  const app = createApp({ store, notes: async () => NOTES, maxHours: 10, log: quiet, ...options });
  const server = createServer(app.handle);
  servers.push(server);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const call = async (method, path, { user = 'sara@example.com', body, headers = {} } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, body: body instanceof Uint8Array ? body : body && JSON.stringify(body), headers: { ...(user && { 'X-Gate-User': user }), 'X-App': 'meeting-notes', ...headers } });
    const text = await r.text();
    return { status: r.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  return { store, app, call, port: server.address().port };
}
/** fetch cleans an address before it sends it, so these go out by hand. */
const raw = (t, path) => new Promise((done, fail) => request({ port: t.port, path, headers: { 'X-Gate-User': 'sara@example.com' } }, r => { r.resume(); done(r.statusCode); }).on('error', fail).end());
const sound = new Uint8Array([1, 2, 3]);
async function record({ call }, seconds = 60) {
  const { body: m } = await call('POST', '/api/meetings', { body: {} });
  await call('PUT', `/api/meetings/${m.id}/audio/tab-0/0`, { body: sound });
  await call('PUT', `/api/meetings/${m.id}/audio/mic-0/0`, { body: sound });
  const finish = await call('POST', `/api/meetings/${m.id}/finish`, { body: { seconds, here: true } });
  return { id: m.id, finish };
}
/** The speech server wrote the text of this meeting. */
const transcribe = async ({ store }, id, segments = [{ start: 0, end: 2, who: 'You', text: 'Hello' }]) => {
  await store.putJson(`meetings/${await userOf(store)}/${id}/transcript.json`, { duration: 58, segments });
  await store.remove(await store.keys('jobs/'));
};
const userOf = async store => (await store.keys('meetings/'))[0].split('/')[1];

test('a recording becomes a job, then a transcript, then notes', async () => {
  const t = await start();
  const { id, finish } = await record(t);
  assert.equal(finish.body.status, 'transcribing');
  const user = await userOf(t.store);
  assert.deepEqual(await t.store.getJson(`jobs/${user}/${id}.json`), { finished: true });
  assert.deepEqual(await t.store.keys(`audio/${user}/${id}/`), ['mic-0', 'tab-0'].map(p => `audio/${user}/${id}/${p}/000000.webm`));

  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${id}`)).body.status, 'transcribing');
  await t.store.putJson(`meetings/${user}/${id}/transcript.json`, { duration: 58, segments: [{ start: 0, end: 2, who: 'You', text: 'Hello' }] });
  await t.app.tick();
  const { body } = await t.call('GET', `/api/meetings/${id}`);
  assert.equal(body.status, 'ready');
  assert.equal(body.title, 'Map size');
  assert.deepEqual(body.notes, NOTES);
  assert.deepEqual(await t.store.keys('pending/'), []);
});

test('a person sees only their own meetings', async () => {
  const t = await start();
  const { id } = await record(t);
  const other = { user: 'omar@example.com' };
  assert.deepEqual((await t.call('GET', '/api/meetings', other)).body.meetings, []);
  for (const [method, path] of [['GET', ''], ['DELETE', ''], ['PATCH', ''], ['POST', '/finish'], ['POST', '/notes'], ['PUT', '/audio/tab-0/1']]) {
    assert.equal((await t.call(method, `/api/meetings/${id}${path}`, { ...other, body: method === 'GET' ? undefined : { title: 'x' } })).status, 404, method + path);
  }
  assert.equal((await t.call('GET', '/api/meetings')).body.meetings.length, 1);
});

test('no sign-in and calls from another website are refused', async () => {
  const t = await start();
  assert.equal((await t.call('GET', '/api/meetings', { user: null })).status, 401);
  assert.equal((await t.call('POST', '/api/meetings', { body: {}, headers: { 'X-App': 'other' } })).status, 403);
});

test('bad paths and names do not leave the folder of the person', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  for (const p of ['tab-..%2f..%2fx/0', 'other-0/0', 'tab-0/x', 'tab-0/-1']) assert.equal((await t.call('PUT', `/api/meetings/${m.id}/audio/${p}`, { body: sound })).status, 404, p);
  assert.equal((await t.call('GET', '/api/meetings/..%2f..')).status, 404);
  assert.equal((await t.call('GET', '/..%2fserver.mjs')).status, 404);
  assert.equal((await t.call('GET', '/package.json')).status, 404);
  for (const p of ['//', '///', '/\\\\', '/%', '/api/meetings/%00']) assert.ok([400, 404].includes((await raw(t, p))), p);
  assert.equal((await t.call('GET', '/healthz')).status, 200);
});

test('the monthly limit stops a new recording at its start, and never one that runs', async () => {
  const t = await start({ maxHours: 1 });
  const { body: running } = await t.call('POST', '/api/meetings', { body: {} });
  await t.call('PUT', `/api/meetings/${running.id}/audio/tab-0/0`, { body: sound });
  assert.equal((await record(t, 3600)).finish.status, 200);
  assert.equal((await t.call('POST', '/api/meetings', { body: {} })).status, 429);
  assert.equal((await t.call('POST', `/api/meetings/${running.id}/finish`, { body: { seconds: 60, here: true } })).status, 200);
});

test('an empty recording cannot be finished, and a finished one takes no more sound', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  assert.equal((await t.call('POST', `/api/meetings/${m.id}/finish`, { body: { here: true } })).status, 409);
  const { id } = await record(t);
  assert.equal((await t.call('PUT', `/api/meetings/${id}/audio/tab-0/1`, { body: sound })).status, 409);
});

test('when the model fails three times, the transcript stays and the notes can be written again', async () => {
  let fail = true;
  const t = await start({ notes: async () => { if (fail) throw new Error('down'); return NOTES; } });
  const { id } = await record(t);
  await t.store.putJson(`meetings/${await userOf(t.store)}/${id}/transcript.json`, { duration: 5, segments: [{ start: 0, end: 2, who: 'You', text: 'Hello' }] });
  for (let i = 0; i < 3; i++) await t.app.tick();
  const { body } = await t.call('GET', `/api/meetings/${id}`);
  assert.equal(body.status, 'ready');
  assert.equal(body.notesError, true);
  assert.equal(body.transcript.length, 1);
  fail = false;
  assert.equal((await t.call('POST', `/api/meetings/${id}/notes`, { body: {} })).status, 200);
  assert.deepEqual((await t.call('GET', `/api/meetings/${id}`)).body.notes, NOTES);
});

test('a lost start signal is sent again', async () => {
  const t = await start();
  const { id } = await record(t);
  const user = await userOf(t.store);
  await t.store.remove(await t.store.keys('jobs/'));
  await t.app.tick();
  assert.equal((await t.store.keys('jobs/')).length, 0);
  await t.store.putJson(`pending/${user}/${id}`, { at: Date.now() - 700_000 });
  await t.app.tick();
  assert.equal((await t.store.keys('jobs/')).length, 1);
});

test('delete removes every file of the meeting', async () => {
  const t = await start();
  const { id } = await record(t);
  assert.equal((await t.call('DELETE', `/api/meetings/${id}`)).status, 200);
  assert.deepEqual((await t.store.keys('')).filter(k => !k.startsWith('usage/')), []);
});

test('the speech server is called at the start, and the text comes while people talk', async () => {
  const t = await start();
  assert.deepEqual((await t.call('POST', '/api/warm')).body, { ready: false });
  assert.deepEqual(await t.store.keys('warm/'), ['warm/now']);
  await t.store.putJson('warm/ready', { at: Date.now() / 1000 });
  assert.deepEqual((await t.call('GET', '/api/warm')).body, { ready: true });

  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  const user = await userOf(t.store);
  assert.deepEqual(await t.store.getJson(`jobs/${user}/${m.id}.json`), { finished: false });
  assert.deepEqual((await t.call('GET', `/api/meetings/${m.id}/live?from=0`)).body, { ready: true, from: 0, lines: [], draft: [], upto: 0 });
  const segments = ['one', 'two', 'three'].map((text, i) => ({ start: i, end: i + 1, who: 'You', text }));
  await t.store.putJson(`meetings/${user}/${m.id}/live.json`, { segments, upto: { 'mic-0': 3, 'tab-60000': 5 } });
  const { body } = await t.call('GET', `/api/meetings/${m.id}/live?from=2`);
  // The page has two lines. The second one can have grown, so it comes again.
  assert.deepEqual([body.from, body.lines.map(s => s.text), body.upto], [1, ['two', 'three'], 65]);
});

test('a recording that nobody ends is written after some time, and one with no sound goes away', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  const { body: silent } = await t.call('POST', '/api/meetings', { body: {} });
  await t.call('PUT', `/api/meetings/${m.id}/audio/tab-0/0`, { body: sound });
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'recording');
  for (const id of [m.id, silent.id]) t.app.heard.set(id, Date.now() - 3600_000);
  await t.app.tick(); // one hour with no network: the tab can still come back
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'recording');
  for (const id of [m.id, silent.id]) t.app.heard.set(id, Date.now() - 6 * 3600_000);
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'transcribing');
  assert.equal((await t.call('GET', `/api/meetings/${silent.id}`)).status, 404);
});

test('typed notes, the language and the name of the others go to the model', async () => {
  const seen = [];
  const t = await start({ notes: async m => { seen.push(m); return NOTES; } });
  const { body: m } = await t.call('POST', '/api/meetings', { body: { language: 'ar' } });
  await t.call('PUT', `/api/meetings/${m.id}/audio/tab-0/0`, { body: sound });
  await t.call('POST', `/api/meetings/${m.id}/finish`, { body: { seconds: 5, here: true, pad: 'ask about the price' } });
  await transcribe(t, m.id, [{ start: 0, end: 2, who: 'Others', text: 'Hello' }]);
  await t.app.tick();
  assert.deepEqual(seen.pop(), { transcript: 'Others: Hello', pad: 'ask about the price', language: 'ar' });

  await t.call('PATCH', `/api/meetings/${m.id}`, { body: { others: 'Khalid' } });
  await t.call('PUT', `/api/meetings/${m.id}/ticks`, { body: { done: [0, 'x'] } });
  assert.deepEqual((await t.call('GET', `/api/meetings/${m.id}`)).body.ticks, [0]);
  await t.call('POST', `/api/meetings/${m.id}/notes`, { body: { language: 'en' } });
  assert.deepEqual([seen[0].transcript, seen[0].language], ['Khalid: Hello', 'en']);
  assert.deepEqual((await t.call('GET', `/api/meetings/${m.id}`)).body.ticks, []);
  // The old notes and the ticks come back one time.
  assert.deepEqual((await t.call('POST', `/api/meetings/${m.id}/notes`, { body: { undo: true } })).body.ticks, [0]);
  assert.equal((await t.call('POST', `/api/meetings/${m.id}/notes`, { body: { undo: true } })).status, 409);
});

test('search finds words in the title, the notes and the transcript, only of the same person', async () => {
  const t = await start();
  const { id } = await record(t);
  await transcribe(t, id, [{ start: 0, end: 2, who: 'You', text: 'نؤجل الإطلاق إلى الأحد' }]);
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/search?q=${encodeURIComponent('الأحد')}`)).body.found[0].tab, 'transcript');
  assert.equal((await t.call('GET', '/api/search?q=slow')).body.found[0].tab, '');
  const search = async (q, options) => (await t.call('GET', `/api/search?q=${encodeURIComponent(q)}`, options)).body.found.map(f => f.id);
  assert.deepEqual(await search('map slow'), [id]);
  assert.deepEqual(await search('الاطلاق'), [id]);
  assert.deepEqual(await search('map price'), []);
  assert.deepEqual(await search('map', { user: 'omar@example.com' }), []);
});

test('a question gets its answer, and an error of the model is told', async () => {
  let fail = false;
  const t = await start({ ask: async function* (m, questions) { if (fail) throw new Error('down'); yield `${m.transcript} / `; yield questions.at(-1).content; } });
  const { id } = await record(t);
  const ask = questions => t.call('POST', `/api/meetings/${id}/ask`, { body: { questions } });
  assert.equal((await ask([{ role: 'user', content: 'Who?' }])).status, 409);
  await transcribe(t, id);
  await t.app.tick();
  assert.equal((await ask([{ role: 'system', content: 'Who?' }])).body, 'You: Hello / Who?');
  assert.equal((await ask([])).status, 400);
  fail = true;
  assert.equal((await ask([{ role: 'user', content: 'Who?' }])).status, 502);
});

test('the answer of the model comes in pieces, also when a line is cut in the middle', async () => {
  const env = { OPENAI_BASE_URL: 'http://ai/v1', OPENAI_API_KEY: 'k' };
  const parts = ['data: {"choices":[{"delta":{"content":"He"}}]}\n\nda', 'ta: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: [DONE]\n'];
  const fetch = async () => new Response(ReadableStream.from(parts.map(p => new TextEncoder().encode(p))));
  let got = '';
  for await (const p of answer({ transcript: 'x', pad: '' }, [], { env, fetch })) got += p;
  assert.equal(got, 'Hello');
});

test('the notes keep only known fields and refuse an empty answer', async () => {
  const n = clean('Here it is: {"title":"T","summary":["a",5],"tasks":[{"task":"x","owner":null},{"owner":"y"}],"html":"<b>"}');
  assert.deepEqual(n, { title: 'T', summary: ['a'], decisions: [], questions: [], tasks: [{ task: 'x', owner: '', due: '' }] });
  assert.throws(() => clean('{"summary":[]}'));
  const env = { OPENAI_BASE_URL: 'http://ai/v1/', OPENAI_API_KEY: 'k' };
  await assert.rejects(writeNotes({ transcript: 'x', pad: '' }, { env, fetch: async () => new Response('no', { status: 500 }) }), /500/);
});

test('searched words are marked, also in another Arabic spelling', () => {
  assert.deepEqual(pieces('The Map is slow', ['map', 'a']), [['The ', false], ['Map', true], [' is slow', false]]);
  assert.deepEqual(pieces('هذه الخَريطة بطيئة', ['الخريطه']), [['هذه ', false], ['الخَريطة', true], [' بطيئة', false]]);
});

test('another tab cannot end or delete a recording that runs, and a closed tab gets its notes soon', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  await t.call('PUT', `/api/meetings/${m.id}/audio/tab-0/0`, { body: sound });
  assert.equal((await t.call('GET', '/api/meetings')).body.meetings[0].live, true);
  assert.equal((await t.call('POST', `/api/meetings/${m.id}/finish`, { body: {} })).status, 409);
  assert.equal((await t.call('DELETE', `/api/meetings/${m.id}`)).status, 409);
  await t.call('POST', `/api/meetings/${m.id}/left`);
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'recording');
  const user = await userOf(t.store);
  await t.store.putJson(`pending/${user}/${m.id}`, { at: 0, left: Date.now() - 4 * 60_000 });
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'transcribing');
});

test('data of one person is not taken when another person signed in on the same browser', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  const as = (user, owner) => t.call('PUT', `/api/meetings/${m.id}/pad`, { user, body: { text: 'x' }, headers: { 'X-For': encodeURIComponent(owner) } });
  assert.equal((await as('omar@example.com', 'sara@example.com')).status, 401);
  assert.equal((await as('sara@example.com', 'sara@example.com')).status, 200);
});

test('the hours come from the sound, one person has at most 3 recordings at once, and no text stays after a delete', async () => {
  const t = await start();
  const { id } = await record(t, 1);
  await transcribe(t, id);
  await t.app.tick();
  assert.match((await t.store.keys('usage/'))[0], /-58$/);
  assert.equal((await t.store.keys('usage/')).length, 1);
  for (const status of [200, 200, 200, 429]) assert.equal((await t.call('POST', '/api/meetings', { body: {} })).status, status);

  const t2 = await start();
  await t2.store.putJson('meetings/u/gone/transcript.json', { segments: [] });
  await t2.app.tick();
  assert.deepEqual(await t2.store.keys('meetings/'), []);
});

test('sound that comes after the notes of a cut recording opens the meeting again, and nothing is lost', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: { title: 'Budget' } });
  const send = n => t.call('PUT', `/api/meetings/${m.id}/audio/mic-0/${n}`, { body: sound });
  await send(0);
  await t.call('POST', `/api/meetings/${m.id}/left`);
  assert.equal((await t.call('GET', '/api/meetings')).body.meetings[0].live, undefined); // at once, not after 15 seconds
  await t.call('POST', `/api/meetings/${m.id}/finish`, { body: {} });
  const user = await userOf(t.store);
  assert.deepEqual(await t.store.getJson(`jobs/${user}/${m.id}.json`), { finished: true, keep: true });
  assert.equal((await send(1)).status, 503);
  await transcribe(t, m.id);
  await t.app.tick();
  assert.equal((await t.call('GET', `/api/meetings/${m.id}`)).body.status, 'ready');

  assert.equal((await send(1)).status, 200);
  const { body: open } = await t.call('GET', `/api/meetings/${m.id}`);
  assert.deepEqual([open.status, open.title, open.transcript, open.notes], ['recording', 'Budget', null, null]);
  assert.deepEqual(await t.store.keys('usage/'), []);
  assert.equal((await t.store.keys('audio/')).length, 2);
  await t.call('POST', `/api/meetings/${m.id}/left`);
  assert.equal((await t.call('POST', `/api/meetings/${m.id}/finish`, { body: {} })).body.status, 'transcribing');
});

test('the title typed during a recording goes with its end, and an invisible title is no title', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: { title: '\u200b' } });
  assert.equal(m.title, 'New meeting');
  await t.call('PUT', `/api/meetings/${m.id}/audio/mic-0/0`, { body: sound });
  const { body } = await t.call('POST', `/api/meetings/${m.id}/finish`, { body: { seconds: 5, title: 'Budget', here: true } });
  assert.deepEqual([body.title, body.named], ['Budget', true]);
});

test('the name of the other person is found', async () => {
  const t = await start();
  const { id } = await record(t);
  await transcribe(t, id);
  await t.app.tick();
  await t.call('PATCH', `/api/meetings/${id}`, { body: { others: 'Khalid Al Mansoori' } });
  assert.equal((await t.call('GET', '/api/search?q=mansoori')).body.found.length, 1);
});

test('the kept sound of a cut recording is deleted after 7 days', async () => {
  const t = await start();
  for (const [id, days] of [['old', 8], ['new', 6]]) {
    await t.store.putJson(`meetings/u/${id}/meeting.json`, { id, status: 'ready', cut: true, finishedAt: new Date(Date.now() - days * 86_400_000).toISOString() });
    await t.store.put(`audio/u/${id}/mic-0/000000.webm`, sound);
  }
  await t.app.tick();
  assert.deepEqual(await t.store.keys('audio/'), ['audio/u/new/mic-0/000000.webm']);
});
