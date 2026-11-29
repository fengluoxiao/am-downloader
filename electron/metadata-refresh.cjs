const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { run, fileHash, audioHash } = require('./animated-video.cjs');
const { listArtwork } = require('./animated-attachments.cjs');
const SUPPORTED = new Set(['.m4a', '.mp4', '.m4b', '.flac', '.mp3']);
const MP4 = new Set(['.m4a', '.mp4', '.m4b']);
const busy = new Set();

function parts(buffer, start = 0, end = buffer.length) {
  const result = [];
  for (let p = start; p < end;) {
    if (p + 8 > end) throw Error('MP4 元数据不完整');
    let size = buffer.readUInt32BE(p), header = 8;
    if (size === 1) { if (p + 16 > end) throw Error('MP4 box 不完整'); size = Number(buffer.readBigUInt64BE(p + 8)); header = 16; }
    if (size === 0) size = end - p;
    if (!Number.isSafeInteger(size) || size < header || p + size > end) throw Error('无效的 MP4 元数据');
    result.push({ type: buffer.toString('latin1', p + 4, p + 8), start: p, end: p + size, header, size });
    p += size;
  }
  return result;
}
async function movie(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const top = [];
    for (let p = 0; p < size;) {
      const b = Buffer.alloc(16);
      if ((await handle.read(b, 0, Math.min(16, size - p), p)).bytesRead < 8) throw Error('文件头不完整');
      const short = b.readUInt32BE(0), header = short === 1 ? 16 : 8;
      const length = short === 1 ? Number(b.readBigUInt64BE(8)) : short || size - p;
      if (!Number.isSafeInteger(length) || length < header || p + length > size) throw Error('MP4 容器不完整');
      top.push({ type: b.toString('latin1', 4, 8), start: p, end: p + length, size: length, header, short });
      p += length;
    }
    const moovs = top.filter((b) => b.type === 'moov');
    if (moovs.length !== 1 || moovs[0].size > 64 * 1024 * 1024) throw Error('无法读取歌曲元数据');
    const moov = Buffer.alloc(moovs[0].size);
    if ((await handle.read(moov, 0, moov.length, moovs[0].start)).bytesRead !== moov.length) throw Error('元数据读取不完整');
    return { top, moov };
  } finally { await handle.close(); }
}
function box(type, payload) {
  const head = Buffer.alloc(8); head.writeUInt32BE(payload.length + 8); head.write(type, 4, 4, 'latin1');
  return Buffer.concat([head, payload]);
}
function data(type, payload, kind = 1) {
  const flags = Buffer.alloc(8); flags.writeUInt32BE(kind);
  return box(type, box('data', Buffer.concat([flags, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))])));
}
function custom(name, value) {
  return box('----', Buffer.concat([box('mean', Buffer.concat([Buffer.alloc(4), Buffer.from('com.apple.iTunes')])), box('name', Buffer.concat([Buffer.alloc(4), Buffer.from(name)])), box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(String(value))]))]));
}
function tagKey(b) {
  const type = b.toString('latin1', 4, 8);
  if (type !== '----') return type;
  return '----:' + parts(b, 8).filter((p) => p.type === 'mean' || p.type === 'name').map((p) => b.toString('utf8', p.start + p.header + 4, p.end)).join(':');
}
function ilst(moov) {
  let b = moov;
  for (const name of ['udta', 'meta', 'ilst']) {
    const root = parts(b)[0];
    const found = parts(b, root.header + (root.type === 'meta' ? 4 : 0)).find((p) => p.type === name);
    if (!found) return [];
    b = b.subarray(found.start, found.end);
  }
  return parts(b, 8).map((p) => b.subarray(p.start, p.end));
}
function tagText(atom) {
  const value = parts(atom, 8).find((p) => p.type === 'data');
  return value ? atom.toString('utf8', value.start + value.header + 8, value.end) : '';
}
async function ffmetadata(file, options = {}) {
  return new Promise((resolve, reject) => execFile(options.ffmpeg || 'ffmpeg', ['-nostdin', '-hide_banner', '-i', file, '-t', '0', '-f', 'ffmetadata', '-'], {
    env: options.env, windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error) { reject(Error('无法读取歌曲已有的元数据：' + error.message)); return; }
    const tags = {};
    const separator = String.fromCharCode(0);
    for (const line of stdout.replace(/\\\r?\n/g, separator).split(/\r?\n/)) {
      const m = /^([^;#=]+)=(.*)$/.exec(line);
      if (m) tags[m[1].toLowerCase()] = m[2].split(separator).join('\n').replace(/\\([\\=;#])/g, '$1');
    }
    const duration = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(stderr);
    resolve({ tags, cover: /Video:|metadata_block_picture/i.test(stderr + '\n' + stdout), durationInMillis: duration ? (Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000 : undefined });
  }));
}
function mp4Duration(moov) {
  const parent = parts(moov)[0];
  for (const trak of parts(moov, parent.header).filter((p) => p.type === 'trak')) {
    const mdia = parts(moov, trak.start + trak.header, trak.end).find((p) => p.type === 'mdia');
    if (!mdia) continue;
    const entries = parts(moov, mdia.start + mdia.header, mdia.end), hdlr = entries.find((p) => p.type === 'hdlr'), mdhd = entries.find((p) => p.type === 'mdhd');
    if (!hdlr || !mdhd || moov.toString('latin1', hdlr.start + hdlr.header + 8, hdlr.start + hdlr.header + 12) !== 'soun') continue;
    const version = moov[mdhd.start + mdhd.header], offset = mdhd.start + mdhd.header + (version === 1 ? 20 : 12);
    if (offset + (version === 1 ? 12 : 8) > mdhd.end) continue;
    const scale = moov.readUInt32BE(offset), duration = version === 1 ? Number(moov.readBigUInt64BE(offset + 4)) : moov.readUInt32BE(offset + 4);
    if (scale && duration) return duration / scale * 1000;
  }
}
async function inspect(file, options = {}) {
  if (!SUPPORTED.has(path.extname(file).toLowerCase())) throw Error('目前支持 M4A、MP4、M4B、FLAC 和 MP3');
  let title = '', artist = '', album = '', sourceUrl = '', isrc = '', trackNumber, discNumber, durationInMillis;
  if (MP4.has(path.extname(file).toLowerCase())) {
    const moov = (await movie(file)).moov;
    durationInMillis = mp4Duration(moov);
    for (const atom of ilst(moov)) {
      const key = tagKey(atom), text = tagText(atom);
      if (key === '©nam') title = text;
      if (key === '©ART') artist = text;
      if (key === '©alb') album = text;
      if (key === '----:com.apple.iTunes:ISRC') isrc = text;
      if (key === 'trkn' || key === 'disk') { const d = parts(atom, 8).find((p) => p.type === 'data'); if (d && d.end - d.start >= 20) { const n = atom.readUInt16BE(d.start + d.header + 10); if (key === 'trkn') trackNumber = n; else discNumber = n; } }
      if (key === '----:com.apple.iTunes:APPLE_MUSIC_URL') sourceUrl = text;
      if (!sourceUrl && key === 'cnID') { const d = parts(atom, 8).find((p) => p.type === 'data'); if (d && d.end - d.start >= 20) sourceUrl = `https://music.apple.com/song/${atom.readUInt32BE(d.end - 4)}`; }
    }
  } else {
    const current = await ffmetadata(file, options), tags = current.tags;
    title = tags.title || ''; artist = tags.artist || ''; album = tags.album || ''; sourceUrl = tags.apple_music_url || ''; isrc = tags.isrc || tags.tsrc || '';
    trackNumber = parseInt(tags.track, 10) || undefined; discNumber = parseInt(tags.disc, 10) || undefined; durationInMillis = current.durationInMillis;
  }
  return { title, artist, album, sourceUrl, isrc, trackNumber, discNumber, durationInMillis, query: [title || path.parse(file).name.replace(/^\d+[.\s_-]+/, ''), artist].filter(Boolean).join(' ') };
}
function nativeRequest(url, options, candidates = false) {
  const marker = candidates ? 'AM_METADATA_CANDIDATES ' : 'AM_METADATA ';
  return new Promise((resolve, reject) => execFile(options.binary, [candidates ? '--metadata-candidates' : '--metadata-only', url], {
    cwd: options.repo, env: options.env, timeout: 90000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  }, (error, stdout, stderr) => {
    if (error) { reject(Error(`获取元数据失败：${String(stderr || error.message).slice(-2000)}`)); return; }
    const line = stdout.split(/\r?\n/).find((s) => s.startsWith(marker));
    if (!line) { reject(Error(`下载器未返回元数据，请更新程序。${stdout.slice(-1000)}`)); return; }
    try { resolve(JSON.parse(line.slice(marker.length))); } catch { reject(Error('元数据响应无效')); }
  }));
}
const nativeMetadata = (url, options) => nativeRequest(url, options);
function validateSourceUrl(address) {
  const u = new URL(address), segments = u.pathname.split('/').filter(Boolean);
  const kind = segments.includes('song') ? 'song' : segments.includes('album') ? 'album' : '';
  const id = u.searchParams.get('i') || segments.at(-1);
  if (u.protocol !== 'https:' || u.hostname !== 'music.apple.com' || u.username || u.password || !kind || !/^\d+$/.test(id)) throw Error('请提供 Apple Music 单曲或专辑链接');
  return u.href;
}
function rankCandidates(local, candidates) {
  const norm = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const ranked = candidates.map((candidate) => {
    let score = 0; const reasons = [], conflicts = [];
    const equal = (a, b) => !!norm(a) && norm(a) === norm(b);
    const isrc = equal(local.isrc, candidate.isrc), title = equal(local.title, candidate.name), artist = equal(local.artist, candidate.artistName), album = equal(local.album, candidate.albumName);
    if (isrc) { score += 100; reasons.push('ISRC 一致'); }
    else if (local.isrc && candidate.isrc) conflicts.push('ISRC 不同');
    if (title) { score += 40; reasons.push('歌名一致'); } else if (local.title && candidate.name) conflicts.push('歌名不同');
    if (artist) { score += 25; reasons.push('歌手一致'); } else if (local.artist && candidate.artistName) conflicts.push('歌手不同');
    if (album) { score += 20; reasons.push('专辑一致'); } else if (local.album && candidate.albumName) conflicts.push('专辑不同');
    const track = local.trackNumber > 0 && local.trackNumber === candidate.trackNumber;
    if (track) { score += 4; reasons.push('曲序一致'); }
    if (local.discNumber > 0 && local.discNumber === candidate.discNumber) score += 2;
    const delta = local.durationInMillis && candidate.durationInMillis ? Math.abs(local.durationInMillis - candidate.durationInMillis) : null;
    if (delta !== null && delta <= 2000) { score += 8; reasons.push('时长接近'); }
    const durationConflict = delta !== null && delta > 5000;
    if (durationConflict) conflicts.push('时长有差异');
    const strongMatch = isrc || (title && (artist || (album && track)) && (!local.album || album) && !durationConflict && !(local.isrc && candidate.isrc));
    return { ...candidate, score, reasons, conflicts, strongMatch };
  }).sort((a, b) => Number(b.strongMatch) - Number(a.strongMatch) || b.score - a.score);
  const strong = ranked.filter((c) => c.strongMatch);
  return { candidates: ranked, suggestedUrl: strong.length === 1 ? strong[0].url : '' };
}
async function match(file, address, options) {
  const local = await inspect(file, options);
  const response = await (options.fetchCandidates || ((url, opts) => nativeRequest(url, opts, true)))(validateSourceUrl(address), options);
  if (!Array.isArray(response.candidates) || !response.candidates.length) throw Error('链接中没有可匹配的歌曲');
  return { local, ...rankCandidates(local, response.candidates) };
}
function validateUrl(address) {
  const u = new URL(address);
  const id = u.searchParams.get('i') || (u.pathname.split('/').includes('song') ? u.pathname.split('/').at(-1) : '');
  if (u.protocol !== 'https:' || u.hostname !== 'music.apple.com' || u.username || u.password || !/^\d+$/.test(id)) throw Error('请提供 Apple Music 单曲链接，或带 ?i=歌曲编号的专辑链接');
  return u.href;
}
async function coverFor(metadata, warnings) {
  if (!metadata.options?.embedCover) return null;
  let address = metadata.song.attributes.artwork?.url || metadata.album.attributes.artwork?.url;
  if (!address) { warnings.push('未获取到封面，已保留原封面'); return null; }
  const dimensions = /^(\d+)x(\d+)$/.exec(metadata.options.coverSize || '3000x3000');
  address = address.replaceAll('{w}', dimensions?.[1] || '3000').replaceAll('{h}', dimensions?.[2] || '3000');
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    if (Number(response.headers.get('content-length')) > 32 * 1024 * 1024) throw Error('封面过大');
    const image = Buffer.from(await response.arrayBuffer());
    if (image.length > 32 * 1024 * 1024) throw Error('封面过大');
    if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return { bytes: image, kind: 13, ext: '.jpg' };
    if (image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { bytes: image, kind: 14, ext: '.png' };
    throw Error('图片格式不支持');
  } catch (e) { warnings.push(`封面获取失败，已保留原封面：${e.message}`); return null; }
}
function refreshedTags(metadata, cover) {
  const s = metadata.song.attributes, a = metadata.album.attributes, result = [];
  const add = (key, value) => { if (value !== undefined && value !== null && String(value) !== '') result.push(data(key, value)); };
  for (const [key, value] of Object.entries({ '©nam': s.name, '©ART': s.artistName, '©alb': a.name || s.albumName, aART: a.artistName, '©wrt': s.composerName, '©gen': s.genreNames?.[0], '©day': a.releaseDate || s.releaseDate, cprt: a.copyright, '©pub': a.recordLabel, '©lyr': metadata.lyrics })) add(key, value);
  for (const [key, value] of Object.entries({ ISRC: s.isrc, UPC: a.upc, LABEL: a.recordLabel, APPLE_MUSIC_SONG_ID: metadata.song.id, APPLE_MUSIC_URL: metadata.sourceUrl })) if (value) result.push(custom(key, value));
  const number = (key, n, total) => { if (n) { const bytes = Buffer.alloc(8); bytes.writeUInt16BE(n, 2); bytes.writeUInt16BE(total || 0, 4); result.push(data(key, bytes, 0)); } };
  number('trkn', s.trackNumber, a.trackCount);
  const tracks = metadata.album.relationships?.tracks?.data || [];
  number('disk', s.discNumber, Math.max(s.discNumber || 1, ...tracks.map((t) => t.attributes?.discNumber || 1)));
  if (metadata.options?.tagSortOrder) for (const [key, value] of Object.entries({ sonm: s.name, soar: s.artistName, soal: a.name || s.albumName, soaa: a.artistName, soco: s.composerName })) add(key, value);
  result.push(data('rtng', Buffer.from([s.contentRating === 'explicit' ? 4 : s.contentRating === 'clean' ? 2 : 0]), 21));
  result.push(data('cpil', Buffer.from([a.isCompilation ? 1 : 0]), 21));
  if (metadata.options?.tagItunesId) {
    if (/^\d+$/.test(metadata.album.id || '')) { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(metadata.album.id)); result.push(data('plID', bytes, 21)); }
    const artistId = metadata.song.relationships?.artists?.data?.[0]?.id;
    if (/^\d+$/.test(artistId || '') && Number(artistId) <= 0xffffffff) { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(Number(artistId)); result.push(data('atID', bytes, 21)); }
  }
  if (cover) result.push(data('covr', cover.bytes, cover.kind));
  return result;
}
function updatedMovie(moov, incoming) {
  const tags = new Map(ilst(moov).map((b) => [tagKey(b), b]));
  for (const atom of incoming) tags.set(tagKey(atom), atom);
  const replacement = box('ilst', Buffer.concat([...tags.values()]));
  const update = (current, names) => {
    const parent = parts(current)[0], skip = parent.type === 'meta' ? 4 : 0;
    const children = parts(current, parent.header + skip);
    const child = children.find((p) => p.type === names[0]);
    let changed;
    if (names.length === 1) changed = replacement;
    else changed = update(child ? current.subarray(child.start, child.end) : box(names[0], names[0] === 'meta' ? Buffer.alloc(4) : Buffer.alloc(0)), names.slice(1));
    const body = child ? Buffer.concat([current.subarray(parent.header, child.start), changed, current.subarray(child.end)]) : Buffer.concat([current.subarray(parent.header), changed]);
    return box(parent.type, body);
  };
  return update(moov, ['udta', 'meta', 'ilst']);
}
function tagValue(atom) {
  const d = parts(atom, 8).find((p) => p.type === 'data');
  return d ? atom.subarray(d.start + d.header + 8, d.end) : Buffer.alloc(0);
}
function hasTagValue(atom) {
  const key = tagKey(atom), bytes = tagValue(atom);
  if (key === 'trkn' || key === 'disk') return bytes.length >= 4 && bytes.readUInt16BE(2) > 0;
  if (key === 'covr') return bytes.length > 0;
  if (['rtng', 'cpil'].includes(key)) return bytes.length > 0;
  if (['plID', 'atID', 'cnID'].includes(key)) return bytes.some((b) => b !== 0);
  return tagText(atom).trim().length > 0;
}
function onlyMissing(moov, incoming) {
  const existing = new Map(ilst(moov).map((b) => [tagKey(b), b]));
  return incoming.flatMap((atom) => {
    const key = tagKey(atom), old = existing.get(key);
    // The selected catalog binding must survive even when music tags are kept.
    if (['----:com.apple.iTunes:APPLE_MUSIC_URL', '----:com.apple.iTunes:APPLE_MUSIC_SONG_ID'].includes(key)) return [atom];
    if (!old || !hasTagValue(old)) return [atom];
    if (key === 'trkn' || key === 'disk') {
      const value = tagValue(old), fresh = tagValue(atom);
      if (value.length >= 6 && fresh.length >= 6 && value.readUInt16BE(4) === 0 && fresh.readUInt16BE(4) >= value.readUInt16BE(2)) {
        const merged = Buffer.from(value); merged.writeUInt16BE(fresh.readUInt16BE(4), 4); return [data(key, merged, 0)];
      }
    }
    return [];
  });
}
async function writeMovie(file, moov) {
  const original = await movie(file), top = original.top, old = top.find((p) => p.type === 'moov');
  const allMediaBefore = top.filter((p) => p.type === 'mdat').every((p) => p.end <= old.start);
  const handle = await fsp.open(file, 'r+');
  try {
    // Tail metadata can be replaced without moving any media bytes. For a
    // front moov, retain its space as free and put the new moov after the media.
    if (allMediaBefore) {
      const tailFile = `${file}.tail`;
      try {
        const { pipeline } = require('node:stream/promises');
        if ((await handle.stat()).size > old.end) await pipeline(fs.createReadStream(file, { start: old.end }), fs.createWriteStream(tailFile));
        await handle.truncate(old.start); await handle.write(moov, 0, moov.length, old.start);
        if (fs.existsSync(tailFile)) await pipeline(fs.createReadStream(tailFile), fs.createWriteStream(file, { flags: 'a' }));
      } finally { await fsp.rm(tailFile, { force: true }); }
    } else {
      for (const p of top.filter((p) => p.short === 0)) { if (p.size > 0xffffffff) throw Error('暂不支持未声明长度的超大 MP4 box'); const size = Buffer.alloc(4); size.writeUInt32BE(p.size); await handle.write(size, 0, 4, p.start); }
      await handle.write(Buffer.from('free'), 0, 4, old.start + 4);
      await handle.write(moov, 0, moov.length, (await handle.stat()).size);
    }
    await handle.sync();
  } finally { await handle.close(); }
}

async function refresh(file, address, options) {
  const lock = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (busy.has(lock)) throw Error('这首歌正在更新元数据');
  busy.add(lock);
  let workspace, pending;
  try {
    if (!SUPPORTED.has(path.extname(file).toLowerCase()) || !(await fsp.stat(file)).isFile()) throw Error('不支持的歌曲文件');
    const originalHash = await fileHash(file);
    const metadata = await (options.fetchMetadata || nativeMetadata)(validateUrl(address), options);
    if (!metadata.song?.id || !metadata.song.attributes?.name || !metadata.album?.attributes?.name) throw Error('未获取到完整的歌曲和专辑信息');
    const warnings = [...(metadata.warnings || [])];
    const filling = options.mode === 'fill-missing';
    const oldCover = filling && (MP4.has(path.extname(file).toLowerCase())
      ? ilst((await movie(file)).moov).some((b) => tagKey(b) === 'covr' && hasTagValue(b))
      : (await ffmetadata(file, options)).cover);
    const cover = oldCover ? null : await coverFor(metadata, warnings);
    workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'am-retag-'));
    const local = path.join(workspace, 'original' + path.extname(file));
    await fsp.copyFile(file, local);
    if (await fileHash(local) !== originalHash) throw Error('暂存时歌曲已发生变化，请重试');
    const expectedAudio = await audioHash(local, options);
    let completed = local;
    if (MP4.has(path.extname(file).toLowerCase())) {
      const old = await movie(local);
      const incoming = filling ? onlyMissing(old.moov, refreshedTags(metadata, cover)) : refreshedTags(metadata, cover);
      const artwork = await listArtwork(local);
      const beforeTags = ilst(old.moov), replaced = new Set(incoming.map(tagKey));
      await writeMovie(local, updatedMovie(old.moov, incoming));
      const afterTags = new Map(ilst((await movie(local)).moov).map((b) => [tagKey(b), b]));
      for (const atom of [...beforeTags.filter((b) => !replaced.has(tagKey(b))), ...incoming]) if (!atom.equals(afterTags.get(tagKey(atom)) || Buffer.alloc(0))) throw Error('元数据写入校验失败');
      const afterArtwork = await listArtwork(local);
      if (JSON.stringify(artwork.map(({ offset, ...a }) => a)) !== JSON.stringify(afterArtwork.map(({ offset, ...a }) => a))) throw Error('动态封面附件发生变化');
      for (const a of afterArtwork) { const h = crypto.createHash('sha256'); for await (const b of fs.createReadStream(local, { start: a.offset, end: a.offset + a.length - 1 })) h.update(b); if (h.digest('hex') !== a.sha256) throw Error('动态封面附件校验失败'); }
    } else {
      completed = path.join(workspace, 'updated' + path.extname(file));
      const s = metadata.song.attributes, a = metadata.album.attributes;
      const tags = { title: s.name, artist: s.artistName, album: a.name, album_artist: a.artistName, composer: s.composerName, genre: s.genreNames?.[0], date: a.releaseDate, copyright: a.copyright, publisher: a.recordLabel, track: `${s.trackNumber || 1}/${a.trackCount || 1}`, disc: s.discNumber || 1, ISRC: s.isrc, lyrics: metadata.lyrics || undefined, APPLE_MUSIC_URL: metadata.sourceUrl };
      if (filling) {
        const previous = (await ffmetadata(local, options)).tags;
        for (const key of Object.keys(tags)) {
          if (key === 'APPLE_MUSIC_URL') continue;
          const value = previous[key.toLowerCase()] || (key === 'lyrics' ? previous.unsyncedlyrics : '');
          if (value && value.trim()) delete tags[key];
        }
      }
      const args = ['-i', local];
      if (cover) { const image = path.join(workspace, 'cover' + cover.ext); await fsp.writeFile(image, cover.bytes); args.push('-i', image, '-map', '0:a', '-map', '1:v', '-disposition:v:0', 'attached_pic'); } else args.push('-map', '0');
      args.push('-map_metadata', '0', '-c', 'copy');
      for (const [key, value] of Object.entries(tags)) if (value !== undefined && value !== '') args.push('-metadata', `${key}=${value}`);
      args.push(completed); await run(options.ffmpeg || 'ffmpeg', args, options);
    }
    await run(options.ffmpeg || 'ffmpeg', ['-xerror', '-err_detect', 'explode', '-i', completed, '-map', '0:a', '-f', 'null', '-'], options);
    if (await audioHash(completed, options) !== expectedAudio) throw Error('音频数据发生变化，已保留原文件');
    pending = path.join(path.dirname(file), `.am-retag-${crypto.randomUUID()}.part`);
    await fsp.copyFile(completed, pending, fs.constants.COPYFILE_EXCL);
    const handle = await fsp.open(pending, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
    if (await fileHash(pending) !== await fileHash(completed)) throw Error('保存时传输校验失败');
    if (await fileHash(file) !== originalHash) throw Error('歌曲已被其他程序修改，未替换原文件');
    try { await fsp.rename(pending, file); }
    catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw Error('歌曲正被占用或目录不可写。请关闭正在播放的歌曲并检查保存目录后重试，原文件已保留。');
      throw error;
    }
    pending = null;
    return { title: metadata.song.attributes.name, warnings, sourceUrl: metadata.sourceUrl };
  } finally {
    busy.delete(lock);
    if (pending) await fsp.rm(pending, { force: true }).catch(() => {});
    if (workspace) await fsp.rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { inspect, refresh, match, rankCandidates, SUPPORTED, validateUrl, validateSourceUrl, refreshedTags, updatedMovie, movie, ilst, tagKey, tagText };
