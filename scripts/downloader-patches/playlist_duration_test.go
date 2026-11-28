package runv4

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/grafov/m3u8"
)

func TestSelectedRenditionDuration(t *testing.T) {
	// Screenshot regression: the catalog says 209.333s, the complete Atmos
	// rendition is 206.229s (206.165s decoded after codec priming).
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/failed" {
			http.Error(w, "unavailable", 503)
			return
		}
		io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:200\n#EXTINF:200,\na.mp4\n#EXTINF:6.229,\nb.mp4\n#EXT-X-ENDLIST\n")
	}))
	defer srv.Close()
	got, err := PlaylistDurationMillis(srv.URL)
	if err != nil || got != 206229 {
		t.Fatalf("actual rendition duration: %d %v", got, err)
	}
	if _, err := PlaylistDurationMillis(srv.URL + "/failed"); err == nil {
		t.Fatal("HTTP error accepted")
	}
	if _, err := playlistDurationMillis(nil); err == nil {
		t.Fatal("empty duration accepted")
	}
	if _, err := playlistDurationMillis([]*m3u8.MediaSegment{{Duration: -1}}); err == nil {
		t.Fatal("negative duration accepted")
	}
	segments, err := parseMediaPlaylist(io.NopCloser(strings.NewReader("#EXTM3U\n#EXT-X-TARGETDURATION:15\n#EXTINF:14.976,\na.mp4\n#EXTINF:14.976,\nb.mp4\n#EXT-X-ENDLIST\n")))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := playlistDurationMillis(segments); err != nil || got != 29952 {
		t.Fatalf("fractional duration: %d %v", got, err)
	}
}
