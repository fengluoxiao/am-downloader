package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestPerTrackFinalizationProtocol(t *testing.T) {
	track := AddedTrack{TrackID: "123", Path: "原歌曲.m4a", Song: "中文歌名"}
	var output bytes.Buffer
	got, err := finalizedTrack(track, bufio.NewReader(strings.NewReader("{\"ok\":true,\"path\":\"歌曲.mp4\"}\n")), &output)
	if err != nil || got.Path != "歌曲.mp4" || got.TrackID != track.TrackID { t.Fatalf("final path acknowledgement: %+v %v", got, err) }
	var emitted AddedTrack
	if err := json.Unmarshal([]byte(strings.TrimPrefix(strings.TrimSpace(output.String()), "AM_TRACK_COMPLETE ")), &emitted); err != nil { t.Fatal(err) }
	if emitted.Path != track.Path || emitted.Song != track.Song { t.Fatalf("wrong completed track event: %+v", emitted) }
	for _, ack := range []string{"", "garbled\n", "{\"ok\":false}\n"} {
		if _, err := finalizedTrack(track, bufio.NewReader(strings.NewReader(ack)), &bytes.Buffer{}); err == nil { t.Fatalf("accepted incomplete/failed acknowledgement: %q", ack) }
	}
}
