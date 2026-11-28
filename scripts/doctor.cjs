// Check a new checkout without changing the user's config or library.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { mediaToolEnv } = require('../electron/media-tools.cjs');
const { launchSearchBrowser } = require('../electron/search-browser.cjs');
const root = path.resolve(__dirname, '..');
const repo = path.join(root, 'build-res', 'repo');
const userData = path.join(process.env.APPDATA || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'am-atmos-downloader-gui');
const env = mediaToolEnv(repo, userData);
delete env.ELECTRON_RUN_AS_NODE;
let failures = 0;
function report(name, ok, detail = '') {
  console.log(`${ok ? 'OK' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures++;
}
function execute(command, args) {
  const result = spawnSync(command, args, { env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  return result.status === 0;
}
(async () => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  report('Node.js >= 22.12', major > 22 || (major === 22 && minor >= 12), process.version);
  try { report('Electron desktop runtime', execute(require('electron'), ['--no-sandbox', '--version'])); }
  catch { report('Electron desktop runtime', false, 'run npx install-electron --no with access to the Electron download server'); }
  const supported = ['win32', 'linux'].includes(process.platform) && process.arch === 'x64';
  report('Bundled downloader platform', supported, `${process.platform}/${process.arch} (Windows/Linux x64)`);
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'downloader-version.json'), 'utf8'));
  for (const [file, expected] of Object.entries(manifest.hashes)) {
    const target = path.join(repo, file);
    const actual = fs.existsSync(target) && crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    report(file, actual === expected, actual === expected ? 'SHA-256 verified' : 'missing or modified; pull the complete repository');
  }
  if (supported) report('Downloader + Temari', execute(path.join(repo, process.platform === 'win32' ? 'apple-music-dl.exe' : 'apple-music-dl'), ['--self-test']));
  let ffmpeg = 'ffmpeg';
  const configPath = path.join(userData, 'repo', 'config.yaml');
  if (fs.existsSync(configPath)) {
    try { ffmpeg = require('js-yaml').load(fs.readFileSync(configPath, 'utf8'))?.['ffmpeg-path'] || ffmpeg; }
    catch { report('Existing configuration YAML', false, 'repair it in Settings'); }
  }
  report('FFmpeg', execute(ffmpeg, ['-version']), 'required for full audio/video verification');
  report('MP4Box (GPAC)', execute('MP4Box', ['-version']), 'required for media packaging and tags');
  try {
    const html = fs.readFileSync(path.join(root, 'dist', 'index.html'), 'utf8');
    const assets = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"?#]+)"/g)].map((m) => m[1]);
    report('Built renderer assets', assets.length >= 2 && assets.every((asset) => fs.existsSync(path.join(root, 'dist', asset))), 'npm run build refreshes these files');
  } catch { report('Built renderer assets', false, 'run npm run build'); }
  let browser;
  try { browser = await launchSearchBrowser(require('playwright')); report('Search browser', true); }
  catch { report('Search browser', false, 'run npm run setup:browser (Linux also needs Playwright system libraries)'); }
  finally { await browser?.close(); }
  if (failures) console.log('See docs/installation.md for the platform installation commands.');
  else console.log('Local runtime ready. Configure your own wrapper-lite service in the app.');
  process.exitCode = failures ? 1 : 0;
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
