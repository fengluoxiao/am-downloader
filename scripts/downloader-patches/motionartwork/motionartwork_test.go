package motionartwork

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestEveryByteRangeAndCachedTruncation(t *testing.T) {
	ffmpeg := os.Getenv("AM_TEST_FFMPEG")
	if ffmpeg == "" {
		t.Skip("set AM_TEST_FFMPEG")
	}
	dir := t.TempDir()
	args := []string{"-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x96:rate=30:duration=4", "-c:v", "libx264", "-g", "30", "-sc_threshold", "0", "-hls_time", "1", "-hls_list_size", "0", "-hls_segment_type", "fmp4", "-hls_flags", "single_file", filepath.Join(dir, "source.m3u8")}
	if log, err := exec.Command(ffmpeg, args...).CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, log)
	}
	mode := "ok"
	requests := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/source.m3u8" {
			http.ServeFile(w, r, filepath.Join(dir, "source.m3u8"))
			return
		}
		requests = append(requests, r.Header.Get("Range"))
		switch mode {
		case "wrong-range":
			w.Header().Set("Content-Range", "bytes 0-3/100")
			w.WriteHeader(206)
			w.Write([]byte("xxxx"))
			return
		case "short":
			w.Header().Set("Content-Range", strings.Replace(r.Header.Get("Range"), "bytes=", "bytes ", 1)+"/1000000")
			w.WriteHeader(206)
			w.Write([]byte("x"))
			return
		case "failure":
			http.Error(w, "failure", 503)
			return
		}
		http.ServeFile(w, r, filepath.Join(dir, filepath.Base(r.URL.Path)))
	}))
	defer server.Close()
	destination := filepath.Join(dir, "square_animated_artwork.mp4")
	address := server.URL + "/source.m3u8"
	pieces, seconds, err := playlist(address)
	if err != nil {
		t.Fatal(err)
	}
	if len(pieces) != 5 || seconds != 4 {
		t.Fatalf("expected init + 4 segments: %d %.3f", len(pieces), seconds)
	}
	if err := Ensure(address, destination, ffmpeg); err != nil {
		t.Fatal(err)
	}
	for _, p := range pieces {
		want := fmt.Sprintf("bytes=%d-%d", p.offset, p.offset+p.length-1)
		found := false
		for _, got := range requests {
			if got == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("missing %s", want)
		}
	}
	full, _ := os.ReadFile(destination)
	requests = nil
	if err := Ensure(address, destination, ffmpeg); err != nil {
		t.Fatal(err)
	}
	if len(requests) != 0 {
		t.Fatal("verified complete cache was redownloaded")
	}
	short := filepath.Join(dir, "short.mp4")
	if log, err := exec.Command(ffmpeg, "-nostdin", "-v", "error", "-i", destination, "-t", "1", "-c", "copy", short).CombinedOutput(); err != nil {
		t.Fatalf("truncate fixture: %v %s", err, log)
	}
	truncated, _ := os.ReadFile(short)
	if err := os.WriteFile(destination, truncated, 0600); err != nil {
		t.Fatal(err)
	}
	if err := Verify(destination, ffmpeg, seconds); err == nil || !strings.Contains(err.Error(), "incomplete artwork") {
		t.Fatalf("accepted clean partial MP4: %v", err)
	}
	if err := Ensure(address, destination, ffmpeg); err != nil {
		t.Fatal(err)
	}
	if err := Verify(destination, ffmpeg, seconds); err != nil {
		t.Fatal(err)
	}
	for _, failure := range []string{"wrong-range", "short", "failure"} {
		t.Run(failure, func(t *testing.T) {
			os.WriteFile(destination, truncated, 0600)
			mode = failure
			if err := Ensure(address, destination, ffmpeg); err == nil {
				t.Fatal("accepted failed/incomplete range")
			}
			after, _ := os.ReadFile(destination)
			if sha256.Sum256(after) != sha256.Sum256(truncated) {
				t.Fatal("failed download overwrote original")
			}
		})
	}
	mode = "ok"
	os.WriteFile(destination, full, 0600)
	if err := Verify(destination, ffmpeg, 4); err != nil {
		t.Fatal(err)
	}
}

func TestRejectNonVODAndIframe(t *testing.T) {
	for _, suffix := range []string{"", "#EXT-X-I-FRAMES-ONLY\n#EXT-X-ENDLIST\n"} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprint(w, "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nvideo.ts\n"+suffix)
		}))
		_, _, err := playlist(server.URL)
		server.Close()
		if err == nil {
			t.Fatal("accepted non-VOD or iframe playlist")
		}
	}
}

// An explicit opt-in exercises the real Apple byte-range layout and repairs
// only the specified diagnostic copies, never user configs or library folders.
func TestAppleArtwork(t *testing.T) {
	address, destination := os.Getenv("AM_TEST_MOTION_URL"), os.Getenv("AM_TEST_MOTION_OUTPUT")
	if address == "" || destination == "" {
		t.Skip("opt-in Apple source verification")
	}
	if err := Ensure(address, destination, os.Getenv("AM_TEST_FFMPEG")); err != nil {
		t.Fatal(err)
	}
}
