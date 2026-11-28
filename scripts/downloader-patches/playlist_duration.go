package runv4

import (
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/grafov/m3u8"
)

// PlaylistDurationMillis measures the selected rendition, not the catalog's
// stereo release: an Atmos mix can legitimately be several seconds shorter.
func PlaylistDurationMillis(address string) (int, error) {
	response, err := (&http.Client{Timeout: 30 * time.Second}).Get(address)
	if err != nil {
		return 0, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return 0, fmt.Errorf("media playlist HTTP %d", response.StatusCode)
	}
	segments, err := parseMediaPlaylist(response.Body)
	if err != nil {
		return 0, err
	}
	return playlistDurationMillis(segments)
}

func playlistDurationMillis(segments []*m3u8.MediaSegment) (int, error) {
	seconds := 0.0
	for _, segment := range segments {
		if segment == nil {
			break
		}
		if segment.Duration <= 0 || math.IsNaN(segment.Duration) || math.IsInf(segment.Duration, 0) {
			return 0, fmt.Errorf("invalid media segment duration")
		}
		seconds += segment.Duration
	}
	if seconds <= 0 {
		return 0, fmt.Errorf("media playlist contains no audio duration")
	}
	return int(math.Round(seconds * 1000)), nil
}
