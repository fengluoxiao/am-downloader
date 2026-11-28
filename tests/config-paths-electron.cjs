// Uses a private config/user-data folder. Never writes to the real Y: drive or NAS.
const { _electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const root = path.resolve(__dirname, '..');

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-paths-ui-'));
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo);
  const configPath = path.join(repo, 'config.yaml');
  const mapped = String.raw`Y:\music\dolbyatmos`;
  const original = `alac-save-folder: Local\natmos-save-folder: "${mapped}" # NAS music\naac-save-folder: AAC\nmv-save-folder: MV\nsave-animated-artwork: false\nemby-animated-artwork: false\nembed-cover: true\nwrapper-mode: remote\nwrapper-lite-url: http://127.0.0.1:1\n`;
  fs.writeFileSync(configPath, original);
  const launcher = path.join(temp, 'launch.cjs');
  fs.writeFileSync(launcher, `
const { app, ipcMain } = require('electron');
app.setPath('userData', ${JSON.stringify(path.join(temp, 'user-data'))});
require(${JSON.stringify(path.join(root, 'electron/main.cjs'))});
ipcMain.removeHandler('dialog:pickFolder');
ipcMain.handle('dialog:pickFolder', () => ({ ok: true, path: ${JSON.stringify(mapped)} }));
`);
  const env = { ...process.env, AM_DL_REPO: repo };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  let app;
  const launch = async () => {
    app = await _electron.launch({ args: [launcher, '--no-sandbox'], cwd: root, env });
    const win = await app.firstWindow();
    await win.getByRole('button', { name: '设置', exact: true }).click();
    return win;
  };
  try {
    let win = await launch();
    const errors = [];
    win.on('pageerror', (e) => errors.push(e.message));
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['atmos-save-folder'], mapped);
    assert.equal(fs.readFileSync(configPath + '.pre-wrapper-lite.bak', 'utf8'), original);
    const field = () => win.getByRole('textbox', { name: '全景声保存目录', exact: true });
    assert.equal(await field().inputValue(), mapped, 'startup repairs old invalid YAML');

    // Artwork options are available in simple settings and save as YAML booleans.
    const animation = () => win.locator('.settings-entry').filter({ hasText: '下载动态封面（MP4）' }).getByRole('switch');
    const staticCover = () => win.locator('.settings-entry').filter({ hasText: '内嵌静态封面' }).getByRole('switch');
    assert.equal(await animation().getAttribute('aria-checked'), 'false');
    assert.equal(await staticCover().getAttribute('aria-checked'), 'true');
    await animation().click();
    await win.locator('.settings-entry').filter({ hasText: '内嵌动态封面（默认关闭）' }).getByRole('switch').click();
    await win.locator('.settings-entry').filter({ hasText: '默认动态封面画幅' }).getByRole('button').click();
    await win.getByRole('option', { name: '竖版', exact: true }).click();

    // Manual input supports Chinese, spaces and UNC shares.
    const share = String.raw`\\NAS\Media Share\音乐\Dolby Atmos`;
    await field().fill(share);
    await win.getByRole('button', { name: '保存', exact: true }).click();
    await win.getByText('配置已保存', { exact: true }).waitFor();
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['atmos-save-folder'], share);
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['save-animated-artwork'], true);
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['embed-cover'], true);
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['merge-animated-artwork'], true);
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['animated-artwork-layout'], 'tall');
    await win.getByRole('button', { name: '重新加载', exact: true }).click();
    assert.equal(await field().inputValue(), share, 'reload does not double backslashes');

    // The folder picker takes the same serialization path as typed input.
    await field().locator('..').getByRole('button', { name: '选择', exact: true }).click();
    await win.waitForFunction((mapped) => document.querySelector('input[aria-label="全景声保存目录"]').value === mapped, mapped);
    assert.equal(await field().inputValue(), mapped);
    await win.getByRole('button', { name: '保存', exact: true }).click();
    await win.waitForFunction((mapped) => document.querySelector('input[aria-label="全景声保存目录"]').value === mapped, mapped);
    const onDisk = yaml.load(fs.readFileSync(configPath, 'utf8'));
    assert.equal(onDisk['atmos-save-folder'], mapped);
    assert.ok(fs.readFileSync(configPath, 'utf8').includes('# NAS music'));

    await app.close();
    app = null;
    win = await launch();
    assert.equal(await field().inputValue(), mapped, 'restart keeps the exact drive path');
    assert.equal(await animation().getAttribute('aria-checked'), 'true', 'restart keeps animated artwork enabled');
    assert.match(await win.locator('.settings-entry').filter({ hasText: '默认动态封面画幅' }).getByRole('button').innerText(), /竖版/);
    await win.getByRole('button', { name: '保存', exact: true }).click();
    await win.getByText('配置已保存', { exact: true }).waitFor();
    assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8'))['atmos-save-folder'], mapped);
    assert.deepEqual(errors, []);
    console.log('PASS: Electron repairs the reported YAML, preserves backup, accepts typed UNC paths, saves folder-picker drive paths, reloads and restarts without changing backslashes');
  } finally {
    if (app) await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
