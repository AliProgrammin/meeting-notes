// Records two tracks: `tab` (the sound of the meeting) and `mic` (the person). Each track goes to the server in
// pieces of 5 seconds, so a closed tab loses only the last seconds. Pieces wait in memory while the network is down.
const PIECE_MS = 5000;
const FORMAT = 'audio/webm;codecs=opus';
const MAX_MS = 4 * 3600 * 1000;

export const canRecord = () => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(FORMAT) && !!navigator.mediaDevices?.getUserMedia;
/** Only Chrome, Edge and other Chromium browsers on a computer give the sound of a tab. */
export const canRecordMeeting = () => canRecord() && !!navigator.mediaDevices.getDisplayMedia && !!navigator.userAgentData && !navigator.userAgentData.mobile;

export class NoSound extends Error {}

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
  constructor(id, { meeting, mic }) {
    super();
    Object.assign(this, { id, meeting, mic, queue: [], sending: null, recorders: new Set(), levels: {}, stopped: false, startedAt: performance.now() });
    this.audio = new AudioContext();
    if (meeting) {
      this.track('tab', meeting);
      meeting.getAudioTracks()[0].addEventListener('ended', () => this.emit('meeting-ended'));
    }
    if (mic) this.useMic(mic);
    this.limit = setTimeout(() => this.emit('limit'), MAX_MS);
  }

  get seconds() { return (performance.now() - this.startedAt) / 1000; }
  emit(name) { if (!this.stopped) this.dispatchEvent(new Event(name)); }

  useMic(stream) {
    this.mic = stream;
    this.track('mic', stream);
    // A headset that goes away ends the track. Go on with the microphone that is left.
    stream.getAudioTracks()[0].addEventListener('ended', async () => {
      if (this.stopped) return;
      try { this.useMic(await openMic()); } catch { this.levels.mic = null; this.emit('mic-lost'); }
    });
  }

  track(name, stream) {
    const sound = new MediaStream(stream.getAudioTracks());
    const analyser = new AnalyserNode(this.audio, { fftSize: 1024 });
    this.audio.createMediaStreamSource(sound).connect(analyser);
    this.levels[name] = analyser;

    const part = `${name}-${Math.round(this.seconds * 1000)}`;
    let n = 0;
    const recorder = new MediaRecorder(sound, { mimeType: FORMAT, audioBitsPerSecond: 32000 });
    recorder.addEventListener('dataavailable', e => {
      if (!e.data.size) return;
      this.queue.push({ url: `/api/meetings/${this.id}/audio/${part}/${n++}`, data: e.data });
      this.send();
    });
    recorder.finished = new Promise(done => recorder.addEventListener('stop', done, { once: true }));
    recorder.start(PIECE_MS);
    this.recorders.add(recorder);
  }

  /** The loudness of a track, 0 to 1, or null when there is no such track. */
  level(name) {
    const a = this.levels[name];
    if (!a) return null;
    const data = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(data);
    return Math.min(1, Math.sqrt(data.reduce((s, x) => s + x * x, 0) / data.length) * 5);
  }

  send() {
    this.sending ??= (async () => {
      let wait = 1000;
      while (this.queue.length) {
        const { url, data } = this.queue[0];
        try {
          const r = await fetch(url, { method: 'PUT', body: data, headers: { 'X-App': 'meeting-notes' }, redirect: 'manual' });
          if (r.ok) { this.queue.shift(); wait = 1000; this.emit('online'); continue; }
          // The server refuses this piece for good. Trying again cannot help.
          if ([404, 409, 413].includes(r.status)) { this.queue.shift(); this.emit('refused'); continue; }
        } catch { /* no network: try again below */ }
        this.emit('offline');
        await new Promise(done => setTimeout(done, wait));
        wait = Math.min(wait * 2, 15_000);
      }
    })().finally(() => { this.sending = null; });
    return this.sending;
  }

  /** Stop the recording and wait until each piece is on the server. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.limit);
    const seconds = this.seconds;
    for (const r of this.recorders) if (r.state !== 'inactive') r.stop();
    await Promise.all([...this.recorders].map(r => r.finished));
    for (const s of [this.meeting, this.mic]) s?.getTracks().forEach(t => t.stop());
    this.audio.close();
    while (this.queue.length) await this.send();
    return seconds;
  }
}
