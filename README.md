# Meeting Notes

A Mac app that records your meetings, writes the transcript and makes a summary.
Recording and transcription run on your Mac.

## Install

You need a Mac with Apple Silicon (M1 or newer) and macOS 14.2 or newer.

1. [Download the installer](https://github.com/AliProgrammin/meeting-notes/releases/latest/download/Meeting-Notes-mac.dmg).
2. Open the file and drag **Meeting Notes** to **Applications**.
3. Open **Meeting Notes**. macOS blocks it the first time, because the app is not registered with Apple. Click **Done**.
4. Open **System Settings > Privacy & Security**, scroll down and click **Open Anyway**. You do this one time for each version.
5. Allow the microphone and system audio when the app asks. The app then downloads its AI models, so stay online.

## Use

Start a recording before the meeting and stop it at the end. Then create the summary.
It works with Zoom, Teams, Google Meet and in-person meetings.

Tell the other people that you record, and get their consent.

## Privacy

- Audio and transcripts stay on your Mac.
- Summaries use a local model by default. If you select a cloud provider, the app sends it the transcript text.
- The app sends no usage analytics.

## Update

The app does not update itself. Download the new version from
[Releases](https://github.com/AliProgrammin/meeting-notes/releases) and replace the old app. Your meetings stay.

## Build

See [docs/BUILDING.md](docs/BUILDING.md). On a Mac, run `./build-gpu.sh` in `frontend/`.

## Credits

Based on [Meetily Community Edition](https://github.com/Zackriya-Solutions/meetily) by Zackriya Solutions,
under the [MIT License](LICENSE.md). This is an independent version. Zackriya Solutions does not support it.

The app includes [FFmpeg](https://ffmpeg.org) to process audio.
