package runv4

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/itouakirai/mp4ff/mp4"
	"main/utils/httputil"
	"main/utils/structs"
	"main/utils/wrapperlite"
)

func TestMediaStreamRangeRecovery(t *testing.T) {
	data := bytes.Repeat([]byte("the entire encrypted media object\n"), 3000)
	cut := len(data) * 7 / 8
	for _, mode := range []string{"range", "ignored-range", "without-validator", "changed-etag", "changed-prefix", "wrong-range", "wrong-total", "always-reset"} {
		t.Run(mode, func(t *testing.T) {
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				call := calls.Add(1)
				if r.Header.Get("Accept-Encoding") != "identity" { t.Error("byte offsets may not refer to compressed HTTP content") }
				if mode != "without-validator" { w.Header().Set("ETag", `"original"`) }
				if call == 1 || mode == "always-reset" {
					w.Header().Set("Content-Length", strconv.Itoa(len(data)))
					w.Write(data[:cut])
					w.(http.Flusher).Flush()
					panic(http.ErrAbortHandler)
				}
				if mode == "changed-etag" { w.Header().Set("ETag", `"changed"`) }
				if mode != "without-validator" && r.Header.Get("If-Range") != `"original"` { t.Error("missing representation validator") }
				if mode == "ignored-range" || mode == "changed-prefix" || r.Header.Get("Range") == "" {
					body := append([]byte(nil), data...)
					if mode == "changed-prefix" { body[0] ^= 255 }
					w.Header().Set("Content-Length", strconv.Itoa(len(body)))
					w.Write(body)
					return
				}
				if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) { t.Errorf("resume offset: %s", r.Header.Get("Range")) }
				start, total := cut, len(data)
				if mode == "wrong-range" { start-- }
				if mode == "wrong-total" { total++ }
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(data)-1, total))
				w.Header().Set("Content-Length", strconv.Itoa(len(data)-cut))
				w.WriteHeader(http.StatusPartialContent)
				w.Write(data[cut:])
			}))
			defer srv.Close()
			stream, err := openMediaStreamWithClient(context.Background(), srv.URL, nil, srv.Client())
			if err != nil { t.Fatal(err) }
			defer stream.Close()
			got, err := io.ReadAll(stream)
			valid := mode == "range" || mode == "ignored-range" || mode == "without-validator"
			if valid && (err != nil || !bytes.Equal(got, data)) { t.Fatalf("recovered bytes do not match: %d/%d %v", len(got), len(data), err) }
			if !valid && err == nil { t.Fatal("accepted an unsafe or incomplete recovery") }
			if calls.Load() > maxMediaResumes+2 { t.Fatalf("unbounded retries: %d", calls.Load()) }
		})
	}
}

func TestHTTP2ResetInsideMdatRecoversThroughDecryptPipeline(t *testing.T) {
	if err := Init(""); err != nil { t.Fatal(err) }
	originalWrapper := wrapperlite.Default
	if _, err := wrapperlite.Init("http://unused.invalid"); err != nil { t.Fatal(err) }
	defer func() { wrapperlite.Default = originalWrapper }()
	init := mp4.CreateEmptyInit()
	init.AddEmptyTrack(48000, "audio", "und")
	if err := init.Moov.Trak.SetEC3Descriptor(&mp4.Dec3Box{DataRate: 448, EC3Subs: []mp4.EC3Sub{{BSID: 16, ACMod: 7, LFEOn: 1}}}); err != nil { t.Fatal(err) }
	var fixture, samples bytes.Buffer
	if err := init.Encode(&fixture); err != nil { t.Fatal(err) }
	headerSize := fixture.Len()
	fragmentSizes := []int{}
	for i := 0; i < 4; i++ {
		fragment, err := mp4.CreateFragment(uint32(i+1), 1)
		if err != nil { t.Fatal(err) }
		payload := bytes.Repeat([]byte{0x0b, 0x77, byte(i), 0x41}, 16000)
		samples.Write(payload)
		fragment.AddFullSample(mp4.FullSample{Sample: mp4.NewSample(0x02000000, 1536, uint32(len(payload)), 0), DecodeTime: uint64(i*1536), Data: payload})
		start := fixture.Len()
		if err := fragment.Encode(&fixture); err != nil { t.Fatal(err) }
		fragmentSizes = append(fragmentSizes, fixture.Len()-start)
	}
	data := fixture.Bytes()
	cut := len(data) * 7 / 8 // Reset at 87%, in the last mdat, as in the user log.
	var calls atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/playlist" {
			var playlist strings.Builder
			fmt.Fprintf(&playlist, "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI=\"audio.mp4\",BYTERANGE=\"%d@0\"\n", headerSize)
			offset := headerSize
			for _, size := range fragmentSizes { fmt.Fprintf(&playlist, "#EXTINF:0.032,\n#EXT-X-BYTERANGE:%d@%d\naudio.mp4\n", size, offset); offset += size }
			playlist.WriteString("#EXT-X-ENDLIST\n")
			io.WriteString(w, playlist.String())
			return
		}
		w.Header().Set("ETag", `"same-audio"`)
		if calls.Add(1) == 1 {
			if r.ProtoMajor != 2 { t.Error("fixture did not reproduce an HTTP/2 connection") }
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.Write(data[:cut])
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler) // Real HTTP/2 RST_STREAM INTERNAL_ERROR.
		}
		if r.ProtoMajor != 1 { t.Error("recovery did not fall back to HTTP/1.1") }
		if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) { t.Errorf("wrong byte continuation: %s", r.Header.Get("Range")) }
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(data)-1, len(data)))
		w.Header().Set("Content-Length", strconv.Itoa(len(data)-cut))
		w.WriteHeader(http.StatusPartialContent)
		w.Write(data[cut:])
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()
	original := httputil.Client
	httputil.Client = srv.Client()
	defer func() { httputil.Client = original }()
	output := filepath.Join(t.TempDir(), "recovered.m4a")
	if err := Run("123", srv.URL+"/playlist", output, structs.ConfigSet{MaxMemoryLimit: 1}); err != nil { t.Fatal(err) }
	got, err := os.ReadFile(output)
	if err != nil { t.Fatal(err) }
	parsed, err := mp4.DecodeFile(bytes.NewReader(got))
	if err != nil { t.Fatal(err) }
	var received bytes.Buffer
	for _, segment := range parsed.Segments { for _, fragment := range segment.Fragments { received.Write(fragment.Mdat.Data) } }
	if !bytes.Equal(received.Bytes(), samples.Bytes()) { t.Fatalf("media samples changed or truncated after resume: %d/%d", received.Len(), samples.Len()) }
	if calls.Load() != 2 { t.Fatalf("expected one precise resume, got %d media requests", calls.Load()) }
}

func TestMediaRecoveryHonorsCancellationAndHTTPStatus(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path == "/missing" { http.Error(w, "missing", 404); return }
		w.Header().Set("Content-Length", "1000")
		w.Write([]byte("short"))
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}))
	defer srv.Close()
	if _, err := openMediaStreamWithClient(context.Background(), srv.URL+"/missing", nil, srv.Client()); err == nil { t.Fatal("accepted an HTTP error page as audio") }
	if calls.Load() != 1 { t.Fatal("retried a permanent HTTP 404") }
	ctx, cancel := context.WithCancel(context.Background())
	stream, err := openMediaStreamWithClient(ctx, srv.URL, nil, srv.Client())
	if err != nil { t.Fatal(err) }
	defer stream.Close()
	cancel()
	if _, err := io.ReadAll(stream); !errors.Is(err, context.Canceled) { t.Fatalf("cancelled reader kept retrying: %v", err) }
}
