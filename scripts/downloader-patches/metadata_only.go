package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"main/utils/ampapi"
	"main/utils/lyrics"
)

var metadataOnly bool

func metadataSongURL(address, fallback string) (string, string, error) {
	u, err := url.Parse(address)
	if err != nil || u == nil || u.Scheme != "https" || u.Hostname() != "music.apple.com" || u.User != nil {
		return "", "", fmt.Errorf("provide an Apple Music song URL")
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	region := fallback
	if len(parts) > 0 && regexp.MustCompile(`^[a-zA-Z]{2}$`).MatchString(parts[0]) {
		region = strings.ToLower(parts[0])
	}
	id := u.Query().Get("i")
	if id == "" {
		for _, part := range parts {
			if part == "song" {
				id = parts[len(parts)-1]
				break
			}
		}
	}
	if !regexp.MustCompile(`^[0-9]+$`).MatchString(id) || !regexp.MustCompile(`^[a-z]{2}$`).MatchString(region) {
		return "", "", fmt.Errorf("URL must identify one song (album URLs need ?i=SONG_ID)")
	}
	return region, id, nil
}

// Fetch tags only. Never calls the media downloader, key service or converter.
func fetchMetadataOnly(address, token string) (map[string]any, error) {
	region, id, err := metadataSongURL(address, Config.Storefront)
	if err != nil {
		return nil, err
	}
	songs, err := ampapi.GetSongResp(region, id, Config.Language, token)
	if err != nil {
		return nil, fmt.Errorf("song metadata: %w", err)
	}
	if songs == nil || len(songs.Data) != 1 || songs.Data[0].Attributes.Name == "" {
		return nil, fmt.Errorf("song metadata not found")
	}
	song := songs.Data[0]
	if len(song.Relationships.Albums.Data) == 0 {
		return nil, fmt.Errorf("album metadata not found")
	}
	albums, err := ampapi.GetAlbumResp(region, song.Relationships.Albums.Data[0].ID, Config.Language, token)
	if err != nil {
		return nil, fmt.Errorf("album metadata: %w", err)
	}
	if albums == nil || len(albums.Data) == 0 {
		return nil, fmt.Errorf("album metadata is empty")
	}
	text := ""
	warnings := []string{}
	if Config.EmbedLrc {
		text, err = lyrics.Get(id, Config.LrcType, Config.Language, Config.LrcFormat)
		if err != nil {
			warnings = append(warnings, "歌词获取失败，已保留原歌词："+err.Error())
		}
	}
	return map[string]any{
		"song": song, "album": albums.Data[0], "lyrics": text, "warnings": warnings,
		"sourceUrl": fmt.Sprintf("https://music.apple.com/%s/song/%s", region, id),
		"options":   map[string]any{"embedCover": Config.EmbedCover, "tagSortOrder": Config.TagSortOrder, "tagItunesId": Config.TagItunesID, "coverSize": Config.CoverSize},
	}, nil
}

func outputMetadataOnly(args []string, token string) error {
	if len(args) != 1 {
		return fmt.Errorf("--metadata-only requires one song URL")
	}
	data, err := fetchMetadataOnly(args[0], token)
	if err != nil {
		return err
	}
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	fmt.Println("AM_METADATA " + string(b))
	return nil
}
