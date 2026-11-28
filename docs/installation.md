# 在另一台电脑从源码运行

支持 Windows x64 和 Linux x64。使用 Node.js **22.12 或更新版本**、Git。仓库内已包含匹配的 Windows/Linux 下载器、Temari 库、全部补丁源码和配置模板，普通运行不需要安装 Go 或重新编译下载器。

## Windows

安装 Node.js 后打开新的 PowerShell，再安装本机媒体工具：

```powershell
winget install --id GPAC.GPAC --exact --accept-source-agreements --accept-package-agreements
winget install --id Gyan.FFmpeg --exact --accept-source-agreements --accept-package-agreements
```

安装后重新打开终端，使 PATH 生效。然后：

```powershell
git clone https://github.com/fengluoxiao/am-downloader.git
cd am-downloader
npm.cmd ci
npm.cmd run setup:browser
npm.cmd run build
npm.cmd run doctor
npm.cmd start
```

搜索优先使用系统 Edge；没有 Edge 时使用 `setup:browser` 安装的 Chromium。依赖安装需要能访问 npm、Electron 和 Playwright 下载服务器。不能运行 winget 时，也可以从 [GPAC](https://gpac.io/downloads/) 和 [FFmpeg](https://ffmpeg.org/download.html) 官网手动安装，并加入 PATH。

便携工具可放到 `%APPDATA%\am-atmos-downloader-gui\tools\gpac` 和 `tools\ffmpeg`。GPAC 目录需要完整的配套 DLL，不能只复制 MP4Box.exe；FFmpeg 文件名为 ffmpeg.exe。每台电脑需要自行安装这些工具，仓库不包含开发机上的工具缓存。

## Linux

先通过系统包管理器安装 FFmpeg、GPAC（提供 MP4Box）。不同发行版的包名和 GPAC 可用性不同，例如 Debian/Ubuntu 使用 `sudo apt install ffmpeg gpac`；若软件源不提供 GPAC，请使用 [GPAC 官方安装方式](https://gpac.io/downloads/)。然后：

```bash
git clone https://github.com/fengluoxiao/am-downloader.git
cd am-downloader
npm ci
npx playwright install --with-deps chromium
npm run build
npm run doctor
npm start
```

`--with-deps` 安装浏览器系统依赖，可能需要 sudo。Linux 桌面仍需可用的图形会话；Hyprland 兼容选项见 README。

## 首次配置与后续更新

`doctor` 会检查 Electron 运行时、本机依赖、下载器与 Temari 的 SHA-256、搜索浏览器和前端资源。Electron 首次使用会下载桌面运行时，因此首次检查也需要网络。应全部显示 OK；它不会连接 wrapper、修改用户配置或下载记录。

第一次启动使用仓库配置模板。在“解密服务”里选择远程服务，填写并检测自己部署的 wrapper-lite 地址；按账号实际地区设置 storefront，并设置这台电脑能访问的保存目录。wrapper-lite 部署和账号登录由使用者自行处理，见 [1Panel 文档](1panel-wrapper-lite.md)。仅连接远程服务不需要在桌面电脑安装 Docker。

配置、下载记录、回收站和账号状态保存在系统用户数据目录，不从开发者电脑复制。Windows 的数据目录为 `%APPDATA%\am-atmos-downloader-gui`，Linux 为 `${XDG_CONFIG_HOME:-~/.config}/am-atmos-downloader-gui`。旧配置会保留，配套下载器在启动时自动刷新。

动态封面内嵌默认关闭，需要在设置里开启；两种内嵌方式和播放器兼容性见 [附件格式说明](animated-artwork-attachments.md)。支持已挂载盘和 UNC 共享路径；Y: 盘符必须在该电脑自行挂载，不能自动继承另一台电脑的网络盘。

后续更新：

```bash
git pull --ff-only
npm ci
npm run setup:browser
npm run build
npm run doctor
npm start
```

重建原生下载器才需要 Git 和 Go 1.23.1+，执行 `npm run build:downloader`；脚本从固定上游版本应用仓库内全部补丁，并重新生成两种平台的配套文件及校验清单。
