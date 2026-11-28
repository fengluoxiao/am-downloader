const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

function cancelled(signal) { signal?.throwIfAborted(); }

function run(ffmpeg, args, { env, signal, onProcess } = {}) {
  cancelled(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-nostdin', '-v', 'error', ...args], {
      env, signal, windowsHide: true, detached: process.platform !== 'win32',
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (s) => { stdout = (stdout + s).slice(-65536); });
    child.stderr.on('data', (s) => { stderr = (stderr + s).slice(-16384); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (signal?.aborted) { reject(signal.reason || new Error('合并已取消')); return; }
      if (code !== 0 || stderr.trim()) {
        reject(new Error(`FFmpeg ${code}: ${stderr.trim() || '进程未正常完成'}`));
      } else resolve(stdout);
    });
    onProcess?.(child);
  });
}

// Hash compressed packets, not decoded samples: stream copy must retain every
// audio packet, including the end of the song and opaque Dolby/JOC payloads.
async function audioHash(file, options) {
  const text = await run(options.ffmpeg || 'ffmpeg', [
    '-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-hash', 'sha256', '-',
  ], options);
  const hash = text.match(/^SHA256=([a-f0-9]{64})\s*$/im)?.[1];
  if (!hash) throw new Error('未能核对完整音频数据');
  return hash.toLowerCase();
}

async function verify(file, expectedAudioHash, options, videoCount) {
  const maps = Array.from({ length: videoCount }, (_, i) => ['-map', `0:v:${i}`]).flat();
  await run(options.ffmpeg || 'ffmpeg', [
    '-xerror', '-err_detect', 'explode', '-i', file,
    ...maps, '-map', '0:a:0', '-f', 'null', '-',
  ], options);
  if (await audioHash(file, options) !== expectedAudioHash) {
    throw new Error('合并后音频数据不一致，未保存合并文件');
  }
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

async function exists(file) {
  try { return (await fsp.stat(file)).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function mergeTrack(audio, options = {}) {
  const preferred = options.layout === 'tall' ? 'tall' : 'square';
  const videos = [];
  for (const candidate of ['square', 'tall']) {
    const file = path.join(path.dirname(audio), `${candidate}_animated_artwork.mp4`);
    if (await exists(file)) videos.push({ layout: candidate, file });
  }
  if (!videos.length) {
    if (options.requireArtwork) throw new Error('已发现动态封面，但下载器未保存可用的 MP4，请重试');
    options.log?.(`「${path.basename(audio)}」没有可用的动态封面，保留原音频。`);
    return null;
  }
  const selected = videos.findIndex((v) => v.layout === preferred);
  const defaultIndex = selected < 0 ? 0 : selected;
  if (selected < 0) options.log?.(`所选默认画幅不可用，改用${videos[0].layout === 'square' ? '方形' : '竖版'}动态封面。`);
  const destination = path.join(path.dirname(audio), `${path.parse(audio).name}.mp4`);
  cancelled(options.signal);
  const expected = await audioHash(audio, options);
  if (await exists(destination)) {
    await verify(destination, expected, options, videos.length);
    options.log?.(`已核对现有合并文件：${path.basename(destination)}`);
    return destination;
  }
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'am-motion-'));
  const local = path.join(workspace, 'merged.mp4');
  let pending;
  try {
    options.log?.(`正在合并 ${videos.length} 条动态封面视频轨：${path.basename(audio)}（音频、视频均保持原编码）`);
    const inputs = videos.flatMap((v) => ['-stream_loop', '-1', '-i', v.file]);
    const maps = videos.flatMap((_v, i) => ['-map', `${i}:v:0`]);
    const metadata = videos.flatMap((v, i) => [
      `-disposition:v:${i}`, i === defaultIndex ? 'default' : '0',
      `-metadata:s:v:${i}`, `handler_name=${v.layout === 'square' ? '方形' : '竖版'}动态封面`,
      `-metadata:s:v:${i}`, `title=${v.layout === 'square' ? '方形' : '竖版'}动态封面`,
    ]);
    await run(options.ffmpeg || 'ffmpeg', [
      ...inputs, '-i', audio, ...maps, '-map', `${videos.length}:a:0`,
      '-map_metadata', String(videos.length), '-map_chapters', String(videos.length),
      ...metadata, '-c', 'copy', '-shortest', '-movflags', '+faststart', local,
    ], options);
    await verify(local, expected, options, videos.length);
    cancelled(options.signal);
    // Only complete, verified files get the final name on the NAS. Keep the
    // original audio and any existing destination intact on every failure.
    pending = path.join(path.dirname(destination), `.am-motion-${crypto.randomUUID()}.part`);
    await fsp.copyFile(local, pending, fs.constants.COPYFILE_EXCL);
    const handle = await fsp.open(pending, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    if (await fileHash(local) !== await fileHash(pending)) throw new Error('合并文件传输校验失败');
    cancelled(options.signal);
    if (await exists(destination)) throw new Error(`目标文件已存在，保留原文件：${destination}`);
    await fsp.rename(pending, destination);
    pending = null;
    options.log?.(`动态封面合并完成，完整解码及音频数据核对通过：${destination}`);
    return destination;
  } finally {
    if (pending) await fsp.rm(pending, { force: true }).catch(() => {});
    await fsp.rm(workspace, { recursive: true, force: true });
  }
}

async function mergeReceipts(items, options) {
  const tracks = [];
  let failures = 0;
  for (const item of items.filter((item) => !item.trackUrls)) {
    try {
      cancelled(options.signal);
      const files = [];
      const replaced = [];
      for (const audio of item.files || []) {
        const video = options.storage === 'video-tracks' ? await mergeTrack(audio, options)
          : await require('./animated-attachments.cjs').attachTrack(audio, options);
        files.push(video || audio);
        if (video && path.resolve(video) !== path.resolve(audio)) replaced.push(audio);
      }
      // Replace only after every merged output has passed full decode, packet
      // equality and destination transfer checks. Failed/cancelled merges keep
      // the source. History points exclusively to the completed song file.
      for (const audio of replaced) {
        cancelled(options.signal);
        await fsp.unlink(audio);
      }
      tracks.push({ ...item, files: [...new Set(files)] });
    } catch (error) {
      failures++;
      options.log?.(`动态封面合并失败，原音频已保留：${error.message}`);
    }
  }
  const byURL = new Map(tracks.map((item) => [item.url, item]));
  const albums = items.filter((item) => item.trackUrls?.length && item.trackUrls.every((url) => byURL.has(url)))
    .map((item) => ({ ...item, files: item.trackUrls.flatMap((url) => byURL.get(url).files) }));
  return { downloaded: [...tracks, ...albums], failures };
}

module.exports = { mergeTrack, mergeReceipts, audioHash, run, fileHash };
