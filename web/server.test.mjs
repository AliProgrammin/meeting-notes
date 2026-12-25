import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { clean, writeNotes } from './notes.mjs';
import { createApp } from './server.mjs';
import { createStore } from './store.mjs';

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
  return { store, app, call };
}
const sound = new Uint8Array([1, 2, 3]);
async function record({ call }, seconds = 60) {
  const { body: m } = await call('POST', '/api/meetings', { body: {} });
  await call('PUT', `/api/meetings/${m.id}/audio/tab-0/0`, { body: sound });
  await call('PUT', `/api/meetings/${m.id}/audio/mic-0/0`, { body: sound });
  const finish = await call('POST', `/api/meetings/${m.id}/finish`, { body: { seconds } });
  return { id: m.id, finish };
}
const userOf = async store => (await store.keys('meetings/'))[0].split('/')[1];

test('a recording becomes a job, then a transcript, then notes', async () => {
  const t = await start();
  const { id, finish } = await record(t);
  assert.equal(finish.body.status, 'transcribing');
  const user = await userOf(t.store);
  assert.deepEqual(await t.store.keys('jobs/'), [`jobs/${user}/${id}.json`]);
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
});

test('the monthly limit stops new work and keeps the recording', async () => {
  const t = await start({ maxHours: 1 });
  assert.equal((await record(t, 3000)).finish.status, 200);
  const { id, finish } = await record(t, 3000);
  assert.equal(finish.status, 429);
  assert.equal((await t.call('GET', `/api/meetings/${id}`)).body.status, 'recording');
  assert.equal((await t.store.keys('jobs/')).length, 1);
});

test('an empty recording cannot be finished, and a finished one takes no more sound', async () => {
  const t = await start();
  const { body: m } = await t.call('POST', '/api/meetings', { body: {} });
  assert.equal((await t.call('POST', `/api/meetings/${m.id}/finish`, { body: {} })).status, 409);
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

test('the notes keep only known fields and refuse an empty answer', async () => {
  const n = clean('Here it is: {"title":"T","summary":["a",5],"tasks":[{"task":"x","owner":null},{"owner":"y"}],"html":"<b>"}');
  assert.deepEqual(n, { title: 'T', summary: ['a'], decisions: [], questions: [], tasks: [{ task: 'x', owner: '', due: '' }] });
  assert.throws(() => clean('{"summary":[]}'));
  const env = { OPENAI_BASE_URL: 'http://ai/v1/', OPENAI_API_KEY: 'k' };
  await assert.rejects(writeNotes('x', { env, fetch: async () => new Response('no', { status: 500 }) }), /500/);
});
