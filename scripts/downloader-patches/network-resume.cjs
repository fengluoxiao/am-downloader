module.exports = function patchNetworkResume(source) {
  const start = source.indexOf('\theader := make(http.Header)', source.indexOf('func Run('));
  const end = source.indexOf('\nfunc downloadAndDecryptFile', start);
  if (start < 0 || end < 0 || !source.slice(start, end).includes('downloadAndDecryptFile(client, body')) throw Error('Upstream streaming entry point changed');
  return source.slice(0, start) + `
    ctx, cancel := context.WithCancelCause(context.Background())
    defer cancel(nil)
    playlistContext, playlistCancel := context.WithTimeout(ctx, 30 * time.Second)
    playlist, err := openMediaStream(playlistContext, playlistUrl, make(http.Header))
    if err != nil { playlistCancel(); return err }
    segments, err := parseMediaPlaylist(playlist)
    playlistCancel()
    if err != nil { return err }
    if len(segments) == 0 || segments[0] == nil { return errors.New("no segments extracted from playlist") }
    segment := segments[0]
    if segment.Limit <= 0 { return errors.New("non-byterange playlists are currently unsupported") }
    parsedURL, err := url.Parse(playlistUrl)
    if err != nil { return err }
    fileURL, err := parsedURL.Parse(segment.URI)
    if err != nil { return err }
    media, err := openMediaStream(ctx, fileURL.String(), make(http.Header))
    if err != nil { return err }
    defer media.Close()
    timer := time.AfterFunc(downloadIdleTimeout, func() { cancel(ErrTimeout) })
    defer timer.Stop()
    body := &streamBody{timeout: downloadIdleTimeout, timer: timer, threshold: 1, body: media}
    if err := downloadAndDecryptFile(client, body, outfile, adamId, segments, media.total, Config); err != nil { return err }
    fmt.Print("Decrypted\\n")
    return nil
}
` + source.slice(end);
};
