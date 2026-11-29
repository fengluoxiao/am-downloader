const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { refresh, inspect, match, rankCandidates, movie, ilst, tagKey, tagText, validateUrl, validateSourceUrl } = require('../electron/metadata-refresh.cjs');
const { audioHash, fileHash } = require('../electron/animated-video.cjs');
const { attachTrack, listArtwork, extractArtwork } = require('../electron/animated-attachments.cjs');
const ffmpeg = process.env.AM_TEST_FFMPEG || path.join(process.env.APPDATA || '', 'am-atmos-downloader-gui/tools/ffmpeg/ffmpeg.exe');
const options = { ffmpeg };
function command(args) {
  const r = spawnSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 30000 });
  assert.ifError(r.error); assert.equal(r.status, 0, r.stderr?.toString()); return r;
}
function metadata(url, cover = '') {
  return { sourceUrl: url, warnings: [], options: { embedCover: !!cover, tagSortOrder: true },
    song: { id: '6816842009', attributes: { name: '恢复后的歌曲', artistName: '歌手', albumName: '专辑', composerName: '作曲者', trackNumber: 2, discNumber: 1, genreNames: ['Rock'], isrc: 'TEST123', artwork: { url: cover } } },
    album: { id: '123', attributes: { name: '恢复后的专辑', artistName: '专辑歌手', trackCount: 3, releaseDate: '2026-01-01', recordLabel: 'Label', upc: '1234567' }, relationships: { tracks: { data: [] } } },
    lyrics: '<tt itunes:timing="Word"><body><div><p><span begin="00:01.000" end="00:02.000">原文 가사</span></p></div></body></tt>',
  };
}
function fixture(t, ext = '.m4a', codec = 'alac', front = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-retag-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '01. 缺失标签' + ext);
  command(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', codec, '-metadata', 'comment=keep this comment', ...(front ? ['-movflags', '+faststart'] : []), file]);
  return { dir, file };
}

test('restore M4A tags and verbatim TTML, preserve metadata and both motion attachments, without repeat growth', async (t) => {
  for (const front of [false, true]) await t.test(front ? 'front moov' : 'tail moov', async (t) => {
    const { dir, file } = fixture(t, '.m4a', 'alac', front);
    for (const shape of ['square', 'tall']) command(['-f', 'lavfi', '-i', 'color=c=red:s=32x32:r=24:d=0.5', '-c:v', 'libx264', path.join(dir, shape + '_animated_artwork.mp4')]);
    await attachTrack(file, options);
    const audio = await audioHash(file, options), originalArt = await listArtwork(file);
    const originalTags = new Map(ilst((await movie(file)).moov).map((b) => [tagKey(b), b]));
    const cover = path.join(dir, 'cover.jpg');
    command(['-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', cover]);
    const server = http.createServer((_q, r) => { r.setHeader('content-type', 'image/jpeg'); r.end(fs.readFileSync(cover)); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
    const url = 'https://music.apple.com/cn/song/6816842009', m = metadata(url, `http://127.0.0.1:${server.address().port}/cover`);
    const result = await refresh(file, url, { ...options, fetchMetadata: async () => m });
    assert.deepEqual(result.warnings, []);
    assert.equal(await audioHash(file, options), audio);
    const read = await inspect(file); assert.equal(read.title, m.song.attributes.name); assert.equal(read.sourceUrl, url);
    const tags = new Map(ilst((await movie(file)).moov).map((b) => [tagKey(b), b]));
    assert.equal(tagText(tags.get('©lyr')), m.lyrics);
    assert.ok(tags.get('©cmt').equals(originalTags.get('©cmt')), 'unrelated comment preserved byte for byte');
    assert.ok(tags.has('covr'));
    for (const a of originalArt) {
      const output = path.join(dir, a.layout + '-extracted.mp4'); await extractArtwork(file, a.layout, output);
      assert.equal(await fileHash(output), a.sha256);
    }
    const size = fs.statSync(file).size;
    await refresh(file, url, { ...options, fetchMetadata: async () => m });
    assert.equal(fs.statSync(file).size, size, 'repeated retagging does not accumulate old moov boxes');
    assert.equal((await listArtwork(file)).length, 2);
  });
});

test('tagless audio and converted FLAC/MP3 can be retagged without changing encoded audio', async (t) => {
  for (const [ext, codec] of [['.m4a', 'aac'], ['.flac', 'flac'], ['.mp3', 'libmp3lame']]) await t.test(ext, async (t) => {
    const { file } = fixture(t, ext, codec);
    const audio = await audioHash(file, options);
    await refresh(file, 'https://music.apple.com/cn/song/456', { ...options, fetchMetadata: async (url) => metadata(url) });
    assert.equal(await audioHash(file, options), audio);
    if (ext === '.m4a') assert.equal((await inspect(file)).title, '恢复后的歌曲');
  });
});

test('API failure, invalid identity, corrupt audio and concurrent changes keep the original file', async (t) => {
  const { file } = fixture(t);
  const before = await fileHash(file);
  await assert.rejects(refresh(file, 'https://music.apple.com/cn/song/456', { ...options, fetchMetadata: async () => { throw Error('network failed'); } }), /network failed/);
  assert.equal(await fileHash(file), before);
  await assert.rejects(refresh(file, 'https://example.com/song/456', options));
  assert.equal(await fileHash(file), before);
  await assert.rejects(refresh(file, 'https://music.apple.com/cn/song/456', { ...options, fetchMetadata: async (url) => { fs.appendFileSync(file, Buffer.from([0])); return metadata(url); } }), /变化/);
  const changed = await fileHash(file); assert.notEqual(changed, before);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.part')).length, 0);
  const corrupt = fixture(t).file;
  const bytes = fs.readFileSync(corrupt), mdat = (await movie(corrupt)).top.find((p) => p.type === 'mdat');
  bytes.fill(0xff, mdat.start + mdat.header, mdat.end); fs.writeFileSync(corrupt, bytes);
  const corruptHash = await fileHash(corrupt);
  await assert.rejects(refresh(corrupt, 'https://music.apple.com/cn/song/456', { ...options, fetchMetadata: async (url) => metadata(url) }));
  assert.equal(await fileHash(corrupt), corruptHash, 'failed audio verification does not publish a changed file');
});

test('missing fresh lyrics/cover retains old values and returns a visible warning', async (t) => {
  const { file } = fixture(t), url = 'https://music.apple.com/cn/song/456';
  await refresh(file, url, { ...options, fetchMetadata: async () => metadata(url) });
  const m = metadata(url); m.lyrics = ''; m.warnings.push('歌词获取失败，已保留原歌词');
  const result = await refresh(file, url, { ...options, fetchMetadata: async () => m });
  assert.match(result.warnings[0], /保留原歌词/);
  const tags = new Map(ilst((await movie(file)).moov).map((b) => [tagKey(b), b]));
  assert.equal(tagText(tags.get('©lyr')), metadata(url).lyrics);
});

test('only concrete Apple Music song URLs are accepted', () => {
  assert.equal(validateUrl('https://music.apple.com/cn/album/album/123?i=456'), 'https://music.apple.com/cn/album/album/123?i=456');
  for (const url of ['https://music.apple.com/cn/album/123', 'file:///tmp/song/456', 'https://evil.example/song/456', 'https://user:pass@music.apple.com/song/456']) assert.throws(() => validateUrl(url));
});

test('a locked destination keeps the original and removes the pending replacement', async (t) => {
  const { file } = fixture(t), before = await fileHash(file);
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    if (to === file) throw Object.assign(Error('locked'), { code: 'EBUSY' });
    return rename(from, to);
  };
  try {
    await assert.rejects(refresh(file, 'https://music.apple.com/cn/song/456', { ...options, fetchMetadata: async (url) => metadata(url) }), /占用.*原文件已保留/);
  } finally { fs.promises.rename = rename; }
  assert.equal(await fileHash(file), before);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.part')).length, 0);
});

test('album candidates use existing metadata, reject conflicts and leave ambiguous editions for selection', () => {
  const local = { title: '八芒星ダンス', artist: 'Ave Mujica', album: 'Ave Música', isrc: 'JPR123', trackNumber: 10, durationInMillis: 200000 };
  const good = { id: '1', name: local.title, artistName: local.artist, albumName: local.album, isrc: local.isrc, trackNumber: 10, durationInMillis: 200000, url: 'https://music.apple.com/jp/song/1' };
  const other = { ...good, id: '2', name: 'Other song', isrc: 'DIFFERENT', url: 'https://music.apple.com/jp/song/2' };
  assert.equal(rankCandidates(local, [other, good]).suggestedUrl, good.url);
  assert.equal(rankCandidates(local, [{ ...good, isrc: 'DIFFERENT' }]).suggestedUrl, '');
  assert.equal(rankCandidates(local, [good, { ...good, id: '3', albumName: 'Another edition', url: 'https://music.apple.com/jp/song/3' }]).suggestedUrl, '');
  assert.equal(rankCandidates({ title: 'missing song' }, [good, other]).suggestedUrl, '');
  const withoutISRC = { ...local, isrc: '' };
  assert.equal(rankCandidates(withoutISRC, [other, good]).suggestedUrl, good.url);
  assert.equal(rankCandidates(withoutISRC, [{ ...good, durationInMillis: 250000 }]).suggestedUrl, '');
  assert.equal(validateSourceUrl('https://music.apple.com/jp/album/test/123'), 'https://music.apple.com/jp/album/test/123');
  assert.throws(() => validateSourceUrl('https://evil.example/album/123'));
});

test('no download history is needed to match a user album URL to embedded tags', async (t) => {
  const { file } = fixture(t), songUrl = 'https://music.apple.com/cn/song/6816842009';
  await refresh(file, songUrl, { ...options, fetchMetadata: async () => metadata(songUrl) });
  const before = await fileHash(file);
  const result = await match(file, 'https://music.apple.com/jp/album/test/123', { ...options, fetchCandidates: async () => ({ candidates: [
    { id: 'other', name: 'Other song', artistName: 'Other artist', albumName: 'Other album', isrc: 'OTHER', url: 'https://music.apple.com/jp/song/2' },
    { id: '6816842009', name: '恢复后的歌曲', artistName: '歌手', albumName: '恢复后的专辑', isrc: 'TEST123', trackNumber: 2, url: 'https://music.apple.com/jp/song/6816842009' },
  ] }) });
  assert.equal(result.suggestedUrl, 'https://music.apple.com/jp/song/6816842009');
  assert.equal(result.local.trackNumber, 2); assert.equal(result.local.isrc, 'TEST123');
  assert.ok(result.local.durationInMillis > 1900 && result.local.durationInMillis < 2200);
  assert.equal(await fileHash(file), before, 'matching alone does not write to the song');
});

test('fill missing fields preserves existing tags and audio while adding lyrics, composer and artwork', async (t) => {
  const { file, dir } = fixture(t), url = 'https://music.apple.com/cn/song/6816842009';
  const first = metadata(url); first.lyrics = ''; first.song.attributes.composerName = '';
  await refresh(file, url, { ...options, fetchMetadata: async () => first });
  const before = await audioHash(file, options);
  const cover = path.join(dir, 'cover.jpg'); command(['-f', 'lavfi', '-i', 'color=c=red:s=32x32', '-frames:v', '1', cover]);
  let requests = 0;
  const server = http.createServer((_q, r) => { requests++; r.end(fs.readFileSync(cover)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const fresh = metadata(url, `http://127.0.0.1:${server.address().port}/cover`); fresh.song.attributes.name = '不要覆盖现有歌名'; fresh.album.attributes.name = '不要覆盖现有专辑';
  await refresh(file, url, { ...options, mode: 'fill-missing', fetchMetadata: async () => fresh });
  let tags = new Map(ilst((await movie(file)).moov).map((b) => [tagKey(b), b]));
  assert.equal(tagText(tags.get('©nam')), first.song.attributes.name); assert.equal(tagText(tags.get('©alb')), first.album.attributes.name);
  assert.equal(tagText(tags.get('©lyr')), fresh.lyrics); assert.equal(tagText(tags.get('©wrt')), fresh.song.attributes.composerName); assert.ok(tags.has('covr'));
  assert.equal(await audioHash(file, options), before);
  const previousLyrics = tagText(tags.get('©lyr')); fresh.lyrics = '不要覆盖已有歌词';
  await refresh(file, url, { ...options, mode: 'fill-missing', fetchMetadata: async () => fresh });
  tags = new Map(ilst((await movie(file)).moov).map((b) => [tagKey(b), b]));
  assert.equal(tagText(tags.get('©lyr')), previousLyrics); assert.equal(requests, 1, 'existing artwork is retained without another cover request');
});

test('FLAC and MP3 inspect existing metadata for matching and only fill absent values', async (t) => {
  for (const [ext, codec] of [['.flac', 'flac'], ['.mp3', 'libmp3lame']]) await t.test(ext, async (t) => {
    const { file } = fixture(t, ext, codec), url = 'https://music.apple.com/cn/song/6816842009';
    const first = metadata(url); first.lyrics = '';
    await refresh(file, url, { ...options, fetchMetadata: async () => first });
    const before = await audioHash(file, options), fresh = metadata(url); fresh.song.attributes.name = '不同歌名';
    await refresh(file, url, { ...options, mode: 'fill-missing', fetchMetadata: async () => fresh });
    const info = await inspect(file, options); assert.equal(info.title, first.song.attributes.name); assert.equal(info.isrc, 'TEST123'); assert.equal(info.trackNumber, 2); assert.ok(info.durationInMillis > 1900);
    assert.equal(await audioHash(file, options), before);
  });
});
