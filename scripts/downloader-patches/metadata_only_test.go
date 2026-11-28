package main

import "testing"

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
