# Meeting Notes

Records your meetings, writes the transcript and makes a summary.
Use the **app** for Windows, Mac and Linux, which works on your own computer, or the **website**, which needs no installation.

## Install

### Let your AI assistant do it

Give this sentence to Claude Code, Codex, Cursor or another assistant that can run commands on your computer:

> Install Meeting Notes on this computer. Follow https://github.com/AliProgrammin/meeting-notes/blob/main/AGENTS.md

It looks at your computer, selects the AI models that fit it and installs everything. It downloads 2 to 4 GB.

### Do it yourself

You need 8 GB of memory (16 GB is better) and 8 GB of free disk.

| Your computer | Download |
| --- | --- |
| Windows 10 or 11, Intel or AMD | [Meeting-Notes-windows.exe](https://github.com/AliProgrammin/meeting-notes/releases/latest/download/Meeting-Notes-windows.exe) |
| Mac with Apple chip (M1 or newer), macOS 14.2 or newer | [Meeting-Notes-mac.dmg](https://github.com/AliProgrammin/meeting-notes/releases/latest/download/Meeting-Notes-mac.dmg) |
| Ubuntu 22.04, Debian 12 or newer | [Meeting-Notes-linux.deb](https://github.com/AliProgrammin/meeting-notes/releases/latest/download/Meeting-Notes-linux.deb) |
| Other Linux (Intel or AMD) | [Meeting-Notes-linux.AppImage](https://github.com/AliProgrammin/meeting-notes/releases/latest/download/Meeting-Notes-linux.AppImage) |

The app has no paid certificate, so your computer warns you one time for each version:

- **Windows:** click **More info**, then **Run anyway**. If there is no such button, your company blocks it: use the website.
- **Mac:** drag the app to **Applications** and open it. Click **Done** in the warning. Then open **System Settings > Privacy & Security**, scroll down and click **Open Anyway**.
- **Linux:** run `sudo apt install ./Meeting-Notes-linux.deb`. For the AppImage, run `chmod +x` on the file and open it. If it names `libfuse`, start it with `--appimage-extract-and-run`.

Allow the microphone (on a Mac also system audio) when the app asks. The app then downloads its AI models, so stay online.

## Use

Start a recording before the meeting and stop it at the end. Then create the summary.
It works with Zoom, Teams, Google Meet and in-person meetings. No robot joins the meeting.

**Tell the other people that you record, and get their consent.**

For meetings in Arabic, open **Settings > Transcription** and select **Local Whisper** with a multilingual model.

## Website

The website is for people who cannot install the app. Ask the person who sent you here for its address.

1. Open Google Meet, Teams or Zoom in Chrome, Edge or Brave, and join.
2. Open the website in another tab, click **Record an online meeting** and pick the tab of the meeting. Leave **Also share tab audio** on.
3. The text comes while people talk. You can type your own notes beside it.
4. Click **End and write notes**. The summary, tasks and decisions are ready some seconds later, in English or Arabic. You can also ask questions about the meeting.

For people in one room, click **Record this room**.

The Teams app does not run in a tab: choose **Continue on this browser** when you open the meeting link.

The code is in [web/](web/). To run your own, see [AGENTS.md](AGENTS.md#website).

## Privacy

| | App | Website |
| --- | --- | --- |
| Sound | Stays on your computer | Goes to the server of the team, and is deleted when the transcript is ready. If your tab closes or loses its connection, your browser and the server keep it for some days, so that nothing is lost. |
| Transcript and summary | Stay on your computer. If you select a cloud provider for summaries, it gets the text. | Stay on the server until you delete them. An AI service gets the text to write the summary. |
| Who can see a meeting | You | You, and the people who manage the server |
| Usage analytics | None | None |

## Update

The app does not update itself. Install the new version from [Releases](https://github.com/AliProgrammin/meeting-notes/releases) over the old one. Your meetings stay.

## Build

See [docs/BUILDING.md](docs/BUILDING.md). On a Mac, run `./build-gpu.sh` in `frontend/`. The scripts for the published Windows and Linux files are in [scripts/release/](scripts/release/).

## Credits

Based on [Meetily Community Edition](https://github.com/Zackriya-Solutions/meetily) by Zackriya Solutions,
under the [MIT License](LICENSE.md). This is an independent version. Zackriya Solutions does not support it.

The app includes [FFmpeg](https://ffmpeg.org) to process audio.
