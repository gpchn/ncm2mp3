# NCM 转 MP3（uTools 插件）

把 ncm / qmc / kwm 等 38 种音频文件转换成 mp3 / flac 文件，支持封面与标签保留、打包 ZIP、直接保存到文件夹。

- 作者：gpchn
- 版本：3.0.1（线上市场在 3.0.0 基础上更新后生效）
- uTools 插件市场：[ncm转mp3 - uTools 插件应用](https://www.u-tools.cn/plugins/detail/ncm%E8%BD%ACmp3/)
- 安装直链：`utools://管理中心/安装并打开插件应用?utools-open-plugin:zuejfcza`

![插件截图 1](https://res.u-tools.cn/plugins/previews/AMt5Wz1rm0vsVd4oPRO5uMSrvNsVAZ3FyktuQMwD.png)
![插件截图 2](https://res.u-tools.cn/plugins/previews/qPKRnJmilLdVK0C6gaBNw1e5yWwglERtdXI70orh.png)

## 功能

- **纯本地转换**：音频不上传、不登录、不联网（仅解密与写标签在本地完成）
- **批量处理**：点选、拖拽文件或整个文件夹（递归扫描）
- **38 种格式**（见下方列表），解密后按内嵌的真实编码输出 `.mp3` / `.flac` 等，不做二次转码，音质无损
- **保留标签与封面**：结果卡片显示封面、歌手、专辑，可直接试听
- **多种导出方式**：单个下载、全部下载、打包 ZIP、直接保存到所选文件夹（同名自动加序号，不覆盖已有文件）
- **uTools 文件匹配**：在 uTools 中用关键词或文件面板直接对音频文件触发转换

## 安装与使用

1. 在 uTools 插件市场搜索「NCM 转 MP3」安装，或在地址栏打开上方安装直链。
2. 打开插件后：
   - 点击投放区选择文件，或
   - 把文件 / 文件夹直接拖进窗口。
3. 在 uTools 主输入框输入 `ncm` 或 `ncm转mp3` 回车启动；选中音频文件后也可从文件匹配面板触发（最多 200 个）。
4. 等待转换完成，每个条目可单独下载 / 移除，底部操作行提供：

| 按钮 | 说明 |
| --- | --- |
| 打包 ZIP | 把所有已完成结果打成一个 ZIP（`ncm_music_YYYYMMDD_HHmm.zip`）下载 |
| 保存到文件夹 | 选择目录并把结果直接写入该目录（仅 uTools 桌面端可用，同名自动加 ` (2)` 等序号） |
| 全部下载 | 逐个触发浏览器下载，文件较多时可能被浏览器拦截，建议改用 ZIP |
| 清空 | 删除全部结果并释放内存 |
| 设置（齿轮） | 打开设置弹窗 |

## 支持的格式（38 种）

| 平台 | 扩展名 |
| --- | --- |
| 网易云音乐 | `ncm` |
| QQ 音乐 | `uc` `xm` `tm0` `tm2` `tm3` `tm6` `qmc0` `qmc2` `qmc3` `qmcflac` `qmcogg` `tkm` `mggl` `mflac` `mflac0` `mgg` `mgg1` `mgg0` `cache` |
| QQ 音乐无扩展名缓存（文件名本身是十六进制） | `666c6163`（flac）`6d7033`（mp3）`6f6767`（ogg）`6d3461`（m4a）`776176`（wav） |
| 酷我音乐 | `kwm` |
| 全民 K 歌 | `bkcmp3` `bkcm4a` `bkcflac` `bkcwav` `bkcape` `bkcogg` `bkcwma` |
| 明文音频 | `mp3` `flac` `m4a` `wav` `ogg` |

> 注：`plugin.json` 的 `extensions` 与 `index.js` 的 `SUPPORTED` 保持一致，共 38 项，改动格式列表时两处要同步。
>
> 解密库内部仍保留 `kgm` / `kgma` / `vpr`（需额外加载 `/static/kgm.mask`，本插件未附带）和 `ofl_en`（JOOX，需 Joox UUID）分支，但白名单已不包含；这些文件会提示「不支持的文件格式」。

## 设置

设置保存在 `localStorage` 的 `ncm2mp3.settings`，可在设置弹窗中恢复默认。

| 选项 | 可选值 | 默认 |
| --- | --- | --- |
| 输出文件名 | 使用原始文件名 / 使用 `歌手 - 歌名` | 使用原始文件名 |
| 同时转换的文件数 | 1 / 2 / 3 / 4 | 2 |
| ZIP 压缩等级 | 0 不压缩（最快）/ 1 快速 / 6 默认 / 9 最高（最慢） | 0 |
| ZIP 内文件夹名 | 0–60 字符，禁止 `/` `\` 与 `..` | `ncm_music` |

说明：

- 输出扩展名取自解密结果（NCM 内是 FLAC 就输出 `.flac`），不是固定 `.mp3`。
- 文件名会自动清洗非法字符、限制长度 120，重名自动加 ` (2)`、` (3)`……；重名判断不区分大小写（适配 Windows / macOS 文件系统）。
- 同一文件（文件名 + 大小 + 修改时间相同）在一次会话中不会重复添加。

## 限制

- 通过 uTools 传入目录时最多扫描 200 个文件、目录深度 8 层，超出会截断并提示；直接拖入窗口的文件夹不走这个上限。
- 所有结果保存在内存中，一次处理大量无损文件会占用较多内存，建议分批。
- 「保存到文件夹」依赖 uTools 的 `showOpenDialog` 与 Node `fs`，纯浏览器环境自动隐藏该按钮；写入前会读取目标目录避免覆盖同名文件，读取失败则中止保存。
- 若 `lib/decrypt.js` 缺失，界面会提示「解密组件加载失败」。

## 项目结构

```
ncm转mp3/
├─ plugin.json         uTools 插件清单（入口、logo、关键词、文件匹配规则）
├─ index.html          界面骨架：投放区、进度条、结果列表、底部操作行、设置弹窗
├─ index.css           样式
├─ index.js            主逻辑（无构建步骤，原生 JS）
├─ logo.png            插件图标
└─ lib/
   ├─ decrypt.js       自包含解密库 bundle（解密 + 标签写入 + 封面抓取，暴露全局 decrypt.Decrypt(file)）
   └─ jszip.min.js     仅用于打包 ZIP
```

`index.js` 内的职责划分：

| 模块 | 作用 |
| --- | --- |
| `bridge` | 探测 `utools` 与 Node `fs` / `path`，能力缺失时优雅降级 |
| `settings` | 读取 / 校验 / 持久化设置 |
| `urls` | 管理 Blob URL 生命周期，避免内存泄漏 |
| `state` / `pump` | 任务队列与并发限流（`concurrency`） |
| `convert` | 调用 `decrypt.Decrypt(file)` 并组装结果 |
| `render` | 增量更新结果条目 DOM |
| `actions` | 下载 / 打包 / 存文件夹 / 移除 / 清空 |
| `intake` | 文件选择、拖拽（含文件夹递归）、uTools 传入路径 |

## 开发与调试

无需安装依赖和构建，直接改源码即可。

1. 打开 uTools 开发者工具（uTools 主输入框输入 `uTools 开发者工具` 或按官方文档进入）。
2. 选择「接入开发」→ 填入本目录的 `plugin.json`。
3. 在 uTools 中输入 `ncm` 或 `ncm转mp3` 打开并调试。
4. 也可以用任意静态服务器直接打开 `index.html` 在浏览器里调试界面，但「保存到文件夹」与文件匹配不可用。

打包发布：在 uTools 开发者工具中选择「打包」生成 `.upx`，上传到插件市场即可（`README.md` 可不打包进 `.upx`）。

调试钩子：如果预先定义了全局 `__NCM2MP3_TEST__` 函数，`index.js` 会在启动时把 `extOf`、`baseName`、`sanitizeName`、`sanitizeFolderName`、`uniqueName`、`formatBytes`、`errorText`、`metaFileStem`、`baseOf`、`normalizeEntries`、`SUPPORTED` 传给它，方便写自测；正常运行时没有副作用。

## 隐私

转换完全在本机进行，不上传文件，不收集任何账号或使用信息。

## 声明

本插件仅用于格式转换，不提供音乐下载功能，不绕过任何付费或版权限制。请仅处理你合法取得并有权使用的音频文件。
