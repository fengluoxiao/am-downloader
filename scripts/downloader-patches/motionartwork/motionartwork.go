// Package motionartwork downloads every HLS segment before remuxing locally.
// Some FFmpeg HLS versions silently stop after the first byte-range segment.
package motionartwork

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/grafov/m3u8"
	"main/utils/stagedoutput"
)

var client = &http.Client{Timeout: 60 * time.Second}

type piece struct {
	address        string
	offset, length int64
}

func fetch(p piece) ([]byte, error) {
	var last error
	for attempt := 0; attempt < 3; attempt++ {
		data, err := fetchOnce(p)
		if err == nil {
			return data, nil
		}
		last = err
	}
	return nil, last
}

func fetchOnce(p piece) ([]byte, error) {
	req, err := http.NewRequest("GET", p.address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept-Encoding", "identity")
	if p.length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", p.offset, p.offset+p.length-1))
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if p.length > 0 {
		var start, end, total int64
		if resp.StatusCode != http.StatusPartialContent {
			return nil, fmt.Errorf("artwork range HTTP %d", resp.StatusCode)
		}
		if n, _ := fmt.Sscanf(resp.Header.Get("Content-Range"), "bytes %d-%d/%d", &start, &end, &total); n != 3 || start != p.offset || end != p.offset+p.length-1 || total <= end {
			return nil, fmt.Errorf("artwork server returned wrong byte range: %q", resp.Header.Get("Content-Range"))
		}
	} else if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("artwork HTTP %d", resp.StatusCode)
	}
	limit := int64(256 << 20)
	if p.length > 0 {
		limit = p.length
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit || (p.length > 0 && int64(len(data)) != p.length) {
		return nil, fmt.Errorf("incomplete artwork range: got %d, expected %d", len(data), p.length)
	}
	return data, nil
}

func playlist(address string) ([]piece, float64, error) {
	data, err := fetch(piece{address: address})
	if err != nil {
		return nil, 0, err
	}
	decoded, kind, err := m3u8.DecodeFrom(bytes.NewReader(data), true)
	if err != nil || kind != m3u8.MEDIA {
		return nil, 0, fmt.Errorf("artwork is not a media playlist: %v", err)
	}
	pl := decoded.(*m3u8.MediaPlaylist)
	if !pl.Closed || pl.Iframe {
		return nil, 0, fmt.Errorf("artwork requires a complete VOD video playlist")
	}
	base, err := url.Parse(address)
	if err != nil {
		return nil, 0, err
	}
	resolve := func(uri string) string {
		ref, e := url.Parse(uri)
		if e != nil {
			return ""
		}
		return base.ResolveReference(ref).String()
	}
	var pieces []piece
	var activeMap *m3u8.Map
	seconds := 0.0
	for _, s := range pl.Segments {
		if s == nil {
			break
		}
		if s.Key != nil && s.Key.Method != "NONE" && s.Key.Method != "" {
			return nil, 0, fmt.Errorf("encrypted artwork is unsupported")
		}
		if s.Discontinuity {
			return nil, 0, fmt.Errorf("artwork discontinuity is unsupported")
		}
		m := s.Map
		if m == nil {
			m = pl.Map
		}
		if m != nil && (activeMap == nil || *m != *activeMap) {
			pieces = append(pieces, piece{resolve(m.URI), m.Offset, m.Limit})
			activeMap = m
		}
		if s.URI == "" || s.Duration <= 0 || math.IsNaN(s.Duration) || math.IsInf(s.Duration, 0) || s.Offset < 0 || s.Limit < 0 {
			return nil, 0, fmt.Errorf("invalid artwork segment")
		}
		pieces = append(pieces, piece{resolve(s.URI), s.Offset, s.Limit})
		seconds += s.Duration
	}
	if seconds <= 0 {
		return nil, 0, fmt.Errorf("empty artwork playlist")
	}
	return pieces, seconds, nil
}

// Verify rejects cleanly playable but truncated MP4s by measuring every decoded
// frame against the sum of EXTINF durations, never just the MP4 header.
func Verify(filename, ffmpeg string, seconds float64) error {
	var progress, diagnostics bytes.Buffer
	cmd := exec.Command(ffmpeg, "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-i", filename,
		"-map", "0:v:0", "-vf", "setpts=N/FRAME_RATE/TB", "-progress", "pipe:1", "-stats_period", "3600", "-f", "null", "-")
	cmd.Stdout, cmd.Stderr = &progress, &diagnostics
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("artwork decode: %w: %s", err, diagnostics.String())
	}
	if diagnostics.Len() > 0 {
		return fmt.Errorf("artwork decoder errors: %s", diagnostics.String())
	}
	var micros int64
	finished := false
	for _, line := range strings.Split(progress.String(), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "out_time_us=") {
			micros, _ = strconv.ParseInt(strings.TrimPrefix(line, "out_time_us="), 10, 64)
		}
		if line == "progress=end" {
			finished = true
		}
	}
	actual := float64(micros) / 1e6
	if !finished || micros <= 0 || math.Abs(actual-seconds) > .1 {
		return fmt.Errorf("incomplete artwork: decoded %.3fs, expected %.3fs", actual, seconds)
	}
	return nil
}

// Ensure also validates old cached files; presence alone does not mean complete.
// The old file remains intact until its replacement passes all checks.
func Ensure(address, destination, ffmpeg string) error {
	if strings.TrimSpace(ffmpeg) == "" {
		ffmpeg = "ffmpeg"
	}
	pieces, seconds, err := playlist(address)
	if err != nil {
		return err
	}
	if _, err := os.Stat(destination); err == nil {
		if err := Verify(destination, ffmpeg, seconds); err == nil {
			fmt.Printf("Animated artwork verified: %.3fs\n", seconds)
			return nil
		}
		fmt.Println("Cached animated artwork is incomplete; downloading every segment again.")
	} else if !os.IsNotExist(err) {
		return err
	}
	work, err := os.MkdirTemp("", "am-artwork-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	raw := filepath.Join(work, "source.mp4")
	out, err := os.Create(raw)
	if err != nil {
		return err
	}
	for i, p := range pieces {
		data, e := fetch(p)
		if e == nil {
			_, e = out.Write(data)
		}
		if e != nil {
			out.Close()
			return fmt.Errorf("artwork piece %d/%d: %w", i+1, len(pieces), e)
		}
	}
	if err := out.Close(); err != nil {
		return err
	}
	complete := filepath.Join(work, "complete.mp4")
	cmd := exec.Command(ffmpeg, "-nostdin", "-v", "error", "-xerror", "-i", raw, "-map", "0:v:0", "-c", "copy", "-movflags", "+faststart", complete)
	if log, err := cmd.CombinedOutput(); err != nil || len(bytes.TrimSpace(log)) > 0 {
		return fmt.Errorf("artwork remux: %v: %s", err, log)
	}
	if err := Verify(complete, ffmpeg, seconds); err != nil {
		return err
	}
	if err := publish(complete, destination); err != nil {
		return err
	}
	fmt.Printf("Animated artwork complete: %.3fs, all %d HLS pieces verified.\n", seconds, len(pieces))
	return nil
}

func digest(file string) ([32]byte, error) {
	f, err := os.Open(file)
	if err != nil {
		return [32]byte{}, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return [32]byte{}, err
	}
	var sum [32]byte
	copy(sum[:], h.Sum(nil))
	return sum, nil
}

func publish(source, destination string) error {
	pending, err := os.CreateTemp(filepath.Dir(destination), ".am-artwork-*.part")
	if err != nil {
		return err
	}
	defer os.Remove(pending.Name())
	in, err := os.Open(source)
	if err != nil {
		pending.Close()
		return err
	}
	_, err = io.Copy(pending, in)
	in.Close()
	if err == nil {
		err = pending.Sync()
	}
	closeErr := pending.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	want, err := digest(source)
	if err != nil {
		return err
	}
	got, err := digest(pending.Name())
	if err != nil {
		return err
	}
	if want != got {
		return fmt.Errorf("artwork transfer checksum mismatch")
	}
	return stagedoutput.RetryIO(func() error { return os.Rename(pending.Name(), destination) })
}
