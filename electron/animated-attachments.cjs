// AMDL motion artwork attachments in standard ISO BMFF UUID boxes. They are
// deliberately not video tracks: existing music players can ignore them.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { run, audioHash, fileHash } = require('./animated-video.cjs');
const UUID = Buffer.from('0c4d65f16c1d4fd39d468abdb482934e', 'hex');

async function scan(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const boxes = [];
    for (let offset = 0; offset < size;) {
      const header = Buffer.alloc(16);
      if ((await handle.read(header, 0, 8, offset)).bytesRead !== 8) throw new Error('MP4 box header truncated');
      const shortSize = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let length = shortSize || size - offset;
      let headerSize = 8;
      if (shortSize === 1) {
        if ((await handle.read(header, 8, 8, offset + 8)).bytesRead !== 8) throw new Error('MP4 extended header truncated');
        const large = header.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('MP4 box too large');
        length = Number(large);
        headerSize = 16;
      }
      if (length < headerSize || offset + length > size) throw new Error('Invalid MP4 box length');
      const box = { offset, length, type, shortSize, headerSize };
      if (type === 'uuid' && length >= headerSize + 20) {
        const prefix = Buffer.alloc(20);
        await handle.read(prefix, 0, 20, offset + headerSize);
        if (prefix.subarray(0, 16).equals(UUID)) {
          const metadataLength = prefix.readUInt32BE(16);
          if (metadataLength > 4096 || metadataLength > length - headerSize - 20) throw new Error('Invalid motion attachment metadata');
          const json = Buffer.alloc(metadataLength);
          await handle.read(json, 0, metadataLength, offset + headerSize + 20);
          const metadata = JSON.parse(json.toString('utf8'));
          if (metadata.schema !== 'amdl-motion/1' || !['square', 'tall'].includes(metadata.layout) ||
              metadata.mime !== 'video/mp4' || !/^[a-f0-9]{64}$/.test(metadata.sha256) ||
              metadata.length !== length - headerSize - 20 - metadataLength) throw new Error('Invalid motion attachment');
          box.artwork = { ...metadata, offset: offset + headerSize + 20 + metadataLength };
        }
      }
      boxes.push(box);
      offset += length;
    }
    return boxes;
  } finally { await handle.close(); }
}

async function listArtwork(file) {
  const result = new Map();
  for (const box of await scan(file)) if (box.artwork) result.set(box.artwork.layout, box.artwork);
  return [...result.values()];
}

async function hashRange(file, start, length) {
  const hash = crypto.createHash('sha256');
  for await (const data of fs.createReadStream(file, { start, end: start + length - 1 })) hash.update(data);
  return hash.digest('hex');
}

async function extractArtwork(file, layout, destination) {
  const artwork = (await listArtwork(file)).find((entry) => entry.layout === layout);
  if (!artwork) throw new Error('Animated artwork attachment not found');
  if (await hashRange(file, artwork.offset, artwork.length) !== artwork.sha256) throw new Error('Animated artwork attachment checksum failed');
  const { pipeline } = require('node:stream/promises');
  await pipeline(fs.createReadStream(file, { start: artwork.offset, end: artwork.offset + artwork.length - 1 }),
    fs.createWriteStream(destination, { flags: 'wx' }));
  return artwork;
}

async function attachTrack(audio, options = {}) {
  const check = () => options.signal?.throwIfAborted();
  check();
  const videos = [];
  for (const layout of ['square', 'tall']) {
    const file = path.join(path.dirname(audio), `${layout}_animated_artwork.mp4`);
    try { if ((await fsp.stat(file)).isFile()) videos.push({ layout, file }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!videos.length) {
    if (options.requireArtwork) throw new Error('已发现动态封面，但未保存可用的 MP4');
    options.log?.(`「${path.basename(audio)}」没有动态封面，保留原音频格式。`);
    return null;
  }
  if (!['.m4a', '.mp4', '.m4b'].includes(path.extname(audio).toLowerCase())) throw new Error('动态封面附件目前支持 M4A/MP4 音频');
  const boxes = await scan(audio);
  if (!boxes.some((box) => box.type === 'moov') || !boxes.some((box) => box.type === 'mdat')) throw new Error('无效的 MP4 音频容器');
  // Only trim our trailing attachments. Every original metadata/media offset
  // stays unchanged; unknown third-party boxes are retained verbatim.
  let baseLength = (await fsp.stat(audio)).size;
  for (let i = boxes.length - 1; i >= 0 && boxes[i].artwork; i--) baseLength = boxes[i].offset;
  const sourceHash = await fileHash(audio);
  const expectedAudio = await audioHash(audio, options);
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'am-motion-attach-'));
  const local = path.join(workspace, 'song.m4a');
  let pending;
  try {
    options.log?.(`正在将 ${videos.length} 份原始 MP4 内嵌为附件，保留歌曲音轨和全部原标签：${path.basename(audio)}`);
    await fsp.copyFile(audio, local);
    if (await fileHash(local) !== sourceHash) throw new Error('音频暂存校验失败');
    await fsp.truncate(local, baseLength);
    const handle = await fsp.open(local, 'r+');
    try {
      for (const box of boxes.filter((box) => box.offset < baseLength && box.shortSize === 0)) {
        if (box.length > 0xffffffff) throw new Error('暂不支持超过 4GB 且未声明长度的 MP4 box');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(box.length);
        await handle.write(length, 0, 4, box.offset);
      }
    } finally { await handle.close(); }
    const preferred = videos.some((v) => v.layout === options.layout) ? options.layout : 'square';
    const defaultLayout = videos.some((v) => v.layout === preferred) ? preferred : videos[0].layout;
    for (const video of videos) {
      check();
      await run(options.ffmpeg || 'ffmpeg', ['-xerror', '-err_detect', 'explode', '-i', video.file, '-map', '0:v:0', '-f', 'null', '-'], options);
      const length = (await fsp.stat(video.file)).size;
      const metadata = Buffer.from(JSON.stringify({ schema: 'amdl-motion/1', layout: video.layout, default: video.layout === defaultLayout,
        mime: 'video/mp4', loop: true, length, sha256: await fileHash(video.file) }));
      const header = Buffer.alloc(36);
      header.writeUInt32BE(1, 0);
      header.write('uuid', 4, 'latin1');
      header.writeBigUInt64BE(BigInt(36 + metadata.length + length), 8);
      UUID.copy(header, 16);
      header.writeUInt32BE(metadata.length, 32);
      await fsp.appendFile(local, Buffer.concat([header, metadata]));
      const { pipeline } = require('node:stream/promises');
      await pipeline(fs.createReadStream(video.file), fs.createWriteStream(local, { flags: 'a' }), { signal: options.signal });
    }
    const embedded = await listArtwork(local);
    if (embedded.length !== videos.length) throw new Error('动态封面附件数量不一致');
    for (const attachment of embedded) {
      if (await hashRange(local, attachment.offset, attachment.length) !== attachment.sha256) throw new Error('动态封面附件校验失败');
    }
    await run(options.ffmpeg || 'ffmpeg', ['-xerror', '-err_detect', 'explode', '-i', local, '-map', '0:a:0', '-f', 'null', '-'], options);
    if (await audioHash(local, options) !== expectedAudio) throw new Error('内嵌后音频数据不一致');
    check();
    pending = path.join(path.dirname(audio), `.am-motion-${crypto.randomUUID()}.part`);
    await fsp.copyFile(local, pending, fs.constants.COPYFILE_EXCL);
    const output = await fsp.open(pending, 'r+');
    try { await output.sync(); } finally { await output.close(); }
    if (await fileHash(local) !== await fileHash(pending)) throw new Error('歌曲传输校验失败');
    if (await fileHash(audio) !== sourceHash) throw new Error('原歌曲已被其他程序修改，已保留原文件');
    check();
    await fsp.rename(pending, audio);
    pending = null;
    options.log?.(`动态封面附件内嵌完成，完整音频、原始视频和传输校验通过：${audio}`);
    return audio;
  } finally {
    if (pending) await fsp.rm(pending, { force: true }).catch(() => {});
    await fsp.rm(workspace, { recursive: true, force: true });
  }
}

module.exports = { attachTrack, listArtwork, extractArtwork, UUID };
