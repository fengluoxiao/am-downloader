# Music-compatible animated artwork attachments

`merge-animated-artwork` is off by default. When enabled, `animated-artwork-storage: attachment` stores both original Apple Music MP4 clips inside the song's M4A/MP4 container without adding video tracks. The original audio, static cover, music tags, chapters and unknown metadata boxes remain intact. Standard music players can ignore the attachments and play the song normally.

This is an application-specific attachment format, not an Apple Music or Emby standard. No existing player's animation support is assumed. A player must implement the reader described below to display the embedded animations. The separately available `video-tracks` mode produces `Song.mp4` with regular video tracks and may be classified as video by players.

Each animation occupies a top-level ISO BMFF `uuid` box, UUID `0c4d65f1-6c1d-4fd3-9d46-8abdb482934e`. The box uses the 64-bit extended length. After the 16-byte UUID, a 32-bit big-endian metadata length precedes a UTF-8 JSON descriptor and the unchanged original MP4 bytes.

Example descriptor:

```json
{"schema":"amdl-motion/1","layout":"square","default":true,"mime":"video/mp4","loop":true,"length":123456,"sha256":"<64 lowercase hexadecimal characters>"}
```

`layout` is `square` or `tall`. A player should display the `default` layout initially, offer a layout switch, loop the short clip while the audio plays, and verify the payload checksum. If duplicate layouts exist, the last descriptor takes precedence. Keep the audio as the playback clock; the attachment has no audio stream and must not alter the song duration.

[animated-attachments.cjs](../electron/animated-attachments.cjs) exports `listArtwork(file)` and `extractArtwork(file, layout, destination)` as a reference reader. Extraction verifies the SHA-256 checksum and refuses to overwrite an existing destination. Repeated embedding replaces trailing AMDL attachments without enlarging the file repeatedly. Source audio and metadata are preserved until full audio/video validation and destination transfer checks succeed.
