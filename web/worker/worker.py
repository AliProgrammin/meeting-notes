"""Live speech to text for the Meeting Notes website.

The page sends the sound in pieces of some seconds while people talk. This server reads the pieces, writes the text
some seconds later, and finishes the transcript a moment after the end of the meeting. Then it deletes the sound.
The sound has two tracks: `mic` is the person who records, `tab` is everybody else.

  warm/now                                                    somebody opened the page: be ready
  jobs/<user>/<meeting>.json                                  the job: {"finished": false}, true after the end
  claims/<user>/<meeting>.json                                which server works on it, renewed all the time
  audio/<user>/<meeting>/<track>-<start ms>/<n>.webm          the sound, in pieces
  meetings/<user>/<meeting>/live.json                         the text until now, and a draft of the last words.
                                                              Another server can go on from it.
  meetings/<user>/<meeting>/transcript.json                   the full text, after the end

Run without a bucket: worker.py --files mic.webm tab.webm
"""
import difflib
import io
import json
import os
import queue
import re
import signal
import sys
import threading
import time
import traceback
import uuid

import numpy as np

MODEL = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
# More threads than this make the cores wait for each other, and the text takes 10 times longer.
THREADS = min(8, max(1, os.cpu_count() - 1))
MAX_JOBS = int(os.environ.get("MAX_JOBS", "3"))
IDLE_SECONDS = 240
CLAIM_SECONDS = 45  # a claim that is older belongs to a server that is gone
STALL_SECONDS = 150  # a recording that sends nothing for this time gives its place away. New sound starts it again.
MAX_TRIES = 3
ME = uuid.uuid4().hex
WHO = {"mic": "You", "tab": "Others"}
RATE = 16000
LONGEST = 28.0  # seconds in one step. The model reads at most 30.
PATIENCE = 8.0  # cut a person who talks without a pause after this time
DRAFT_EVERY = 2.0  # seconds of new sound before the unfinished words are read again
EXPECTED = ("ar", "en")  # the languages of the team. Another language needs a clear voice.


# ---------------------------------------------------------------- the model

# Whisper says these on noise or silence, because it learned from videos.
INVENTED = re.compile(r"^\W*(thank(s| you)( so much| very much)?( for (watching|listening))?|you|bye|please subscribe.*|subtitles? by.*|"
                      r"ترجمة نانسي.*|اشتركوا في القناة.*|شكرا (لكم )?على المشاهدة.*|موسيقى)\W*$", re.I)


class Speech:
    def __init__(self):
        from faster_whisper import WhisperModel
        from faster_whisper.audio import pad_or_trim
        from faster_whisper.tokenizer import Tokenizer
        from faster_whisper.transcribe import get_suppressed_tokens
        from faster_whisper.vad import VadOptions, get_speech_timestamps

        self.whisper = WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=THREADS)
        self.pad = pad_or_trim
        self.tokenizer = lambda lang: Tokenizer(self.whisper.hf_tokenizer, True, task="transcribe", language=lang)
        self.suppressed = get_suppressed_tokens(self.tokenizer("en"), [-1])
        options = VadOptions(min_silence_duration_ms=350, speech_pad_ms=160)
        self.voices = lambda sound: [(s["start"] / RATE, s["end"] / RATE) for s in get_speech_timestamps(sound, options)]
        self.text(np.zeros(RATE, dtype=np.float32))  # the first call is slow

    def text(self, sound):
        """The text of at most 30 seconds. One pass of the model finds the language and the words."""
        # The model reads 30 seconds, but it needs only the sound and some silence after it. This is 2 to 3 times faster.
        frames = min(3000, int(len(sound) / RATE + 8) * 100)
        seen = self.whisper.encode(self.pad(self.whisper.feature_extractor(sound), frames))
        found = [(token[2:-2], p) for token, p in self.whisper.model.detect_language(seen)[0]]
        language, sure = found[0]
        if language not in EXPECTED and sure < 0.85:
            language = next(name for name, _ in found if name in EXPECTED)
        tokenizer = self.tokenizer(language)
        prompt = self.whisper.get_prompt(tokenizer, [], without_timestamps=True)
        seconds = len(sound) / RATE
        for temperature in (0.0, 0.4):
            how = {"beam_size": 2} if temperature == 0 else {"beam_size": 1, "sampling_topk": 0, "sampling_temperature": temperature}
            r = self.whisper.model.generate(seen, [prompt], return_scores=True, return_no_speech_prob=True, max_length=448,
                                            suppress_tokens=self.suppressed, repetition_penalty=1.0, **how)[0]
            text = tokenizer.decode([t for t in r.sequences_ids[0] if t < tokenizer.eot]).strip()
            if not loops(text) and len(text) < 40 * seconds + 40:
                break
        else:
            return ""
        if r.no_speech_prob > 0.7 and r.scores[0] < -0.9:
            return ""
        return "" if INVENTED.match(text) and (seconds < 4 or r.no_speech_prob > 0.3) else text


def loops(text):
    """True when the model says the same words again and again."""
    w = words(text)
    return len(w) > 14 and len(set(zip(w, w[1:], w[2:]))) < len(w) * 0.4


def words(text):
    return re.findall(r"\w+", text.lower())


# ---------------------------------------------------------------- the sound

class Pipe:
    """A file that grows. A read waits until there is more."""

    def __init__(self):
        self.pieces, self.rest = queue.Queue(), b""

    def write(self, data):
        self.pieces.put(data)

    def close(self):
        self.pieces.put(None)

    def read(self, n=-1):
        if not self.rest:
            piece = self.pieces.get()
            if piece is None:
                self.pieces.put(None)
                return b""
            self.rest = piece
        n = len(self.rest) if n < 0 else n
        out, self.rest = self.rest[:n], self.rest[n:]
        return out


class Part:
    """One continuous recording of one track. A new headset or a new tab starts a new part."""

    def __init__(self, name, done=0.0):
        self.name = name
        self.track, ms = name.rsplit("-", 1)
        self.offset = int(ms) / 1000
        self.pipe, self.next = Pipe(), 0
        self.lock, self.sound = threading.Lock(), []
        self.done = done  # seconds of this part that need no more work
        self.start = done  # the time of the first sample that is kept
        self.length = 0.0  # seconds of sound that arrived
        self.voice = None  # the time when the words that wait began
        self.draft, self.drafted = None, 0.0
        self.fed = time.time()
        self.closed = self.ended = False
        threading.Thread(target=self.decode, daemon=True).start()

    def decode(self):
        import av

        skip = int(self.start * RATE)
        total = 0
        try:
            with av.open(self.pipe, format="matroska", metadata_errors="ignore") as f:
                resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
                for frame in f.decode(audio=0):
                    for out in resampler.resample(frame):
                        x = out.to_ndarray().reshape(-1)
                        total += len(x)
                        keep = x[max(0, len(x) - max(0, total - skip)):]
                        with self.lock:
                            self.length = total / RATE
                            if len(keep):
                                self.sound.append(keep.astype(np.float32) / 32768)
        except Exception as e:  # noqa: BLE001 - keep what could be read
            if total or not isinstance(e, EOFError):
                print("sound", self.name, type(e).__name__, e, flush=True)
        self.ended = True

    def feed(self, data):
        self.pipe.write(data)
        self.next, self.fed = self.next + 1, time.time()

    def close(self):
        if not self.closed:
            self.closed = True
            self.pipe.close()

    def waiting(self):
        with self.lock:
            self.sound = [np.concatenate(self.sound)] if self.sound else []
            return self.sound[0] if self.sound else np.zeros(0, dtype=np.float32)

    def advance(self, seconds):
        """Forget the sound until this time of the part."""
        with self.lock:
            n = int((seconds - self.start) * RATE)
            if n > 0 and self.sound:
                sound = np.concatenate(self.sound)
                n = min(n, len(sound))
                self.sound = [sound[n:]]
                self.start += n / RATE
            self.done = max(self.done, seconds)
        self.voice = self.draft = None

    def cut(self, voices):
        """The next (start, end) to write as text, in seconds of this part. None when it is better to wait."""
        whole = self.waiting()
        sound = whole[:40 * RATE]  # after a lost network there can be much more
        seconds, last = len(sound) / RATE, self.ended and len(sound) == len(whole)
        if not last and seconds < 1.0:
            return None
        found = voices(sound) if seconds > 0.1 else []
        if not found:
            self.advance(self.length if last else max(self.done, self.start + seconds - 0.6))
            return None
        first = found[0][0]
        self.voice = self.start + first
        if first > 1.5:  # silence before the voice needs no memory
            self.done = max(self.done, self.start + first - 0.3)
        ended = [end for _, end in found if last or end < seconds - 0.45]
        fits = [end for end in ended if end - first <= LONGEST]
        if fits:
            end = fits[-1]
            quiet = seconds - end
            if last or end - first >= 3 or quiet >= 1.1 or len(fits) < len(ended):
                return self.start + first, self.start + end
        if seconds - first < (LONGEST if last else PATIENCE):
            return (self.start + first, self.start + seconds) if last else None
        # Nobody takes a breath: cut at the most quiet moment near the end.
        to = min(seconds, first + LONGEST)
        a, b = int((to - 4) * RATE), int(to * RATE)
        frames = sound[a:b][: (b - a) // 800 * 800].reshape(-1, 800)
        end = (a + (int(np.argmin((frames ** 2).mean(axis=1))) + 0.5) * 800) / RATE
        return self.start + first, self.start + end

    def slice(self, start, end):
        sound = self.waiting()
        return sound[max(0, int((start - self.start) * RATE)):int((end - self.start) * RATE)]


# ---------------------------------------------------------------- the text

def is_echo(mine, others):
    """Without headphones the microphone also hears the others."""
    near = [w for o in others if o["end"] > mine["start"] - 2.5 and o["start"] < mine["end"] + 2.5 for w in words(o["text"])]
    said = words(mine["text"])
    if len(said) < 3 or not near:
        return False
    same = sum(b.size for b in difflib.SequenceMatcher(None, said, near, autojunk=False).get_matching_blocks())
    return same / len(said) >= 0.7


class Transcript:
    """Lines in the order of time. A line that is out can only grow at its end, so the page can add to what it shows."""

    def __init__(self, lines=()):
        self.lines, self.waiting = list(lines), []

    def add(self, line):
        self.waiting.append(line)

    def release(self, until):
        """Put out each line that ended before this time, when both tracks were read until there."""
        out = sorted((s for s in self.waiting if s["end"] <= until), key=lambda s: (s["start"], s["who"]))
        self.waiting = [s for s in self.waiting if s["end"] > until]
        others = [s for s in out + self.waiting + self.lines[-12:] if s["who"] == "Others"]
        changed = False
        for s in out:
            if s["who"] == "You" and is_echo(s, others):
                continue
            last = self.lines[-1] if self.lines else None
            if last and last["who"] == s["who"] and s["start"] - last["end"] < 1.6 and len(last["text"]) < 320:
                last["end"], last["text"] = s["end"], f"{last['text']} {s['text']}"
            else:
                self.lines.append(dict(s))
            changed = True
        return changed


class Meeting:
    """The parts of one recording, and its text."""

    def __init__(self, saved=None):
        saved = saved or {}
        self.parts, self.upto = {}, dict(saved.get("upto", {}))
        self.text = Transcript(saved.get("segments", ()))
        self.text.waiting = list(saved.get("waiting", ()))
        self.finished = False
        self.lock = threading.Lock()

    def part(self, name):
        with self.lock:
            if name not in self.parts:
                # An older part of the same track is over.
                for p in self.parts.values():
                    if p.track == name.rsplit("-", 1)[0]:
                        p.close()
                self.parts[name] = Part(name, self.upto.get(name, 0.0))
            return self.parts[name]

    def step(self, speech):
        """Do at most one piece of work for each part. True when something changed."""
        worked = False
        with self.lock:
            parts = list(self.parts.values())
        for p in sorted(parts, key=lambda p: p.offset + p.done):
            cut = p.cut(speech.voices)
            if cut:
                # The draft has these words already when only silence came after it.
                ready = p.draft and abs(p.voice - cut[0]) < 0.1 and cut[1] <= p.drafted + 0.1
                text = p.draft["text"] if ready else speech.text(p.slice(*cut))
                if text:
                    self.text.add({"start": round(p.offset + cut[0], 1), "end": round(p.offset + cut[1], 1), "who": WHO[p.track], "text": text})
                p.advance(cut[1])
                worked = True
            self.upto[p.name] = round(p.done, 2)
        return self.text.release(self.read_until(parts)) or worked

    def sketch(self, speech):
        """Read words that are not finished yet, so that the page shows them early. They come again as real lines."""
        with self.lock:
            parts = [p for p in self.parts.values() if p.voice is not None and not p.ended and p.length - max(p.voice, p.drafted) >= DRAFT_EVERY]
        if not parts:
            return False
        p = min(parts, key=lambda p: p.drafted)
        start, p.drafted = p.voice, p.length
        text = speech.text(p.slice(start, p.drafted))
        p.draft = text and {"start": round(p.offset + start, 1), "end": round(p.offset + p.drafted, 1), "who": WHO[p.track], "text": text}
        return True

    def read_until(self, parts):
        """Every track was read until this time. A track that stopped sending does not hold the other one."""
        active = [p for p in parts if not (p.ended and p.done >= p.length - 0.2) and (p.length - p.done > 0.2 or time.time() - p.fed < 12)]
        return min((p.offset + p.done for p in active), default=float("inf"))

    def complete(self):
        return self.finished and all(p.ended and p.done >= p.length - 0.2 for p in self.parts.values())

    def seconds(self):
        return max((p.offset + p.length for p in self.parts.values()), default=0.0)

    def state(self):
        with self.lock:
            soon = sorted([*self.text.waiting, *(p.draft for p in self.parts.values() if p.draft)], key=lambda s: s["start"])
        others = [s for s in [*self.text.lines[-12:], *soon] if s["who"] == "Others"]
        draft = [s for s in soon if s["who"] == "Others" or not is_echo(s, others)]
        return {"segments": self.text.lines, "waiting": self.text.waiting, "draft": draft, "upto": self.upto}


# ---------------------------------------------------------------- the bucket

class Bucket:
    def __init__(self, name):
        import boto3
        from botocore.config import Config

        self.name, self.s3 = name, boto3.client("s3", config=Config(max_pool_connections=30, retries={"mode": "standard", "max_attempts": 5}))

    def pages(self, prefix, **extra):
        return self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.name, Prefix=prefix, **extra)

    def keys(self, prefix):
        return [o["Key"] for page in self.pages(prefix) for o in page.get("Contents", [])]

    def folders(self, prefix):
        return [p["Prefix"][len(prefix):-1] for page in self.pages(prefix, Delimiter="/") for p in page.get("CommonPrefixes", [])]

    def get(self, key):
        try:
            return self.s3.get_object(Bucket=self.name, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None

    def get_json(self, key):
        data = self.get(key)
        return None if data is None else json.loads(data)

    def age(self, key):
        """Seconds since the last write, or None."""
        found = self.s3.list_objects_v2(Bucket=self.name, Prefix=key, MaxKeys=1).get("Contents")
        return time.time() - found[0]["LastModified"].timestamp() if found else None

    def put_json(self, key, value, **extra):
        self.s3.put_object(Bucket=self.name, Key=key, Body=json.dumps(value, ensure_ascii=False).encode(), ContentType="application/json", ServerSideEncryption="AES256", **extra)

    def delete(self, keys):
        keys = list(keys)
        for i in range(0, len(keys), 1000):
            r = self.s3.delete_objects(Bucket=self.name, Delete={"Objects": [{"Key": k} for k in keys[i:i + 1000]], "Quiet": True})
            if r.get("Errors"):
                raise RuntimeError(f"{len(r['Errors'])} objects were not deleted")


class Job:
    """One recording that this server works on. A thread brings the sound, the main thread writes the text."""

    def __init__(self, bucket, name, tries):
        self.bucket, self.name, self.tries = bucket, name, tries
        self.base, self.job_key, self.claim_key = f"meetings/{name}", f"jobs/{name}.json", f"claims/{name}.json"
        self.meeting = Meeting(bucket.get_json(f"{self.base}/live.json"))
        self.gone = self.over = self.lost = False
        self.saved, self.wrote = None, 0.0
        self.news = time.time()
        self.thread = threading.Thread(target=self.bring, daemon=True)
        self.thread.start()

    def bring(self):
        looked = self.claimed = time.time()
        first = True
        while not self.over:
            try:
                job = self.bucket.get_json(self.job_key)
                if job is None:
                    self.gone = True  # the person deleted the meeting
                    return
                if first or time.time() - looked > 4 or job.get("finished", True):
                    looked, first = time.time(), False
                    for name in sorted(self.bucket.folders(f"audio/{self.name}/"), key=lambda n: int(n.rsplit("-", 1)[1])):
                        self.meeting.part(name)
                for p in list(self.meeting.parts.values()):
                    while (data := self.bucket.get(f"audio/{self.name}/{p.name}/{p.next:06d}.webm")) is not None:
                        p.feed(data)
                        self.news = time.time()
                        if not self.hold():
                            return
                if job.get("finished", True):  # all pieces were there before the page said so
                    for p in list(self.meeting.parts.values()):
                        p.close()
                    self.meeting.finished = True
                    self.news = time.time()
                if not self.hold():
                    return
            except Exception:  # noqa: BLE001 - the network can fail for a moment
                traceback.print_exc()
                time.sleep(2)
            time.sleep(0.25 if self.meeting.finished else 0.5)

    def hold(self):
        """Say again that this server owns the recording. False when another one took it."""
        if time.time() - self.claimed > CLAIM_SECONDS / 3:
            if (self.bucket.get_json(self.claim_key) or {}).get("by", ME) != ME:
                self.over = self.lost = True
                print("lost", self.name[-8:], flush=True)
                return False
            self.bucket.put_json(self.claim_key, {"by": ME, "at": time.time(), "tries": self.tries})
            self.claimed = time.time()
        return True

    def step(self, speech):
        """True while there is work."""
        worked = self.meeting.step(speech)
        if self.lost:
            return False
        if self.meeting.complete():
            self.finish()
        elif not self.meeting.finished and time.time() - self.news > STALL_SECONDS:
            self.save()
            self.leave(delete_job=True)
        elif worked and time.time() - self.wrote > 1:
            self.save()
        return worked

    def sketch(self, speech):
        if self.meeting.finished or not self.meeting.sketch(speech):
            return False
        self.save()
        return True

    def save(self):
        state = json.dumps(self.meeting.state(), ensure_ascii=False)
        if state != self.saved and not self.gone and not self.lost:
            self.bucket.put_json(f"{self.base}/live.json", self.meeting.state())
            self.saved, self.wrote = state, time.time()

    def finish(self):
        self.over = True
        self.thread.join(20)
        job = self.bucket.get_json(self.job_key)
        if self.gone or job is None:
            self.bucket.delete(self.bucket.keys(f"audio/{self.name}/") + [f"{self.base}/live.json"])  # the person deleted it
        else:
            self.bucket.put_json(f"{self.base}/transcript.json", {"segments": self.meeting.text.lines, "duration": round(self.meeting.seconds())})
            # A recording that was cut off can still get the rest of its sound. The website deletes this sound later.
            self.bucket.delete(([] if job.get("keep") else self.bucket.keys(f"audio/{self.name}/")) + [f"{self.base}/live.json"])
        self.bucket.delete([self.job_key, self.claim_key])
        print("done", self.name[-8:], round(self.meeting.seconds()), "s", flush=True)

    def leave(self, delete_job=False):
        self.over = True
        self.thread.join(20)
        if self.lost:
            return
        self.bucket.delete([self.claim_key] + ([self.job_key] if delete_job else []))

    def fail(self, error):
        """A recording that breaks the program must not stop the others. Try again, then give up."""
        self.over = True
        print("failed", self.name[-8:], self.tries, type(error).__name__, flush=True)
        if self.tries < MAX_TRIES:
            self.bucket.put_json(self.claim_key, {"by": ME, "at": 0, "tries": self.tries})
            return
        self.bucket.put_json(f"{self.base}/transcript.json", {**self.meeting.state(), "duration": round(self.meeting.seconds()),
                                                               "error": "The sound of this recording could not be read. Please record again, and check that the wave moves when people talk."})
        self.bucket.delete([self.job_key, self.claim_key])


def claim(bucket, key):
    """The number of this try when this server owns the job, or None."""
    from botocore.exceptions import ClientError

    old = bucket.get_json(key)
    if old and time.time() - old["at"] < CLAIM_SECONDS:
        return None
    tries = (old or {}).get("tries", 0) + 1
    if old:
        bucket.delete([key])
    try:
        bucket.put_json(key, {"by": ME, "at": time.time(), "tries": tries}, IfNoneMatch="*")
    except ClientError as e:
        if e.response["ResponseMetadata"]["HTTPStatusCode"] in (409, 412):
            return None
        raise
    return tries


def serve(bucket, speech):
    print("ready", MODEL, flush=True)
    jobs, busy, looked = {}, time.time(), 0.0
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # AWS takes the server back: another one goes on
    try:
        while time.time() - busy < IDLE_SECONDS:
            if time.time() - looked > 1.2:
                looked = time.time()
                for key in bucket.keys("jobs/"):
                    name = key.removeprefix("jobs/").removesuffix(".json")
                    if name not in jobs and len(jobs) < MAX_JOBS and (tries := claim(bucket, f"claims/{name}.json")):
                        jobs[name] = Job(bucket, name, tries)
                bucket.put_json("warm/ready", {"at": time.time(), "jobs": len(jobs)})
                if (age := bucket.age("warm/now")) is not None and age < 60:
                    busy = time.time()
            worked = False
            for name, job in list(jobs.items()):
                busy = time.time()
                try:
                    worked |= job.step(speech)
                except Exception as e:  # noqa: BLE001
                    traceback.print_exc()
                    job.fail(e)
                if job.gone and not job.over:
                    job.finish()
                if job.over:
                    del jobs[name]
            if not worked and not any(job.sketch(speech) for job in list(jobs.values())):
                time.sleep(0.15)
    finally:
        for job in jobs.values():
            job.save()
            job.leave()
        bucket.delete(["warm/ready"])


def stop_server():
    """Leave the group, so that it does not start a new server in place of this one."""
    import boto3
    import urllib.request

    base = "http://169.254.169.254/latest"
    token = urllib.request.urlopen(urllib.request.Request(f"{base}/api/token", method="PUT", headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"}), timeout=5).read().decode()
    me = urllib.request.urlopen(urllib.request.Request(f"{base}/meta-data/instance-id", headers={"X-aws-ec2-metadata-token": token}), timeout=5).read().decode()
    boto3.client("autoscaling").terminate_instance_in_auto_scaling_group(InstanceId=me, ShouldDecrementDesiredCapacity=True)


def main():
    if "--files" in sys.argv:
        speech, m, started = Speech(), Meeting(), None
        for path, track in zip(sys.argv[sys.argv.index("--files") + 1:], ("mic-0", "tab-0")):
            p = m.part(track)
            with open(path, "rb") as f:
                while piece := f.read(20_000):
                    p.feed(piece)
            p.close()
        m.finished, started = True, time.time()
        time.sleep(1)
        while not m.complete():
            m.step(speech)
        print(json.dumps({"segments": m.text.lines, "seconds": m.seconds(), "work": round(time.time() - started, 1)}, ensure_ascii=False, indent=1))
        return
    serve(Bucket(os.environ["BUCKET"]), Speech())
    stop_server()  # after an error, the start script runs this program again


if __name__ == "__main__":
    main()
