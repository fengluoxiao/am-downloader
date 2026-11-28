const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { mergeTrack, mergeReceipts, audioHash } = require('../electron/animated-video.cjs');
const { attachTrack, listArtwork, extractArtwork } = require('../electron/animated-attachments.cjs');
const { migrateConfig } = require('../electron/wrapper-lite.cjs');
const yaml = require('js-yaml');

const portable = path.join(process.env.APPDATA || os.homedir(), 'am-atmos-downloader-gui/tools/ffmpeg/ffmpeg.exe');
const ffmpeg = process.env.AM_TEST_FFMPEG || (fs.existsSync(portable) ? portable : 'ffmpeg');
const available = spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status === 0;
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function command(args) {
  const r = spawnSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 30000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stdout;
}
function videoInfo(file) {
  const r = spawnSync(ffmpeg, ['-nostdin', '-hide_banner', '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-'], { windowsHide: true });
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stderr.toString().split(/\r?\n/).filter((line) => /Stream #0:\d+.*Video:/.test(line));
}
function fixture(t, codec = 'alac') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-motion-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audio = path.join(dir, `01. 中文歌曲 (${codec}).m4a`);
  command(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.25', '-ar', '48000', '-ac', '2', '-c:a', codec, '-metadata', 'title=中文歌曲', '-f', 'mp4', audio]);
  for (const [layout, size, color] of [['square', '96x96', 'red'], ['tall', '72x96', 'blue']]) {
    command(['-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=24:d=0.5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, `${layout}_animated_artwork.mp4`)]);
  }
  return { dir, audio };
}

test('merge setting enables MP4 artwork download and keeps the selected layout', () => {
  const raw = 'merge-animated-artwork: true\nanimated-artwork-layout: tall\nsave-animated-artwork: false\nemby-animated-artwork: false\n';
  const converted = migrateConfig(raw);
  assert.deepEqual(yaml.load(converted)['animated-artwork-layout'], 'tall');
  assert.equal(yaml.load(converted)['save-animated-artwork'], true);
  assert.equal(yaml.load(converted)['emby-animated-artwork'], false);
  assert.equal(migrateConfig(converted), converted);
  assert.equal(yaml.load(migrateConfig(''))['animated-artwork-layout'], 'square');
  assert.equal(yaml.load(migrateConfig(''))['merge-animated-artwork'], false);
  assert.equal(yaml.load(migrateConfig(''))['animated-artwork-storage'], 'attachment');
  assert.equal(yaml.load(fs.readFileSync(path.join(__dirname, '../build-res/repo/config.yaml'), 'utf8'))['merge-animated-artwork'], false);
});

test('both artwork tracks loop through the song and retain ALAC/AAC/E-AC-3 packets', { skip: !available }, async (t) => {
  for (const codec of ['alac', 'aac', 'eac3']) await t.test(codec, async (t) => {
    const { audio } = fixture(t, codec);
    const original = hash(audio);
    const merged = await mergeTrack(audio, { ffmpeg });
    assert.equal(merged, audio.replace(/\.m4a$/, '.mp4'));
    const info = videoInfo(merged);
    assert.match(info[0], /96x96.*\(default\)/);
    assert.doesNotMatch(info[1], /\(default\)/);
    assert.equal(hash(audio), original);
    assert.equal(await audioHash(audio, { ffmpeg }), await audioHash(merged, { ffmpeg }));
    const picture = command(['-i', merged, '-map', '0:v:0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.equal(picture.length, 96 * 96, 'square dimensions retained');
    assert.equal(command(['-i', merged, '-map', '0:v:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).length, 72 * 96, 'tall dimensions retained in the same file');
    const decoded = command(['-i', merged, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.ok(decoded.length / (96 * 96) >= 53, 'animation covers the song within one video frame of rounding');
    const tall = command(['-i', merged, '-map', '0:v:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.ok(tall.length / (72 * 96) >= 53, 'second animation loops too');
    const checksum = hash(merged);
    assert.equal(await mergeTrack(audio, { ffmpeg }), merged, 'reuse a verified existing output');
    assert.equal(hash(merged), checksum);
  });
});

test('tall preference, fallback and album receipts replace audio with the verified song MP4', { skip: !available }, async (t) => {
  const { audio, dir } = fixture(t);
  const logs = [];
  const options = { ffmpeg, layout: 'tall', storage: 'video-tracks', log: (s) => logs.push(s) };
  const item = { url: 'https://music.apple.com/song/1', mode: 'alac', song: true, files: [audio] };
  const album = { url: 'https://music.apple.com/album/2', mode: 'alac', song: false, files: [audio], trackUrls: [item.url] };
  const expectedAudio = await audioHash(audio, { ffmpeg });
  const file = await mergeTrack(audio, options);
  assert.equal(file, audio.replace(/\.m4a$/, '.mp4'));
  assert.doesNotMatch(videoInfo(file)[0], /\(default\)/);
  assert.match(videoInfo(file)[1], /72x96.*\(default\)/);
  assert.equal(command(['-i', file, '-map', '0:v:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).length, 72 * 96);
  fs.unlinkSync(path.join(dir, 'square_animated_artwork.mp4'));
  assert.equal(await mergeTrack(audio, { ...options, layout: 'square' }), file);
  assert.ok(logs.some((s) => s.includes('改用竖版')));
  const result = await mergeReceipts([item, album], options);
  assert.equal(result.failures, 0);
  assert.deepEqual(result.downloaded[0].files, [file]);
  assert.deepEqual(result.downloaded[1].files, [file]);
  assert.equal(fs.existsSync(audio), false);
  assert.equal(await audioHash(file, { ffmpeg }), expectedAudio);
});

test('missing cover, broken cover, cancellation and mismatched existing output do not damage audio', { skip: !available }, async (t) => {
  const { audio, dir } = fixture(t);
  const original = hash(audio);
  const square = path.join(dir, 'square_animated_artwork.mp4');
  fs.unlinkSync(path.join(dir, 'tall_animated_artwork.mp4'));
  const bytes = fs.readFileSync(square);
  fs.unlinkSync(square);
  assert.equal(await mergeTrack(audio, { ffmpeg }), null);
  assert.deepEqual((await mergeReceipts([{ url: 'song', files: [audio] }], { ffmpeg })).downloaded[0].files, [audio]);
  assert.equal(fs.existsSync(audio), true);
  await assert.rejects(mergeTrack(audio, { ffmpeg, requireArtwork: true }), /未保存可用的 MP4/);
  fs.writeFileSync(square, 'truncated video');
  const result = await mergeReceipts([{ url: 'song', files: [audio] }, { trackUrls: ['song'] }], { ffmpeg });
  assert.equal(result.failures, 1);
  assert.deepEqual(result.downloaded, []);
  fs.writeFileSync(square, bytes);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(mergeTrack(audio, { ffmpeg, signal: controller.signal }));
  const running = new AbortController();
  await assert.rejects(mergeTrack(audio, { ffmpeg, signal: running.signal, onProcess: () => running.abort() }));
  const destination = path.join(dir, `${path.parse(audio).name}.mp4`);
  fs.writeFileSync(destination, 'keep existing destination');
  await assert.rejects(mergeTrack(audio, { ffmpeg }));
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep existing destination');
  assert.equal(hash(audio), original);
  assert.equal(fs.readdirSync(dir).some((file) => file.endsWith('.part')), false);
});

test('attachment mode keeps the song audio-only, preserves every original metadata byte and both original MP4s', { skip: !available }, async (t) => {
  for (const codec of ['alac', 'aac', 'eac3']) await t.test(codec, async (t) => {
    const { audio, dir } = fixture(t, codec);
    const original = fs.readFileSync(audio);
    const encoded = await audioHash(audio, { ffmpeg });
    const item = { url: 'song:1', files: [audio] };
    const result = await mergeReceipts([item], { ffmpeg, storage: 'attachment', layout: 'tall' });
    assert.equal(result.failures, 0);
    assert.deepEqual(result.downloaded[0].files, [audio]);
    assert.deepEqual(fs.readFileSync(audio).subarray(0, original.length), original, 'all original atoms and tags retained byte for byte');
    assert.deepEqual(videoInfo(audio), [], 'no video streams added to the song');
    assert.equal(await audioHash(audio, { ffmpeg }), encoded);
    const attachments = await listArtwork(audio);
    assert.equal(attachments.length, 2);
    assert.equal(attachments.find((a) => a.default).layout, 'tall');
    for (const shape of ['square', 'tall']) {
      const extracted = path.join(dir, `extracted-${shape}.mp4`);
      await extractArtwork(audio, shape, extracted);
      assert.equal(hash(extracted), hash(path.join(dir, `${shape}_animated_artwork.mp4`)));
    }
    const first = hash(audio);
    await attachTrack(audio, { ffmpeg, layout: 'tall' });
    assert.equal(hash(audio), first, 'repeat attachment does not bloat the file');
  });
});

test('attachment mode preserves static embedded artwork and music tags', { skip: !available }, async (t) => {
  const { audio, dir } = fixture(t);
  const cover = path.join(dir, 'cover.png');
  command(['-f', 'lavfi', '-i', 'color=c=green:s=32x32:d=0.1', '-frames:v', '1', cover]);
  const tagged = path.join(dir, 'tagged.m4a');
  command(['-i', audio, '-i', cover, '-map', '0:a:0', '-map', '1:v:0', '-c', 'copy', '-disposition:v:0', 'attached_pic',
    '-metadata', 'title=中文歌名', '-metadata', 'artist=歌手', '-metadata', 'album=专辑', '-metadata', 'album_artist=专辑歌手',
    '-metadata', 'composer=作曲', '-metadata', 'date=2026', '-metadata', 'track=3/12', '-metadata', 'disc=1/2', '-metadata', 'lyrics=完整歌词',
    '-metadata', 'media_type=1', tagged]);
  const original = fs.readFileSync(tagged);
  await attachTrack(tagged, { ffmpeg });
  assert.deepEqual(fs.readFileSync(tagged).subarray(0, original.length), original);
  assert.equal(videoInfo(tagged).length, 1);
  assert.match(videoInfo(tagged)[0], /attached pic/);
  const image = command(['-i', tagged, '-map', '0:v:0', '-frames:v', '1', '-c', 'copy', '-f', 'image2pipe', '-']);
  assert.deepEqual(image, fs.readFileSync(cover));
});
