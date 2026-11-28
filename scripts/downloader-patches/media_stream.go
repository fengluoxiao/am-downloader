package runv4

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"main/utils/httputil"
)

const maxMediaResumes = 5

// mediaStream repairs a broken HTTP body below the MP4 parser. A mid-mdat reset
// must never surface until recovery is exhausted, or the parser loses its place.
type mediaStream struct {
	ctx context.Context
	address string
	headers http.Header
	client *http.Client
	body io.ReadCloser
	total, offset int64
	etag, modified string
	prefix hash.Hash
	pending error
	attempts int
	closed bool
}

func mediaClient(base *http.Client, http1 bool) *http.Client {
	client := *base
	client.Timeout = 0 // Streaming uses its own idle timeout, not a song-length limit.
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if configured, ok := base.Transport.(*http.Transport); ok { transport = configured.Clone() }
	transport.ResponseHeaderTimeout = 30 * time.Second
	if http1 {
		transport.ForceAttemptHTTP2 = false
		transport.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
		if transport.TLSClientConfig == nil { transport.TLSClientConfig = &tls.Config{} } else { transport.TLSClientConfig = transport.TLSClientConfig.Clone() }
		transport.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	client.Transport = transport
	return &client
}

func openMediaStream(ctx context.Context, address string, headers http.Header) (*mediaStream, error) {
	return openMediaStreamWithClient(ctx, address, headers, httputil.Client)
}

func openMediaStreamWithClient(ctx context.Context, address string, headers http.Header, client *http.Client) (*mediaStream, error) {
	s := &mediaStream{ctx: ctx, address: address, headers: headers.Clone(), client: mediaClient(client, false), total: -1, prefix: sha256.New()}
	if s.headers == nil { s.headers = make(http.Header) }
	s.headers.Set("Accept-Encoding", "identity") // Range positions must describe the received bytes.
	if err := s.request(false); err != nil {
		var changed *mediaIdentityError
		if errors.As(err, &changed) { return nil, err }
		if err := s.recover(err); err != nil { return nil, err }
	}
	return s, nil
}

var contentRange = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)

func (s *mediaStream) request(resume bool) error {
	req, err := http.NewRequestWithContext(s.ctx, http.MethodGet, s.address, nil)
	if err != nil { return err }
	req.Header = s.headers.Clone()
	if resume && s.offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", s.offset))
		if s.etag != "" && !strings.HasPrefix(s.etag, "W/") { req.Header.Set("If-Range", s.etag) } else if s.modified != "" { req.Header.Set("If-Range", s.modified) }
	}
	response, err := s.client.Do(req)
	if err != nil { return err }
	keep := false
	defer func() { if !keep { response.Body.Close() } }()
	if response.StatusCode != http.StatusOK && !(resume && response.StatusCode == http.StatusPartialContent) {
		if response.StatusCode >= 500 || response.StatusCode == http.StatusTooManyRequests { return fmt.Errorf("temporary media HTTP %d", response.StatusCode) }
		return &mediaIdentityError{fmt.Sprintf("media HTTP %d", response.StatusCode)}
	}
	if resume {
		if s.etag != "" && response.Header.Get("ETag") != s.etag { return &mediaIdentityError{"media ETag changed or disappeared; refusing to mix files"} }
		if s.etag == "" && s.modified != "" && response.Header.Get("Last-Modified") != s.modified { return &mediaIdentityError{"media Last-Modified changed or disappeared; refusing to mix files"} }
	}
	if response.StatusCode == http.StatusPartialContent {
		parts := contentRange.FindStringSubmatch(response.Header.Get("Content-Range"))
		if parts == nil { return &mediaIdentityError{"missing or invalid Content-Range"} }
		start, _ := strconv.ParseInt(parts[1], 10, 64)
		end, _ := strconv.ParseInt(parts[2], 10, 64)
		total, _ := strconv.ParseInt(parts[3], 10, 64)
		if start != s.offset || end < start || end >= total || (s.total >= 0 && total != s.total) ||
			(response.ContentLength >= 0 && response.ContentLength != end-start+1) { return &mediaIdentityError{"media byte range does not match the interrupted download"} }
		// Without a representation validator, request the full object and verify
		// the already consumed prefix instead of trusting an unvalidated range.
		if s.etag == "" && s.modified == "" && s.offset > 0 {
			response.Body.Close()
			return s.requestFullPrefix()
		}
		s.total = total
	} else {
		if resume && s.total >= 0 && response.ContentLength != s.total { return &mediaIdentityError{"media length changed during recovery"} }
		if resume && s.offset > 0 {
			prefix := sha256.New()
			if _, err := io.CopyN(prefix, response.Body, s.offset); err != nil { return err }
			if !equalHash(prefix, s.prefix) { return &mediaIdentityError{"media prefix changed; refusing to mix files"} }
		}
		s.total = response.ContentLength
	}
	if !resume || (s.offset == 0 && s.etag == "") { s.etag, s.modified = response.Header.Get("ETag"), response.Header.Get("Last-Modified") }
	s.body = response.Body
	keep = true
	return nil
}

func (s *mediaStream) requestFullPrefix() error {
	req, err := http.NewRequestWithContext(s.ctx, http.MethodGet, s.address, nil)
	if err != nil { return err }
	req.Header = s.headers.Clone()
	response, err := s.client.Do(req)
	if err != nil { return err }
	keep := false
	defer func() { if !keep { response.Body.Close() } }()
	if response.StatusCode != http.StatusOK || (s.total >= 0 && response.ContentLength != s.total) { return &mediaIdentityError{"cannot verify full media response during recovery"} }
	prefix := sha256.New()
	if _, err := io.CopyN(prefix, response.Body, s.offset); err != nil { return err }
	if !equalHash(prefix, s.prefix) { return &mediaIdentityError{"media prefix changed during recovery"} }
	s.body = response.Body
	s.total = response.ContentLength
	keep = true
	return nil
}

func equalHash(a, b hash.Hash) bool { return string(a.Sum(nil)) == string(b.Sum(nil)) }
type mediaIdentityError struct { message string }
func (e *mediaIdentityError) Error() string { return e.message }

func (s *mediaStream) recover(cause error) error {
	if s.body != nil { s.body.Close() }
	for s.attempts < maxMediaResumes {
		if err := s.ctx.Err(); err != nil { return err }
		s.attempts++
		fmt.Printf("\n[网络恢复] 音频连接中断，从第 %d 字节续传（%d/%d，HTTP/1.1）\n", s.offset, s.attempts, maxMediaResumes)
		timer := time.NewTimer(time.Duration(s.attempts) * 200 * time.Millisecond)
		select { case <-s.ctx.Done(): timer.Stop(); return s.ctx.Err(); case <-timer.C: }
		old := s.client
		s.client = mediaClient(old, true)
		old.CloseIdleConnections()
		err := s.request(true)
		if err == nil { return nil }
		var changed *mediaIdentityError
		if errors.As(err, &changed) { return err }
		cause = err
	}
	return fmt.Errorf("audio connection recovery exhausted after %d attempts: %w", maxMediaResumes, cause)
}

func (s *mediaStream) Read(p []byte) (int, error) {
	if s.closed { return 0, io.ErrClosedPipe }
	for {
		if s.pending != nil {
			cause := s.pending
			s.pending = nil
			if s.total >= 0 && s.offset == s.total { return 0, io.EOF }
			if err := s.recover(cause); err != nil { return 0, err }
		}
		n, err := s.body.Read(p)
		if n > 0 { s.prefix.Write(p[:n]); s.offset += int64(n) }
		if err != nil && (err != io.EOF || (s.total >= 0 && s.offset < s.total)) {
			s.pending = err
			if n > 0 { return n, nil }
			continue
		}
		return n, err
	}
}

func (s *mediaStream) Close() error {
	s.closed = true
	s.client.CloseIdleConnections()
	if s.body != nil { return s.body.Close() }
	return nil
}
