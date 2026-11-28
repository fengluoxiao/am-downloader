async function launchSearchBrowser(playwright, platform = process.platform) {
  if (platform === 'win32') {
    try { return await playwright.chromium.launch({ channel: 'msedge' }); }
    catch { /* Edge is optional; use the installed Playwright browser below. */ }
  }
  try { return await playwright.chromium.launch(); }
  catch (error) {
    throw new Error(`无法启动搜索浏览器，请在项目目录运行 npm run setup:browser 后重试。${error.message}`);
  }
}

module.exports = { launchSearchBrowser };
