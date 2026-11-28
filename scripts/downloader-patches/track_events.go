package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
)

var trackEvents bool
var trackAckReader = bufio.NewReader(os.Stdin)

// The desktop acknowledges each fully finalized song before we start the next
// one. Cancelling an album later cannot leave earlier songs waiting for tags.
func finalizedTrack(track AddedTrack, reader *bufio.Reader, writer io.Writer) (AddedTrack, error) {
	data, err := json.Marshal(track)
	if err != nil { return track, err }
	if _, err := fmt.Fprintf(writer, "\nAM_TRACK_COMPLETE %s\n", data); err != nil { return track, err }
	line, err := reader.ReadString('\n')
	if err != nil { return track, fmt.Errorf("desktop finalization acknowledgement: %w", err) }
	var ack struct { OK bool `json:"ok"`; Path string `json:"path"` }
	if err := json.Unmarshal([]byte(line), &ack); err != nil { return track, err }
	if !ack.OK { return track, fmt.Errorf("desktop could not finalize the song; original audio retained") }
	if ack.Path != "" { track.Path = ack.Path }
	return track, nil
}

func recordCompletedTrack(track AddedTrack) {
	if trackEvents {
		completed, err := finalizedTrack(track, trackAckReader, os.Stdout)
		if err != nil { fmt.Println("Track finalization failed:", err); counter.Error++; return }
		track = completed
	}
	AddedTracks = append(AddedTracks, track)
	counter.Success++
}
