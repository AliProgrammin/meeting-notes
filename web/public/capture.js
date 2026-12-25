// Records two tracks: `tab` (the sound of the meeting) and `mic` (the person). Each track goes to the server in
// pieces of some seconds, so the text comes while people talk. A piece stays on the disk of this computer until the
// server has it, so a lost network, a reload or a crash loses only the last seconds.
import { headersFor, me, signedIn } from './ui.js';

const PIECE_MS = 2500;
const FORMAT = 'audio/webm;codecs=opus';
const MAX_MS = 4 * 3600 * 1000;
const KEEP_MS = 30 * 86_400_000; // sound of a person who never came back to this browser

export const canRecord = () => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(FORMAT) && !!navigator.mediaDevices?.getUserMedia;
/** Only Chrome, Edge, Brave and other Chromium browsers on a computer give the sound of a tab. */
export const canRecordMeeting = () => canRecord() && !!navigator.mediaDevices.getDisplayMedia && !!navigator.userAgentData && !navigator.userAgentData.mobile;

export class NoSound extends Error {}

const disk = new Promise((done, fail) => {
  const q = indexedDB.open('sound', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('pieces', { autoIncrement: true });
  q.onsuccess = () => done(q.result);
  q.onerror = () => fail(q.error);
});
disk.catch(() => {}); // a private window can refuse it: then the pieces are only in memory
const onDisk = async (mode, run) => {
  const q = run((await disk).transaction('pieces', mode).objectStore('pieces'));
  return new Promise((done, fail) => { q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
};
const forget = piece => piece.key.then(key => onDisk('readwrite', s => s.delete(key))).catch(() => {});

/** 'saved', 'gone' (this recording was ended or deleted), 'signed out' or 'later'. */
async function put({ url, data, owner }) {
  try {
    const r = await fetch(url, { method: 'PUT', body: data, headers: headersFor(owner), redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    if (r.ok || r.status === 413) return 'saved';
    if (r.type === 'opaqueredirect' || r.status === 401) return 'signed out';
    return [404, 409].includes(r.status) ? 'gone' : 'later';
  } catch { return 'later'; }
}

/** Send the sound that an earlier page could not send, and write the notes with it. Gives the number of pieces that the
 * server has now, and that it refused. `waits`: try again later. */
export async function sendLeft() {
  const [keys, all] = await Promise.all([onDisk('readonly', s => s.getAllKeys()), onDisk('readonly', s => s.getAll())]);
  await signedIn;
  let saved = 0, lost = 0, waits = false;
  for (const [i, p] of all.entries()) if (p.owner !== me.email && Date.now() - p.made > KEEP_MS) await onDisk('readwrite', s => s.delete(keys[i]));
  for (const id of new Set(all.filter(p => p.owner === me.email).map(p => p.id))) {
    // The tab that records holds this lock. Its pieces are not left behind.
    await navigator.locks.request(`recording ${id}`, { ifAvailable: true }, async free => {
      if (!free) return;
      const before = saved;
      for (const [i, piece] of all.entries()) {
        if (piece.id !== id) continue;
        const how = await put(piece);
        if (how !== 'saved' && how !== 'gone') { waits = true; return; }
        saved += how === 'saved';
        lost += how === 'gone';
        await onDisk('readwrite', s => s.delete(keys[i]));
      }
      // Nobody records this any more. When this fails, the server does it by itself after some minutes.
      if (saved > before) for (const what of ['left', 'finish']) await fetch(`/api/meetings/${id}/${what}`, { method: 'POST', body: '{}', headers: headersFor(me.email), redirect: 'manual' }).catch(() => {});
    });
  }
  return { saved, lost, waits };
}

export async function openMeeting() {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 1, width: 320, height: 180 },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
    systemAudio: 'include', windowAudio: 'system', surfaceSwitching: 'include', selfBrowserSurface: 'exclude', monitorTypeSurfaces: 'include',
  });
  if (!stream.getAudioTracks().length) {
    stream.getTracks().forEach(t => t.stop());
    throw new NoSound();
  }
  return stream;
}
export const openMic = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });

export class Recording extends EventTarget {
  constructor(meeting, { tab, mic }) {
    super();
    Object.assign(this, { meeting, id: meeting.id, queue: [], sending: null, recorders: new Set(), levels: {}, streams: {}, stopped: false, muted: false, paused: false, signedOut: false, gone: false, before: 0, since: performance.now() });
    this.audio = new AudioContext();
    navigator.locks?.request(`recording ${this.id}`, () => new Promise(done => { this.unlock = done; }));
    if (tab) this.useTab(tab);
    if (mic) this.useMic(mic);
    this.limit = setInterval(() => { if (this.seconds * 1000 > MAX_MS) this.emit('limit'); }, 5000);
  }

  /** Recorded seconds, without the pauses. */
  get seconds() { return this.before + (this.paused || this.stopped ? 0 : (performance.now() - this.since) / 1000); }
  /** Sound waits for more than some seconds. */
  get offline() { return this.queue.length > 0 && performance.now() - this.queue[0].at > 8000; }
  get silent() { return !this.streams.tab && !this.streams.mic; }
  emit(name) { if (!this.stopped) this.dispatchEvent(new Event(name)); }

  useTab(stream) {
    this.track('tab', stream);
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (this.streams.tab !== stream) return;
      this.drop('tab');
      this.emit('meeting-ended');
    });
  }
  useMic(stream) {
    this.drop('mic');
    this.track('mic', stream);
    stream.getAudioTracks()[0].enabled = !this.muted;
    // A headset that goes away ends the track. Go on with the microphone that is left.
    stream.getAudioTracks()[0].addEventListener('ended', async () => {
      if (this.stopped || this.streams.mic !== stream) return;
      this.drop('mic');
      this.emit('mic-gone');
      try {
        const next = await openMic();
        if (this.stopped || this.streams.mic) return next.getTracks().forEach(t => t.stop());
        this.useMic(next);
        this.emit('mic-back');
      } catch { this.emit('mic-lost'); }
    });
  }
  drop(name) {
    this.streams[name]?.getTracks().forEach(t => t.stop());
    delete this.streams[name];
    delete this.levels[name];
  }

  track(name, stream) {
    this.streams[name] = stream;
    const sound = new MediaStream(stream.getAudioTracks());
    const analyser = new AnalyserNode(this.audio, { fftSize: 1024 });
    this.audio.createMediaStreamSource(sound).connect(analyser);
    this.levels[name] = analyser;

    const part = `${name}-${Math.round(this.seconds * 1000)}`;
    let n = 0;
    const recorder = new MediaRecorder(sound, { mimeType: FORMAT, audioBitsPerSecond: 32000 });
    recorder.addEventListener('dataavailable', e => {
      if (!e.data.size) return;
      const piece = { id: this.id, owner: me.email, made: Date.now(), url: `/api/meetings/${this.id}/audio/${part}/${n++}`, data: e.data };
      this.queue.push({ ...piece, at: performance.now(), key: onDisk('readwrite', s => s.add(piece)) });
      this.queue.at(-1).key.catch(() => {});
      this.send();
    });
    recorder.finished = new Promise(done => recorder.addEventListener('stop', done, { once: true }));
    recorder.start(PIECE_MS);
    if (this.paused) recorder.pause();
    this.recorders.add(recorder);
  }

  setMuted(muted) {
    this.muted = muted;
    this.streams.mic?.getAudioTracks().forEach(t => { t.enabled = !muted; });
  }
  setPaused(paused) {
    if (paused === this.paused || this.stopped || (!paused && this.silent)) return;
    if (paused) this.before = this.seconds;
    this.since = performance.now();
    this.paused = paused;
    for (const r of this.recorders) {
      if (paused && r.state === 'recording') { r.requestData(); r.pause(); }
      if (!paused && r.state === 'paused') r.resume();
    }
  }

  /** The loudness of a track, 0 to 1, or null when there is no such track. */
  level(name) {
    const a = this.levels[name];
    if (!a) return null;
    if (this.paused || (name === 'mic' && this.muted)) return 0;
    const data = (this.data ??= new Float32Array(a.fftSize));
    a.getFloatTimeDomainData(data);
    let sum = 0;
    for (const x of data) sum += x * x;
    return Math.min(1, Math.sqrt(sum / data.length) * 3);
  }

  send() {
    this.sending ??= (async () => {
      let wait = 1000;
      while (this.queue.length) {
        const how = await put(this.queue[0]);
        this.signedOut = how === 'signed out';
        if (how === 'saved') { forget(this.queue.shift()); wait = 1000; continue; }
        if (how === 'gone') { this.queue.splice(0).forEach(forget); if (!this.gone) { this.gone = true; this.dispatchEvent(new Event('gone')); } return; }
        await new Promise(done => { const t = setTimeout(done, wait); addEventListener('online', () => { clearTimeout(t); done(); }, { once: true }); });
        wait = Math.min(wait * 2, 10_000);
      }
    })().finally(() => { this.sending = null; });
    return this.sending;
  }

  /** Stop the recording and wait until each piece is on the server. */
  async stop() {
    const seconds = this.seconds;
    this.before = seconds;
    this.stopped = true;
    clearInterval(this.limit);
    for (const r of this.recorders) if (r.state !== 'inactive') r.stop();
    await Promise.all([...this.recorders].map(r => r.finished));
    for (const name of Object.keys(this.streams)) this.drop(name);
    this.audio.close();
    while (this.queue.length) await this.send();
    this.unlock?.();
    return seconds;
  }
}
