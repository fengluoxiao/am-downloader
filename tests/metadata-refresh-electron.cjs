// Real context menu, renderer, IPC, file writes and FFmpeg checks. Only catalog
// responses are fixtures; all configs and media stay in isolated directories.
const { _electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { inspect } = require('../electron/metadata-refresh.cjs');
const { audioHash, fileHash } = require('../electron/animated-video.cjs');
const root = path.resolve(__dirname, '..');
const ffmpeg = process.env.AM_TEST_FFMPEG || path.join(process.env.APPDATA || '', 'am-atmos-downloader-gui/tools/ffmpeg/ffmpeg.exe');

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-retag-ui-'));
  const repo = path.join(temp, 'repo'), media = path.join(repo, 'Atmos'); fs.mkdirSync(media, { recursive: true });
  const file = path.join(media, '01. Fixture.m4a'), unknown = path.join(media, '02. Unknown.m4a');
  const make = spawnSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'alac', file], { windowsHide: true });
  assert.equal(make.status, 0, make.stderr?.toString()); fs.copyFileSync(file, unknown);
  fs.writeFileSync(path.join(media, 'note.txt'), 'not a song');
  fs.writeFileSync(path.join(repo, 'config.yaml'), 'atmos-save-folder: Atmos\nalac-save-folder: ALAC\naac-save-folder: AAC\nwrapper-mode: remote\nwrapper-lite-url: http://127.0.0.1:1\nstorefront: cn\n');
  const fixture = { song: { id: '456', attributes: { name: '已恢复的歌名', artistName: '歌手', albumName: '专辑', trackNumber: 1, discNumber: 1, genreNames: ['Rock'] } }, album: { id: '123', attributes: { name: '专辑', artistName: '歌手', trackCount: 1 } }, options: { embedCover: false }, lyrics: '<tt><body><div><p begin="1s">歌词</p></div></body></tt>', warnings: [] };
  const launcher = path.join(temp, 'launch.cjs');
  fs.writeFileSync(launcher, `
const {app,ipcMain}=require('electron');app.setPath('userData',${JSON.stringify(path.join(temp, 'user-data'))});
globalThis.metadataCalls=[];globalThis.metadataFailure=false;
const metadata=require(${JSON.stringify(path.join(root, 'electron/metadata-refresh.cjs'))});const refresh=metadata.refresh;
metadata.refresh=(file,url,options)=>refresh(file,url,{...options,fetchMetadata:async()=>{
 globalThis.metadataCalls.push({file,url});if(globalThis.metadataFailure)throw Error('fixture catalog unavailable');
 return {...${JSON.stringify(fixture)},sourceUrl:url};
}});
require(${JSON.stringify(path.join(root, 'electron/main.cjs'))});
ipcMain.removeHandler('search:run');ipcMain.handle('search:run',()=>({ok:true,results:[{id:'789',type:'song',name:'匹配的歌曲',artistName:'歌手',albumName:'正确专辑',url:'https://music.apple.com/cn/song/789',audioTraits:[],supportsDolbyAtmos:false}]}));
`);
  const env = { ...process.env, AM_DL_REPO: repo }; delete env.ELECTRON_RUN_AS_NODE; delete env.VITE_DEV_SERVER_URL;
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path'), inherited = pathKeys.map((k) => env[k]); pathKeys.forEach((k) => delete env[k]);
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = [path.dirname(ffmpeg), ...inherited].join(path.delimiter);
  let app;
  try {
    app = await _electron.launch({ args: [launcher, '--no-sandbox'], cwd: root, env });
    const win = await app.firstWindow(), errors = []; win.on('pageerror', (e) => errors.push(e.message));
    await win.addInitScript((file) => localStorage.setItem('am-downloaded-items-v2', JSON.stringify([{ url: 'https://music.apple.com/cn/song/456', mode: 'atmos', song: true, title: 'Fixture', finishedAt: 1, files: [file] }])), file);
    await win.reload();
    await win.locator('nav').getByRole('button', { name: '文件管理', exact: true }).click();
    const open = async (name) => {
      await win.locator('.am-file-tile').filter({ hasText: name }).click({ button: 'right' });
      await win.getByRole('button', { name: '重新获取并写入元数据', exact: true }).click();
      await win.getByRole('dialog').waitFor();
    };
    await open('01. Fixture.m4a');
    assert.equal(await win.getByRole('textbox', { name: '元数据来源链接' }).inputValue(), 'https://music.apple.com/cn/song/456');
    const before = await audioHash(file, { ffmpeg });
    await win.getByRole('button', { name: '重新获取并写入', exact: true }).click();
    await win.getByText('元数据已重新获取并写入，音频数据校验通过。', { exact: true }).waitFor();
    assert.equal((await inspect(file)).title, '已恢复的歌名'); assert.equal(await audioHash(file, { ffmpeg }), before);
    assert.equal(await win.evaluate(() => JSON.parse(localStorage.getItem('am-downloaded-items-v2')).length), 1);
    await open('02. Unknown.m4a');
    assert.equal(await win.getByRole('textbox', { name: '元数据来源链接' }).inputValue(), '');
    await win.getByRole('button', { name: '搜索匹配歌曲', exact: true }).click();
    await win.getByRole('button', { name: /匹配的歌曲.*正确专辑/ }).click();
    assert.equal(await win.getByRole('textbox', { name: '元数据来源链接' }).inputValue(), 'https://music.apple.com/cn/song/789');
    await win.getByRole('button', { name: '重新获取并写入', exact: true }).click();
    await win.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal((await inspect(unknown)).sourceUrl, 'https://music.apple.com/cn/song/789');
    const original = await fileHash(file); await app.evaluate(() => { globalThis.metadataFailure = true; });
    await open('01. Fixture.m4a');
    await win.getByRole('button', { name: '重新获取并写入', exact: true }).click();
    await win.getByText('fixture catalog unavailable', { exact: true }).waitFor();
    assert.equal(await fileHash(file), original); await win.getByRole('button', { name: '取消', exact: true }).click();
    const outside = await win.evaluate(() => window.api.refreshMetadata('C:/outside.m4a', 'https://music.apple.com/song/456'));
    assert.equal(outside.ok, false);
    assert.deepEqual(errors, []);
    console.log('PASS: song context menu, history source, manual matching, real retagging and audio preservation, failure keeps original, out-of-library guard');
  } finally {
    if (app) await app.close(); fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
