# AM Downloader

Apple Music Dolby Atmos downloader desktop GUI built with Electron, React and Vite.

This project is a desktop wrapper and workflow tool. The bundled downloader now uses [WorldObservationLog/apple-music-downloader](https://github.com/WorldObservationLog/apple-music-downloader) with wrapper-lite HTTP and the bundled Temari engine. The desktop workflow originally used [rahulhingve/apple-music-dolby-atmos-downloader](https://github.com/rahulhingve/apple-music-dolby-atmos-downloader). The Apple Music search experience integrates ideas and code paths from [fengluoxiao/amget](https://github.com/fengluoxiao/amget).

## Features

- Search Apple Music by song, album, compilation or artist.
- Add search results or pasted Apple Music links to a local download queue.
- Download Dolby Atmos, ALAC or AAC depending on the selected mode.
- Manage active downloads and download history with pause, resume, cancel and log viewing.
- Manage downloaded files in a separate file manager page with thumbnails and recycle-bin restore.
- Right-click a song in File Management to fetch and rewrite metadata without downloading its audio again. Use its saved source link, search for a match, or paste an Apple Music song URL. M4A/MP4/M4B, FLAC and MP3 are supported; original audio is verified and existing motion attachments are preserved. Failed lyrics/cover requests keep existing values and show a warning.
- Songs without download history can use a pasted song or album URL. Choose **读取链接并匹配** to compare the file's ISRC, title, artist, album, track number and duration with the linked songs. A unique strong match is selected; ambiguous editions remain available for manual selection. Such files default to **仅补充缺失字段**, preserving nonempty tags, cover and lyrics; choose the replacement mode to refresh existing values too.
- Connect to wrapper-lite over HTTP, locally or on a 1Panel server.
- Start, stop and inspect a local wrapper-lite Docker container.
- Save multiple Apple ID wrapper account slots with independent storefront settings.
- Edit downloader configuration from a simple mode or raw YAML mode.
- Save Apple Music animated artwork as separate MP4 files beside the music, while embedding static cover art in the audio.
- Optionally embed both animated artwork MP4s as attachments inside the song, or save a song MP4 with two video tracks; embedding is off by default and must be enabled in Settings.
- Linux/Hyprland compatibility mode disables GPU compositing by default to avoid window freezes.

## Credits

This application stands on top of these projects:

- [rahulhingve/apple-music-dolby-atmos-downloader](https://github.com/rahulhingve/apple-music-dolby-atmos-downloader) for the original Apple Music Dolby Atmos downloader and wrapper workflow.
- [WorldObservationLog/apple-music-downloader](https://github.com/WorldObservationLog/apple-music-downloader), [wrapper](https://github.com/WorldObservationLog/wrapper) and [Temari](https://github.com/WorldObservationLog/Temari) for the HTTP service and local decryption engine.
- [fengluoxiao/amget](https://github.com/fengluoxiao/amget) for Apple Music catalog search and Dolby Atmos result filtering.
- Electron, React, Vite, Playwright and lucide-react for the desktop app stack.

## Requirements

- Node.js 22.12 or newer.
- A logged-in wrapper-lite HTTP service (default `http://127.0.0.1:12340`). Docker is required only when managing the service on this computer.
- MP4Box available in `PATH`.
- FFmpeg available in `PATH`, or configured with `ffmpeg-path`, for mandatory full-track audio verification.
- A valid Apple Music subscription for the account used with the wrapper.

For a fresh checkout on another computer, follow [完整安装与更新步骤](docs/installation.md). This includes FFmpeg/GPAC installation, the search browser and `npm run doctor` to verify the local runtime. Bundled downloaders target Windows/Linux x64; Go is needed only to rebuild them. Wrapper-lite deployment and login are configured separately by each user.

MP4Box runs on the computer running this desktop app, including when wrapper-lite is on a 1Panel server. On Windows, install [GPAC](https://gpac.io/downloads/) (for example, `winget install --id GPAC.GPAC --exact`). The app also checks the standard `Program Files/GPAC` directories and its own `tools/gpac` directory inside the app user data folder. A portable copy must include MP4Box's supporting DLLs. Dependency checks and download processes use the same search path; missing MP4Box is reported before downloading begins.

For a 1Panel server, follow the [完整创建与连接流程](docs/1panel-wrapper-lite.md). A copyable Compose file is in [deploy/1panel/compose.yaml](deploy/1panel/compose.yaml).

For local Docker management, build the image as `wrapper-lite:local`. The app uses this data directory:

```bash
~/tools/wrapper-lite/rootfs/data
```

Both development and packaged builds copy the bundled downloader into the writable app user data directory and refresh its binary on upgrades, preserving configuration. `AM_DL_REPO` can point to an external directory containing a compatible HTTP/Temari downloader and `config.yaml`. Windows uses `apple-music-dl.exe`; Linux uses `apple-music-dl` (bundled builds target x86_64).

Before embedding cover art and writing metadata, MP4Box remuxes downloaded audio into a flat MP4 with a supported major brand. It copies the compressed samples without re-encoding, preserving Dolby Atmos audio while avoiding `unsupported ftyp: 69736f35` (`iso5`) errors.

In Settings → Simple, enable **下载动态封面（MP4）** (`save-animated-artwork`) to save available Apple Music motion artwork alongside the album or selected song as `square_animated_artwork.mp4` and `tall_animated_artwork.mp4`. Availability and aspect ratios vary by release. FFmpeg is required. **内嵌静态封面** (`embed-cover`) embeds the usual still image; these switches do not embed a moving cover into M4A files. The optional Emby setting generates an animated folder image, whose display depends on the media server and client.

**内嵌动态封面（默认关闭）** (`merge-animated-artwork`) must be enabled manually in Settings. It includes both available square and tall originals. **默认动态封面画幅** (`animated-artwork-layout`, `square` or `tall`) selects the initial layout.

**音乐兼容：MP4 附件** (`animated-artwork-storage: attachment`, the default mode) keeps the normal song filename and M4A audio format. Both original MP4 clips are embedded as attachments, without video tracks, audio conversion or changes to the original music tags and static cover. Ordinary audio playback remains available. Animated playback requires player integration with this application-specific attachment format; this is not an Apple Music or Emby standard, and no existing animation support is assumed. The [attachment format and reference reader](docs/animated-artwork-attachments.md) are documented for integration.

**视频模式：MP4 多视频轨** (`animated-artwork-storage: video-tracks`) saves `Song.mp4` with regular square/tall video tracks. Both retain their original resolution and loop through the song. Some players will classify this mode as video regardless of music tags. Only after full decode, audio packet equality and transfer checks does the final MP4 replace the intermediate audio file. Both modes preserve the source on failure and record only the completed song path. Albums without motion artwork retain the original audio format. These options apply to new tasks; existing library files are not rewritten automatically.

ALAC and Dolby Atmos downloads check the encryption key for every fragment, including tracks that switch from the shared prefetch key after two fragments (around 30 seconds). Templates stay alive until all concurrent decrypt workers finish. Missing or truncated fragments fail the download. Files already corrupted by the older downloader need to be downloaded again; changing their tags cannot restore the audio.

Before publishing a song or reporting it as downloaded, the downloader decodes the entire audio with FFmpeg and checks for decode errors. HLS downloads compare decoded duration with the selected rendition's actual segment durations, allowing 200 ms for codec priming and rounding. Catalog durations can refer to another mix and are not used to reject complete Atmos audio. This check also runs when an existing file is reused. A missing decoder or a failed check is an error, and no success receipt is issued for that track. FFmpeg reads the file without changing or re-encoding the saved audio. Windows also searches `tools/ffmpeg` inside the app user data folder; `winget install --id Gyan.FFmpeg --exact` is another installation option.

In JSON mode, a failed batch exits with an error after returning receipts for tracks that did finish successfully. It does not wait for interactive input, and an incomplete album is not marked as fully downloaded.

The desktop finalizes each verified song and embeds its enabled artwork before the downloader proceeds to the next song. Stopping an album keeps completed song receipts. Motion artwork downloads fetch every HLS segment with validated byte ranges, then remux locally and fully decode against the selected playlist's total duration. Existing motion MP4s undergo the same duration check and incomplete files are replaced only after a complete download passes verification.

Old TCP connection keys are migrated automatically, with the original configuration backed up as `config.yaml.pre-wrapper-lite.bak`. New local accounts use `wrapper-lite-accounts`; sign in again rather than reusing old wrapper sessions.

## Development

Install dependencies:

```bash
npm install
```

On PowerShell systems that block `npm.ps1`, use `npm.cmd i`. To rebuild the bundled Linux and Windows downloaders from the pinned upstream revision (Git and Go 1.23.1+ required):

```bash
npm run build:downloader
```

The script tests the HTTP client, Temari decryption golden vectors, delayed/repeated key rotation, incomplete media rejection, staged output and TTML lyrics conversion before building. The lyrics patch tolerates missing optional translation metadata and returns errors for incomplete TTML so a lyrics failure does not abort the audio download. `AM_GO` can specify a Go executable; standard Go settings such as `GOPROXY` are respected. The source revision and binary SHA-256 hashes are recorded in `build-res/repo/downloader-version.json`.

`lrc-format: ttml` preserves the service's original TTML, including original-language text, timestamps and any translation/transliteration metadata. With `lrc-format: lrc`, Japanese/Korean originals remain the primary lyric lines; available romanization and translation are additional lines at the same timestamps. Romanization never replaces the original. This applies to both line and word timing. Previously downloaded files are not retagged automatically.

Set `AM_TEST_MP4BOX` to the MP4Box executable to also run remux and metadata integration tests, including `iso5` input, Dolby/JOC configuration and compressed sample preservation, cover art, lyrics, and concurrent tagging.

Set `AM_TEST_FFMPEG` to a FFmpeg executable to run real ALAC and E-AC-3 full-decode tests, including corruption near the end of a song and truncated but otherwise decodable audio.

Run in development mode:

```bash
npm run dev
```

Build the renderer and run the app:

```bash
npm start
```

Build the renderer:

```bash
npm run build
```

Build a Linux `.deb` package:

```bash
npm run dist
```

Type-check:

```bash
npm run typecheck
```

## Usage

1. Open the Decrypt Service page.
2. For 1Panel, select the remote connection, enter `http://SERVER:12340`, then save and check the connection. Complete Apple ID login and 2FA in 1Panel.
3. For local Docker, create or select an account slot, log in and start wrapper-lite. Confirm the HTTP interface and account region are ready.
4. Search Apple Music or paste links on the Download page.
5. Add items to the queue and watch progress in Download Management.
6. Browse completed files from File Management.

## Account Slots

Local Docker supports multiple account slots. Each slot stores its own wrapper-lite data and storefront value. Switching accounts stops the current service, saves the current slot, restores the selected slot and updates the downloader `storefront` setting. Remote accounts are managed on the 1Panel server.

## Notes

This project is intended for personal research and local use with accounts and subscriptions you are authorized to use. Respect Apple Music terms, copyright law and the licenses of upstream projects.
