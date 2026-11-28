// Exercise the real renderer, IPC lifecycle, FFmpeg merge and success receipts.
// Only the native download and remote wrapper are fixtures; user data is isolated.
const { _electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const toolRoot = path.join(process.env.APPDATA || os.homedir(), 'am-atmos-downloader-gui/tools');
const ffmpeg = process.env.AM_TEST_FFMPEG || path.join(toolRoot, 'ffmpeg/ffmpeg.exe');
const mp4box = process.env.AM_TEST_MP4BOX || path.join(toolRoot, 'gpac/mp4box.exe');
if (!fs.existsSync(ffmpeg) || !fs.existsSync(mp4box)) throw Error('Set AM_TEST_FFMPEG and AM_TEST_MP4BOX');
function command(args) {
  const r = spawnSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { windowsHide: true });
  assert.equal(r.status, 0, r.stderr?.toString());
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-motion-ui-'));
  const repo = path.join(temp, 'repo');
  const media = path.join(repo, 'Atmos');
  fs.mkdirSync(media, { recursive: true });
  for (const id of [1, 2, 3, 4, 5]) command(['-f', 'lavfi', '-i', 'sine=duration=2.25', '-c:a', 'aac', path.join(media, `track-${id}.m4a`)]);
  for (const [layout, size] of [['square', '96x96'], ['tall', '72x96']]) {
    command(['-f', 'lavfi', '-i', `color=c=red:s=${size}:r=24:d=0.5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(media, `${layout}_animated_artwork.mp4`)]);
  }
  const server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ code: 0, data: { regions: ['cn'] } })); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(repo, 'apple-music-dl.exe'), 'fixture');
  fs.writeFileSync(path.join(repo, 'apple-music-dl'), 'fixture');
  fs.writeFileSync(path.join(repo, 'downloader-version.json'), JSON.stringify({ features: { trackEvents: true } }));
  fs.writeFileSync(path.join(repo, 'config.yaml'), `wrapper-mode: remote\nwrapper-lite-url: http://127.0.0.1:${server.address().port}\natmos-save-folder: Atmos\nmerge-animated-artwork: true\nanimated-artwork-storage: video-tracks\nanimated-artwork-layout: square\n`);
  const launcher = path.join(temp, 'launch.cjs');
  const nativeScript = `
const path=require('path');const args=JSON.parse(process.argv[1]);const id=new URL(args.at(-1)).searchParams.get('i');
const track={path:path.join(${JSON.stringify(media)},'track-'+id+'.m4a'),track_id:id,song:'Fixture '+id};
const finish=(ok)=>{console.log('Completed: '+(ok?'1':'0')+'/1');console.log(JSON.stringify(ok?[track]:[]));setImmediate(()=>process.exit(ok?0:1));};
if(args.includes('--track-events')){
 setTimeout(()=>console.log('\\nAM_TRACK_COMPLETE '+JSON.stringify(track)),20);
 require('readline').createInterface({input:process.stdin}).once('line',line=>{
  const ack=JSON.parse(line);if(ack.path)track.path=ack.path;
  if(id==='5'&&ack.ok){console.log('Track 2 of 34: songs');setInterval(()=>{},1000);}
  else finish(ack.ok);
 });
}else finish(true);
`;
  fs.writeFileSync(launcher, `
const {app}=require('electron');
app.setPath('userData',${JSON.stringify(path.join(temp, 'user-data'))});
const cp=require('child_process');const original=cp.spawn;
cp.spawn=function(file,args,options){
 if(file===${JSON.stringify(path.join(repo, process.platform === 'win32' ? 'apple-music-dl.exe' : 'apple-music-dl'))})
  return original(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(nativeScript)},JSON.stringify(args)],options);
 return original(file,args,options);
};
require(${JSON.stringify(path.join(root, 'electron/main.cjs'))});
`);
  const env = { ...process.env, AM_DL_REPO: repo };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'path');
  const inherited = pathKeys.map((key) => env[key]);
  pathKeys.forEach((key) => delete env[key]);
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = [path.dirname(ffmpeg), path.dirname(mp4box), ...inherited].join(path.delimiter);
  let app;
  try {
    app = await _electron.launch({ args: [launcher, '--no-sandbox'], cwd: root, env });
    const win = await app.firstWindow();
    const errors = [];
    win.on('pageerror', (e) => errors.push(e.message));
    await win.locator('nav').getByRole('button', { name: '下载', exact: true }).click();
    const enqueue = async (id) => {
      await win.locator('.download-page textarea').fill(`https://music.apple.com/cn/album/fixture/900?i=${id}`);
      await win.getByRole('button', { name: '加入队列', exact: true }).click();
      await win.waitForFunction((id) => JSON.parse(localStorage.getItem('am-download-tasks-v1') || '[]').some((t) => new URL(t.url).searchParams.get('i') === String(id) && ['success', 'failed'].includes(t.status)), id);
    };
    await enqueue(1);
    let data = await win.evaluate(() => ({ tasks: JSON.parse(localStorage.getItem('am-download-tasks-v1')), downloaded: JSON.parse(localStorage.getItem('am-downloaded-items-v2')) }));
    assert.equal(data.tasks[0].status, 'success', data.tasks[0].log);
    assert.match(data.tasks[0].log, /合并 2 条/);
    assert.match(data.tasks[0].log, /完整解码及音频数据核对通过/);
    assert.deepEqual(data.downloaded[0].files, [path.join(media, 'track-1.mp4')]);
    assert.ok(fs.existsSync(path.join(media, 'track-1.mp4')));
    assert.equal(fs.existsSync(path.join(media, 'track-1.m4a')), false);
    // A merge failure must not report a native-success task/album as completed.
    const originalSquare = fs.readFileSync(path.join(media, 'square_animated_artwork.mp4'));
    fs.writeFileSync(path.join(media, 'square_animated_artwork.mp4'), 'broken video');
    await enqueue(2);
    data = await win.evaluate(() => ({ tasks: JSON.parse(localStorage.getItem('am-download-tasks-v1')), downloaded: JSON.parse(localStorage.getItem('am-downloaded-items-v2')) }));
    assert.equal(data.tasks[0].status, 'failed');
    assert.match(data.tasks[0].log, /合并失败，原音频已保留/);
    assert.equal(data.downloaded.length, 1);
    assert.ok(fs.existsSync(path.join(media, 'track-2.m4a')));
    assert.equal(fs.existsSync(path.join(media, 'track-2.mp4')), false);
    // Turning the setting off in the real UI leaves the native song format.
    await win.locator('nav').getByRole('button', { name: '设置', exact: true }).click();
    await win.locator('.settings-entry').filter({ hasText: '内嵌动态封面（默认关闭）' }).getByRole('switch').click();
    await win.getByRole('button', { name: '保存', exact: true }).click();
    await win.getByText('配置已保存', { exact: true }).waitFor();
    await win.locator('nav').getByRole('button', { name: '下载', exact: true }).click();
    await enqueue(3);
    data = await win.evaluate(() => ({ tasks: JSON.parse(localStorage.getItem('am-download-tasks-v1')), downloaded: JSON.parse(localStorage.getItem('am-downloaded-items-v2')) }));
    assert.equal(data.tasks[0].status, 'success');
    assert.deepEqual(data.downloaded.find((item) => item.url.endsWith('/3')).files, [path.join(media, 'track-3.m4a')]);
    assert.ok(fs.existsSync(path.join(media, 'track-3.m4a')));
    assert.equal(fs.existsSync(path.join(media, 'track-3.mp4')), false);
    fs.writeFileSync(path.join(media, 'square_animated_artwork.mp4'), originalSquare);
    await win.locator('nav').getByRole('button', { name: '设置', exact: true }).click();
    await win.locator('.settings-entry').filter({ hasText: '内嵌动态封面（默认关闭）' }).getByRole('switch').click();
    await win.locator('.settings-entry').filter({ hasText: '动态封面内嵌方式' }).getByRole('button').click();
    await win.getByRole('option', { name: '音乐兼容：MP4 附件（需播放器适配）', exact: true }).click();
    await win.getByRole('button', { name: '保存', exact: true }).click();
    await win.getByText('配置已保存', { exact: true }).waitFor();
    await win.locator('nav').getByRole('button', { name: '下载', exact: true }).click();
    await enqueue(4);
    data = await win.evaluate(() => ({ tasks: JSON.parse(localStorage.getItem('am-download-tasks-v1')), downloaded: JSON.parse(localStorage.getItem('am-downloaded-items-v2')) }));
    assert.equal(data.tasks[0].status, 'success', data.tasks[0].log);
    assert.deepEqual(data.downloaded.find((item) => item.url.endsWith('/4')).files, [path.join(media, 'track-4.m4a')]);
    const attached = await require('../electron/animated-attachments.cjs').listArtwork(path.join(media, 'track-4.m4a'));
    assert.equal(attached.length, 2);
    assert.equal(fs.existsSync(path.join(media, 'track-4.mp4')), false);
    // Regression: the first song must already contain both animations while
    // the album is still running, even if cancelled before its final JSON.
    await win.locator('.download-page textarea').fill('https://music.apple.com/cn/album/fixture/900?i=5');
    await win.getByRole('button', { name: '加入队列', exact: true }).click();
    await win.waitForFunction(() => JSON.parse(localStorage.getItem('am-downloaded-items-v2') || '[]').some((item) => item.url.endsWith('/5')));
    const running = await win.evaluate(() => JSON.parse(localStorage.getItem('am-download-tasks-v1')).find((t) => t.url.endsWith('i=5')));
    assert.equal(running.status, 'running');
    assert.equal((await require('../electron/animated-attachments.cjs').listArtwork(path.join(media, 'track-5.m4a'))).length, 2);
    await win.evaluate((id) => window.api.downloadStop(id), running.id);
    await win.waitForFunction(() => JSON.parse(localStorage.getItem('am-download-tasks-v1')).find((t) => t.url.endsWith('i=5')).status !== 'running');
    assert.ok(await win.evaluate(() => JSON.parse(localStorage.getItem('am-downloaded-items-v2')).some((item) => item.url.endsWith('/5'))));
    assert.deepEqual(errors, []);
    console.log('PASS: per-track finalization and receipts before album completion; cancelled albums retain completed embedded songs; video/attachment/disabled modes');
  } finally {
    if (app) await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
