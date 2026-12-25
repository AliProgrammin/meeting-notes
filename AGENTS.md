# Agent Guide for Meeting Notes

**Does your user want to use the app? Follow [Install the app for a person](#install-the-app-for-a-person) and ignore the rest.**
The other sections are for work on the code.

## Install the app for a person

You need no clone and no build. The scripts look at the computer, select the models that fit it, install the published app and download the models. They check each download. You can run them again: they keep what is there and continue a stopped download.

1. Ask one question: do the meetings have Arabic in them? If yes, add `--language ar` (Windows: `-Language ar`) to both commands below.
2. Download the script, and look at the computer. This changes nothing.

   Mac or Linux:

   ```sh
   curl -fsSL -o /tmp/meeting-notes-install.sh https://raw.githubusercontent.com/AliProgrammin/meeting-notes/main/install/install.sh
   bash /tmp/meeting-notes-install.sh --check
   ```

   Windows, in PowerShell as the normal user (not as administrator):

   ```powershell
   Invoke-WebRequest https://raw.githubusercontent.com/AliProgrammin/meeting-notes/main/install/install.ps1 -OutFile "$env:TEMP\meeting-notes-install.ps1" -UseBasicParsing
   powershell -ExecutionPolicy Bypass -File "$env:TEMP\meeting-notes-install.ps1" -Check
   ```

3. Tell the person the result: the models and the size of the download. If the script says `STOP`, give the reason and do not work around it. The [website](README.md#website) is the other way.
4. Run the same command without `--check` (Windows: `-Check`). It downloads 2 to 4 GB, so give it time or run it in the background. On Linux, the script uses the system package only if it can be an administrator without a password from you. If not, it installs the AppImage for this person only, which needs no password.
5. Open the app: `open -a "Meeting Notes"` on a Mac, **Meeting Notes** in the Start menu on Windows, or on Linux the command that the script prints at the end.
6. The person does this part, because the computer asks for permission: finish the welcome steps and allow the microphone. On a Mac, also allow system audio. Do not click permission windows for them.
7. For Arabic: in **Settings > Transcription**, select **Local Whisper** and then the model that the script named.
8. Check it together: record 20 seconds while a video plays, stop, and look for the text. Tell the person to get the consent of the others before each recording.

### What the scripts select

| Computer | Summary model | Speech model | Speech model for Arabic |
| --- | --- | --- | --- |
| 7 to 13 GB of memory | Qwen3.5 2B (1.3 GB) | Parakeet v3 (0.7 GB) | also Whisper small (0.2 GB) |
| 14 GB or more | Qwen3.5 4B (2.7 GB) | Parakeet v3 (0.7 GB) | also Whisper small (0.2 GB) |
| 14 GB or more, and an Apple, NVIDIA, Radeon RX or Intel Arc graphics chip | Qwen3.5 4B (2.7 GB) | Parakeet v3 (0.7 GB) | also Whisper large turbo (0.6 GB) |

The script also says when the computer is busy at this moment. If it is always busy or has little free memory, the summary is slow: use the website, or select a smaller model in **Settings > Summary**.

### If it fails

| You see | Do this |
| --- | --- |
| `STOP: This Mac has an Intel chip`, an ARM or old processor, or less than 7 GB of memory | The app cannot run here. Use the website. |
| `The app is not at ...` on Windows, or Windows blocks the app | A security program removed or blocked it, because the app has no paid certificate. Ask the IT team. Do not turn off the protection. |
| macOS says that it cannot check the app (only after a download with the browser) | **System Settings > Privacy & Security > Open Anyway** |
| The AppImage does not start and names `libfuse` | Start it with the command that the script printed at the end |

To remove the app: Windows **Settings > Apps**; Mac: move it to the Trash; Linux: `sudo apt remove meeting-notes`, or delete `~/.local/bin/meeting-notes`. The meetings stay in the data folder. Delete that folder only if the person asks for it.

# Work on the code

These instructions apply to AI coding agents working in this repository.

## Project Overview

- Meeting Notes is a desktop application for recording meetings, transcribing audio, and generating summaries.
- The supported app lives in `frontend/`: Next.js/React provides the UI, and the Rust/Tauri core handles native behavior, audio, persistence, transcription, and summary orchestration.
- Local transcription uses Whisper or Parakeet. Summaries use the configured local or cloud provider; do not assume every provider runs locally.
- Frontend code invokes Tauri commands; Rust emits events that update frontend state. Preserve existing command contracts, event payloads, and state ownership.
- The website in `web/` is a separate, small program for people who cannot install the app. It shares no code with the app. See [Website](#website).

See [architecture and audio pipeline](docs/architecture.md), including [frontend/native communication](docs/architecture.md#frontend-and-native-communication) and [model management](docs/architecture.md#transcription-and-model-management).

## Development Commands

Use pnpm 9.15.9. Run these commands from `frontend/`:

Before running desktop dev/build commands, complete the [first-run sidecar setup](docs/BUILDING.md#first-run-sidecar-setup). Installing frontend dependencies alone does not stage `llama-helper`.

| Command | Purpose |
| --- | --- |
| `pnpm install --frozen-lockfile` | Install the committed dependency set |
| `pnpm run tauri:dev` | Run the full desktop app |
| `pnpm run tauri:build` | Build the desktop app for production |

Use the Tauri app for development and validation; a standalone Next.js server does not exercise native commands, audio, or permissions.

See [build and platform setup](docs/BUILDING.md), [development commands and debugging](docs/BUILDING.md#development-commands-and-debugging), and [GPU acceleration](docs/GPU_ACCELERATION.md) for prerequisites and platform-specific options. After sidecar preparation, prefer the package scripts over clean-run wrappers, which can remove dependencies and generated output.

## Working in This Repository

- Read the relevant source before editing and follow existing patterns. Keep changes focused on the requested problem.
- Implement native behavior through existing Rust services and Tauri commands/events. Check callers and listeners when changing an interface.
- Check source and configuration before repeating technical examples or assumptions from documentation.

## Engineering Guardrails

- Preserve both audio outputs: recordings receive mixed audio, while transcription receives VAD-selected speech. A change to one path must not silently break the other.
- Preserve sample-rate conversions and the channel-drain/flush behavior during recording shutdown. Read the current pipeline and VAD implementation rather than assuming timing constants.
- Follow existing shared-state synchronization and async boundaries. Do not block async tasks or audio callbacks with expensive work.
- Use `perf_debug!()` and `perf_trace!()` for hot-path logging that should disappear in release builds. Keep pipeline and worker diagnostics aggregated rather than adding per-chunk logs.
- Reuse `AudioBufferPool` where applicable instead of adding avoidable audio-buffer allocations.
- Use Tauri path APIs for application files; do not hardcode platform-specific paths. Preserve platform permission handling.
- Use "microphone" and "system" consistently for audio-device roles. Keep errors user-friendly and logs diagnostic without exposing private meeting content.

## Source Map

| Area | Start here |
| --- | --- |
| Tauri entry point and command registration | [lib.rs](frontend/src-tauri/src/lib.rs) |
| Meeting persistence | [database/](frontend/src-tauri/src/database/) |
| Recording commands and lifecycle | [recording_commands.rs](frontend/src-tauri/src/audio/recording_commands.rs), [recording_manager.rs](frontend/src-tauri/src/audio/recording_manager.rs) |
| Device discovery and platform configuration | [devices/](frontend/src-tauri/src/audio/devices/) |
| Audio permissions | [permissions.rs](frontend/src-tauri/src/audio/permissions.rs) |
| Audio capture | [capture/](frontend/src-tauri/src/audio/capture/) |
| Mixing, resampling, and VAD | [pipeline.rs](frontend/src-tauri/src/audio/pipeline.rs), [vad.rs](frontend/src-tauri/src/audio/vad.rs) |
| Recording output | [recording_saver.rs](frontend/src-tauri/src/audio/recording_saver.rs) |
| Transcription providers and workers | [transcription/](frontend/src-tauri/src/audio/transcription/) |
| Whisper model loading and acceleration | [whisper_engine/](frontend/src-tauri/src/whisper_engine/) |
| Parakeet model loading and inference | [parakeet_engine/](frontend/src-tauri/src/parakeet_engine/) |
| Summary providers and orchestration | [summary/](frontend/src-tauri/src/summary/) |
| Recording UI and shared frontend state | [page.tsx](frontend/src/app/page.tsx), [SidebarProvider.tsx](frontend/src/components/Sidebar/SidebarProvider.tsx), [RecordingStateContext.tsx](frontend/src/contexts/RecordingStateContext.tsx) |

## Website

`web/` is one Node 22 server without a database and one page without a build step. It keeps everything in one S3 bucket.

The page sends the sound in pieces of 2.5 seconds. A speech server, which starts when somebody opens the page, writes the text while people talk. After the end, only the last seconds remain. Then the website writes the notes, and the sound is deleted.

No sound may get lost. Each piece stays in the browser until the server has it. When a tab closes or loses its network, the website writes the notes of the part that it has and keeps that sound for 7 days (`cut` in `meeting.json`). The rest of the sound then opens the meeting again, and all of it is written again.

| Part | File |
| --- | --- |
| Server, access rules, monthly limit of hours | [server.mjs](web/server.mjs) |
| Files in S3, or in a folder for development | [store.mjs](web/store.mjs) |
| Notes and answers through an OpenAI-compatible gateway | [notes.mjs](web/notes.mjs) |
| Sound of the meeting tab and the microphone | [public/capture.js](web/public/capture.js) |
| The page during a recording | [public/room.js](web/public/room.js) |
| Typed notes, which wait in the browser until they are saved | [public/pads.js](web/public/pads.js) |
| Search that knows the spellings of Arabic, for the page and the server | [public/words.js](web/public/words.js) |
| List, start page and the page of a meeting | [public/app.js](web/public/app.js) |
| Elements, menus, messages and calls to the server | [public/ui.js](web/public/ui.js) |
| Live speech to text, on a server that deletes itself after 4 minutes with no work | [worker/worker.py](web/worker/worker.py) |
| Setup of the speech servers | [worker/setup.sh](web/worker/setup.sh), [worker/deploy.py](web/worker/deploy.py) |

- Run it: `npm ci && DATA_DIR=/tmp/meetings DEV_USER=me@example.com node server.mjs` in `web/`. Test it: `npm test`.
- It has no sign-in of its own. It believes the `X-Gate-User` header, so it must stay behind a proxy that sets this header and removes it from the request of the visitor.
- Keep the two tracks separate: `mic` is "You" and `tab` is "Others". The design shows them in two colors everywhere: "You" is blue and "Others" is teal.
- After a change in `worker.py`, run `deploy.py` again. New servers use it. To hear it on your computer: `worker.py --files mic.webm tab.webm`.
- The page has a strict content policy: no inline script or style, and nothing from another website.
- This repository is public. Put no account number, bucket name, internal address or key in it.

## Verification and Privacy

- Exercise the changed path in the Tauri app when application behavior changes. Check relevant platform permissions, devices, and models for native/audio work.
- Use existing frontend tests under `frontend/tests/` and Rust tests for the affected subsystem. Inspect their runner and configuration before choosing commands; do not assume a `pnpm test` script exists.
- For documentation-only changes, check links and any changed commands or configuration rather than building the app unnecessarily.
- Report exactly what ran, observed results, the platform, and what remains untested. Never invent build, test, or hardware results.
- Use synthetic or redacted reproduction data. Never share private recordings, transcripts, credentials, or unredacted logs and attachments.

## Issues, PRs, and Authorization

- Do not commit, push, create issues or PRs, or post comments without explicit user authorization for that action. Permission to edit locally is not permission to publish.
- Before requesting publication authorization, provide related issue/PR links, a concise change explanation, verification results, and known limitations.
