"""Speech to text for the Meeting Notes website.

Reads jobs from the bucket, writes a transcript for each one, deletes the sound and stops the server when no job
is left. The sound has two tracks: `mic` is the person who records, `tab` is everybody else.

  jobs/<user>/<meeting>.json                                  the job: {"duration": seconds}
  claims/<user>/<meeting>.json                                which server works on it, renewed each minute
  audio/<user>/<meeting>/<track>-<start ms>/<n>.webm          the sound, in pieces
  meetings/<user>/<meeting>/transcript.json                   the result

Run without a bucket: worker.py --files mic.webm tab.webm
"""
import difflib
import io
import json
import os
import re
import sys
import threading
import time
import traceback
import uuid
from collections import defaultdict

MODEL = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
IDLE_SECONDS = int(os.environ.get("IDLE_SECONDS", "180"))
CLAIM_SECONDS = 300
MAX_TRIES = 3
ME = uuid.uuid4().hex
WHO = {"mic": "You", "tab": "Others"}


def load_model():
    from faster_whisper import WhisperModel

    return WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=os.cpu_count())


def transcribe(model, source, who, offset=0.0):
    """Segments of one piece of sound. The language is found again for each part, so people can mix languages."""
    segments, info = model.transcribe(
        source, beam_size=2, vad_filter=True, vad_parameters={"min_silence_duration_ms": 700},
        condition_on_previous_text=False, multilingual=True, hallucination_silence_threshold=2.0, word_timestamps=True)
    out = []
    for s in segments:
        text = s.text.strip()
        if text and not (s.no_speech_prob > 0.8 and s.avg_logprob < -1):
            out.append({"start": round(s.start + offset, 1), "end": round(s.end + offset, 1), "who": who, "text": text})
    return out, info.duration


def words(text):
    return re.findall(r"\w+", text.lower())


def drop_echo(segments):
    """Without headphones the microphone also hears the others. Remove those copies from the `You` track."""
    others = [s for s in segments if s["who"] == "Others"]

    def is_echo(s):
        near = [w for o in others if o["end"] > s["start"] - 2 and o["start"] < s["end"] + 2 for w in words(o["text"])]
        mine = words(s["text"])
        if len(mine) < 3 or not near:
            return False
        same = sum(b.size for b in difflib.SequenceMatcher(None, mine, near, autojunk=False).get_matching_blocks())
        return same / len(mine) >= 0.75

    return [s for s in segments if s["who"] == "Others" or not is_echo(s)]


def merge(segments):
    segments = sorted(drop_echo(segments), key=lambda s: s["start"])
    out = []
    for s in segments:
        if out and out[-1]["who"] == s["who"] and s["start"] - out[-1]["end"] < 1.5 and len(out[-1]["text"]) < 400:
            out[-1]["end"], out[-1]["text"] = s["end"], f"{out[-1]['text']} {s['text']}"
        else:
            out.append(dict(s))
    return out


class Bucket:
    def __init__(self, name):
        import boto3

        self.name, self.s3 = name, boto3.client("s3")

    def keys(self, prefix):
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.name, Prefix=prefix):
            for o in page.get("Contents", []):
                yield o["Key"]

    def get(self, key):
        return self.s3.get_object(Bucket=self.name, Key=key)["Body"].read()

    def get_json(self, key):
        try:
            return json.loads(self.get(key))
        except self.s3.exceptions.NoSuchKey:
            return None

    def put_json(self, key, value, **extra):
        self.s3.put_object(Bucket=self.name, Key=key, Body=json.dumps(value, ensure_ascii=False).encode(), ContentType="application/json", ServerSideEncryption="AES256", **extra)

    def delete(self, keys):
        keys = list(keys)
        for i in range(0, len(keys), 1000):
            r = self.s3.delete_objects(Bucket=self.name, Delete={"Objects": [{"Key": k} for k in keys[i:i + 1000]], "Quiet": True})
            if r.get("Errors"):
                raise RuntimeError(f"{len(r['Errors'])} objects were not deleted")


def claim(bucket, key):
    """True when this server owns the job. A claim that was not renewed belongs to a server that is gone."""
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


def work(bucket, model, name):
    job_key, claim_key, base = f"jobs/{name}.json", f"claims/{name}.json", f"meetings/{name}"
    tries = claim(bucket, claim_key)
    if not tries:
        return False
    if bucket.get_json(job_key) is None:  # another server finished it a moment ago
        bucket.delete([claim_key])
        return False
    done = threading.Event()

    def renew():
        while not done.wait(60):
            bucket.put_json(claim_key, {"by": ME, "at": time.time(), "tries": tries})

    threading.Thread(target=renew, daemon=True).start()
    started = time.time()
    try:
        parts = defaultdict(list)
        for key in bucket.keys(f"audio/{name}/"):
            parts[key.split("/")[-2]].append(key)
        segments, seconds = [], 0.0
        for part, keys in sorted(parts.items()):
            track, start_ms = part.rsplit("-", 1)
            sound = io.BytesIO(b"".join(bucket.get(k) for k in sorted(keys)))
            found, duration = transcribe(model, sound, WHO[track], int(start_ms) / 1000)
            segments += found
            seconds = max(seconds, int(start_ms) / 1000 + duration)
        result = {"segments": merge(segments), "duration": round(seconds), "work_seconds": round(time.time() - started)}
    except Exception as e:  # noqa: BLE001 - a bad recording must not stop the other jobs
        traceback.print_exc()
        if tries < MAX_TRIES:
            done.set()
            bucket.put_json(claim_key, {"by": ME, "at": 0, "tries": tries})
            return True
        result = {"error": f"The sound could not be read ({type(e).__name__}).", "segments": [], "duration": 0}
    done.set()
    if bucket.get_json(job_key) is None:  # the person deleted the meeting
        bucket.delete([claim_key])
        return True
    bucket.put_json(f"{base}/transcript.json", result)
    if "error" not in result:
        bucket.delete(bucket.keys(f"audio/{name}/"))
    bucket.delete([job_key, claim_key])
    print("done", {k: v for k, v in result.items() if k != "segments"}, flush=True)
    return True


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
        model = load_model()
        started = time.time()
        found = []
        for path, who in zip(sys.argv[sys.argv.index("--files") + 1:], ("You", "Others")):
            found += transcribe(model, path, who)[0]
        print(json.dumps({"segments": merge(found), "work_seconds": round(time.time() - started, 1)}, ensure_ascii=False, indent=1))
        return
    try:
        serve(Bucket(os.environ["BUCKET"]), load_model())
    finally:
        stop_server()


def serve(bucket, model):
    print("ready", MODEL, flush=True)
    last = time.time()
    while time.time() - last < IDLE_SECONDS:
        for key in list(bucket.keys("jobs/")):
            if work(bucket, model, key.removeprefix("jobs/").removesuffix(".json")):
                last = time.time()
        time.sleep(5)


if __name__ == "__main__":
    main()
