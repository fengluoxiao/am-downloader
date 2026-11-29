package main

import "testing"

func TestMetadataResourceURL(t *testing.T) {
	for _, tc := range []struct{ address, kind, id string }{
		{"https://music.apple.com/jp/album/name/123", "album", "123"},
		{"https://music.apple.com/jp/album/name/123?i=456", "song", "456"},
		{"https://music.apple.com/jp/song/name/456", "song", "456"},
	} {
		region, kind, id, err := metadataResourceURL(tc.address, "cn")
		if err != nil || region != "jp" || kind != tc.kind || id != tc.id {
			t.Fatalf("%s: %s %s %s %v", tc.address, region, kind, id, err)
		}
	}
	for _, address := range []string{"https://evil.example/album/123", "https://music.apple.com/jp/artist/123", "https://music.apple.com/jp/album/not-an-id"} {
		if _, _, _, err := metadataResourceURL(address, "cn"); err == nil {
			t.Fatalf("accepted %s", address)
		}
	}
}

func TestMetadataSongURL(t *testing.T) {
	for _, address := range []string{"https://music.apple.com/cn/album/test/123?i=456", "https://music.apple.com/cn/song/test/456", "https://music.apple.com/song/456"} {
		region, id, err := metadataSongURL(address, "cn")
		if err != nil || region != "cn" || id != "456" {
			t.Fatalf("%s: %s %s %v", address, region, id, err)
		}
	}
	for _, address := range []string{"https://example.com/cn/song/456", "https://music.apple.com/cn/album/test/123", "file:///song/456", "https://music.apple.com/cn/song/invalid", "https://user@music.apple.com/cn/song/456"} {
		if _, _, err := metadataSongURL(address, "cn"); err == nil {
			t.Fatalf("accepted %s", address)
		}
	}
}
