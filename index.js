/**
 * NCM 转 MP3 —— 主逻辑
 *
 * 职责划分：
 *   bridge    与 uTools / Node 能力探测（可选依赖，缺失时优雅降级）
 *   settings  用户设置持久化
 *   urls      Blob URL 生命周期登记与释放（避免内存泄漏）
 *   state     任务队列（限流）与结果索引
 *   convert   调用 decrypt.Decrypt 并组装结果
 *   render    结果条目 DOM（增量更新，不整表重绘）
 *   actions   下载 / 打包 / 存文件夹 / 移除 / 清空
 *   intake    文件选择、拖拽（含文件夹递归）、uTools 传入路径
 */
(() => {
  "use strict";

  /* =======================================================================
   * 常量
   * ===================================================================== */

  /** 解密库能识别的扩展名（含部分无扩展名文件的十六进制特征） */
  /**
   * 解密库 `Decrypt()` 能按扩展名分派的全部格式。
   * 与 lib/decrypt.js 的 switch 保持一致：多一个少一个都会导致
   * “白名单放行 → 库内抛不支持” 或 “白名单误拒 → 功能形同虚设”。
   */
  const SUPPORTED = new Set([
    // 网易云音乐
    "ncm",
    // QQ 音乐
    "uc", "xm", "tm0", "tm2", "tm3", "tm6",
    "qmc0", "qmc2", "qmc3", "qmcflac", "qmcogg", "tkm",
    "mggl", "mflac", "mflac0", "mgg", "mgg1", "mgg0",
    "cache",
    // 酷我音乐
    "kwm",
    // 全民 K 歌
    "bkcmp3", "bkcm4a", "bkcflac", "bkcwav", "bkcape", "bkcogg", "bkcwma",
    // 明文音频，可直接读取并保留标签
    "mp3", "flac", "m4a", "wav", "ogg",
    // 无扩展名文件（文件名本身即十六进制标识）
    "666c6163", "6d7033", "6f6767", "6d3461", "776176",
  ]);

  /** 平台名称 → 代表性扩展名，仅用于界面提示 */
  const FORMAT_GROUPS = [
    ["网易云", ["ncm"]],
    ["QQ音乐", ["qmcflac", "mgg", "mflac"]],
    ["酷我", ["kwm"]],
    ["明文音频", ["mp3", "flac", "m4a"]],
  ];

  /** 文件名中的非法字符（Windows 限制最严，按最严处理） */
  const ILLEGAL_NAME = /[\\/:*?"<>|]/g;
  const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

  /** 单个 File 对象的名称最大长度（UTF-16 code unit），留出扩展名空间 */
  const MAX_NAME_LEN = 120;

  /** 目录递归扫描的兜底上限 */
  const MAX_SCAN_DEPTH = 8;
  const MAX_SCAN_FILES = 200;

  /** ZIP 压缩等级 -> JSZip 3 的字符串常量（JSZip 3 不接受数字） */
  const ZIP_COMPRESSION = {
    0: { compression: "STORE" },
    1: { compression: "DEFLATE", compressionOptions: { level: 1 } },
    6: { compression: "DEFLATE", compressionOptions: { level: 6 } },
    9: { compression: "DEFLATE", compressionOptions: { level: 9 } },
  };

  const DEFAULT_SETTINGS = {
    naming: "source",
    concurrency: 2,
    compression: 0,
    zipFolder: "ncm_music",
  };

  // 保留旧 key：改名不应让老用户丢失已保存的设置
  const SETTINGS_KEY = "ncm2mp3.settings";

  /* =======================================================================
   * 环境桥接（全部为可选能力）
   * ===================================================================== */

  /** uTools API，浏览器环境下为 undefined */
  const utools = typeof window !== "undefined" ? window.utools : undefined;

  /** Node 能力，uTools 插件页可用；纯浏览器环境为 null */
  const node = (() => {
    try {
      if (typeof require !== "function") return null;
      return { fs: require("fs"), path: require("path") };
    } catch {
      return null;
    }
  })();

  const canWriteFolder =
    !!node &&
    !!utools &&
    typeof utools.showOpenDialog === "function";

  /* =======================================================================
   * DOM 引用
   * ===================================================================== */

  const $ = (id) => document.getElementById(id);

  const el = {
    dropzone: $("dropzone"),
    fileInput: $("file-input"),
    formatHint: $("format-hint"),
    progress: $("progress"),
    progressLabel: $("progress-label"),
    progressCount: $("progress-count"),
    progressFill: $("progress-fill"),
    result: $("result"),
    resultList: $("result-list"),
    toolbar: $("toolbar"),
    toolbarSummary: $("toolbar-summary"),
    btnZip: $("btn-zip"),
    btnSaveFolder: $("btn-save-folder"),
    btnDownloadAll: $("btn-download-all"),
    btnClear: $("btn-clear"),
    btnSettings: $("btn-settings"),
    tplItem: $("tpl-item"),
    dialog: $("settings-dialog"),
    optNaming: $("opt-naming"),
    optConcurrency: $("opt-concurrency"),
    optCompression: $("opt-compression"),
    optZipFolder: $("opt-zip-folder"),
    btnSettingsReset: $("btn-settings-reset"),
    settingsHint: $("settings-hint"),
    toasts: $("toasts"),
  };

  /* =======================================================================
   * 通用工具
   * ===================================================================== */

  /** 提取小写扩展名；无扩展名时返回空串 */
  function extOf(name) {
    const i = String(name).lastIndexOf(".");
    return i > 0 ? String(name).slice(i + 1).toLowerCase() : "";
  }

  /** 去掉扩展名的基础名 */
  function baseName(name) {
    const i = String(name).lastIndexOf(".");
    return i > 0 ? String(name).slice(0, i) : String(name);
  }

  /** 清洗为合法文件名 */
  function sanitizeName(input, fallback = "未命名") {
    let s = String(input == null ? "" : input)
      .replace(CONTROL_CHARS, "")
      .replace(ILLEGAL_NAME, "_")
      .replace(/\s+/g, " ")
      .trim()
      // Windows 不允许结尾是空格或点
      .replace(/[. ]+$/, "");
    if (!s) s = fallback;
    if (s.length > MAX_NAME_LEN) s = s.slice(0, MAX_NAME_LEN).trim();
    return s || fallback;
  }

  /** 生成批内唯一的文件名（同名自动加序号；按小写比较，避免在 Windows/macOS 上覆盖同名文件） */
  function uniqueName(name, taken) {
    const key = (s) => s.toLowerCase();
    if (!taken.has(key(name))) {
      taken.add(key(name));
      return name;
    }
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 2; i < 10000; i++) {
      const next = `${stem} (${i})${ext}`;
      if (!taken.has(key(next))) {
        taken.add(key(next));
        return next;
      }
    }
    const fallback = `${stem}-${Date.now()}${ext}`;
    taken.add(key(fallback));
    return fallback;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "-";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB"];
    let v = bytes / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
  }


  /** 统一提取可读错误信息（解密库既可能 throw 字符串也可能 throw Error） */
  function errorText(err) {
    if (err == null) return "转换失败";
    if (typeof err === "string") return err.trim() || "转换失败";
    if (typeof err.message === "string") return err.message.trim() || "转换失败";
    // 其它原始值（如数字、布尔）可直接字符串化
    const text = typeof err === "object" ? "" : String(err).trim();
    return text || "转换失败";
  }

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* =======================================================================
   * Blob URL 生命周期管理
   *
   * 解密库会为音频和封面各生成一个 Blob URL，若不回收，长时间使用会持续占用内存。
   * revokeObjectURL 本身幂等，因此统一直接释放，无需额外登记。
   * ===================================================================== */

  /** 归一化：非 blob URL 一律视为无（网络 URL 不归本插件回收） */
  function trackUrl(url) {
    return typeof url === "string" && url.startsWith("blob:") ? url : "";
  }

  function releaseUrl(url) {
    if (typeof url !== "string" || !url.startsWith("blob:")) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* 忽略：URL 可能已失效 */
    }
  }

  function releaseItemUrls(item) {
    releaseUrl(item.url);
    releaseUrl(item.picture);
    item.url = "";
    item.picture = "";
  }

  /* =======================================================================
   * 设置
   * ===================================================================== */

  const settings = loadSettings();

  function loadSettings() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {};
    } catch {
      saved = {};
    }
    const merged = { ...DEFAULT_SETTINGS, ...saved };
    // 逐项校验，避免手改 localStorage 造成非法值
    if (!["source", "meta"].includes(merged.naming)) merged.naming = DEFAULT_SETTINGS.naming;
    const c = Number(merged.concurrency);
    merged.concurrency = [1, 2, 3, 4].includes(c) ? c : DEFAULT_SETTINGS.concurrency;
    const z = Number(merged.compression);
    merged.compression = [0, 1, 6, 9].includes(z) ? z : DEFAULT_SETTINGS.compression;
    merged.zipFolder = sanitizeFolderName(merged.zipFolder);
    return merged;
  }

  /** ZIP 内目录名：禁止路径分隔符与上级目录引用 */
  function sanitizeFolderName(input) {
    return String(input == null ? "" : input)
      .replace(/[\/\\]/g, "_")
      .replace(/\.\./g, "_")
      .replace(CONTROL_CHARS, "")
      .trim()
      .slice(0, 60);
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      /* 存储不可用时静默降级为仅本次会话生效 */
    }
  }

  /* =======================================================================
   * 运行状态
   * ===================================================================== */

  const state = {
    items: [], // 保序，UI 顺序即添加顺序
    queue: [], // 待转换
    active: 0, // 正在转换数
    total: 0, // 本轮任务总数
    finished: 0, // 本轮已完成数
    batchOk: 0, // 本轮成功数
    batchFail: 0, // 本轮失败数
    batching: false, // 本轮是否仍在进行
    seq: 0,
    actionBusy: false, // ZIP / 存文件夹进行中
  };

  /** 输出文件名占用表，避免同名互相覆盖 */
  const takenNames = new Set();

  /** 源文件指纹，用于去重 */
  const seenSources = new Set();

  /* =======================================================================
   * 轻提示
   * ===================================================================== */

  function toast(message, kind = "") {
    if (!message) return;
    syncToastOffset();
    const node = document.createElement("div");
    node.className = `toast${kind ? ` toast--${kind}` : ""}`;
    node.textContent = message;
    el.toasts.appendChild(node);

    setTimeout(() => {
      node.classList.add("is-out");
      setTimeout(() => node.remove(), 220);
    }, kind === "err" ? 4200 : 2400);
  }

  /**
   * 统一提示出口。
   * 只用页面内 toast：它 position:fixed 且自动避开底栏，始终可见；
   * 改用 utools.showNotification 会弹出到别的应用之上，对转换工具这种
   * 「用户正盯着面板」的场景是干扰。
   */
  function report(message, kind = "") {
    toast(message, kind);
  }

  /* =======================================================================
   * 条目创建
   * ===================================================================== */

  /**
   * 把待处理文件包装成条目；不支持的格式直接标记为失败。
   * @returns {object} 条目对象
   */
  function createItem(file) {
    const id = `item-${++state.seq}`;
    const sourceName = file.name || `未命名-${state.seq}`;
    const item = {
      id,
      file,
      sourceName,
      ext: extOf(sourceName), // 源扩展名，仅用于格式校验
      outExt: "", // 输出扩展名，来自解密结果
      status: "pending", // pending | running | done | error
      cancelled: false,
      outName: "",
      url: "",
      picture: "",
      blob: null,
      mime: "",
      title: "",
      artist: "",
      album: "",
      error: "",
      view: null,
    };

    if (!item.ext) {
      item.status = "error";
      item.error = "文件缺少扩展名，无法识别格式";
      return item;
    }
    if (!SUPPORTED.has(item.ext)) {
      item.status = "error";
      item.error = `不支持的文件格式：.${item.ext}`;
      return item;
    }

    const fingerprint = `${sourceName}:${file.size}:${file.lastModified || 0}`;
    if (seenSources.has(fingerprint)) {
      item.status = "error";
      item.error = "已添加过该文件";
      return item;
    }
    seenSources.add(fingerprint);

    return item;
  }

  /* =======================================================================
   * 转换
   * ===================================================================== */

  /** 把文件加入队列，并启动限流泵 */
  function enqueue(files) {
    const list = Array.from(files || []);
    if (!list.length) return;

    const fresh = [];
    let skipped = 0;

    for (const file of list) {
      const item = createItem(file);
      state.items.push(item);
      el.resultList.appendChild(buildItemView(item));
      if (item.status === "error") {
        skipped++;
      } else {
        fresh.push(item);
        state.queue.push(item);
      }
    }

    if (skipped) {
      report(`已跳过 ${skipped} 个不支持或重复的文件`, "err");
    }
    // 全是无效文件时不要开启新一轮，否则 batching 永远为 true、进度条不消失
    if (fresh.length) {
      if (!state.batching) {
        state.batching = true;
        state.total = 0;
        state.finished = 0;
        state.batchOk = 0;
        state.batchFail = 0;
      }
      state.total += fresh.length;
      updateProgress("转换中…");
      pump();
    }
    render();
  }

  /** 限流泵：同时最多处理 settings.concurrency 个任务 */
  function pump() {
    while (state.active < settings.concurrency && state.queue.length) {
      const item = state.queue.shift();
      if (item.cancelled) {
        // 排队期间被移除：也要结算，否则进度条永远到不了 100%
        state.finished++;
        continue;
      }
      state.active++;
      runItem(item).finally(() => {
        state.active--;
        state.finished++;
        // 先泵走队列（含已移除的取消项），再判断本轮是否真正结束
        pump();
        if (!state.active && !state.queue.length) finishBatch();
        else updateProgress(state.queue.length ? "转换中…" : "即将完成…");
      });
    }
  }

  async function runItem(item) {
    try {
      setItemStatus(item, "running");
      const res = await decrypt.Decrypt(item.file);

      if (item.cancelled) {
        // 条目已被移除：回收库内创建的 URL，不进入 UI
        releaseUrl(res.file);
        releaseUrl(res.picture);
        return;
      }

      item.blob = res.blob;
      item.mime = res.mime || "";
      // 库对 xm 返回的扩展名带前导点（如 ".mp3"），去掉以免拼出 "a..mp3"
      item.outExt = String(res.ext || item.ext || "mp3").replace(/^\.+/, "").toLowerCase() || "mp3";
      item.title = (res.title || "").trim();
      // 解密库用 "; " 连接多歌手，转成更易读的写法
      item.artist = (res.artist || "").replace(/\s*;\s*|\s*、\s*/g, " / ").trim();
      item.album = (res.album || "").trim();
      item.picture = trackUrl(res.picture);
      // 库已按 blob 生成过一份 URL，这里改用自己的并释放冗余那份
      releaseUrl(res.file);
      item.url = trackUrl(URL.createObjectURL(res.blob));
      item.outName = buildOutputName(item);

      setItemStatus(item, "done");
      state.batchOk++;
    } catch (err) {
      console.warn("[ncm2mp3] 转换失败:", item.sourceName, err);
      item.error = errorText(err);
      setItemStatus(item, "error");
      state.batchFail++;
    }
    // 逐个刷新，让已就绪的结果可以立刻下载，不必等整批跑完
    render();
  }

  /** 本轮任务全部结束 */
  function finishBatch() {
    state.batching = false;
    const ok = state.batchOk;
    const bad = state.batchFail;
    const total = ok + bad;

    updateProgress("已完成", 100);
    setTimeout(() => {
      if (!state.batching && !state.actionBusy) el.progress.hidden = true;
    }, 1200);

    render();
    if (total === 0) return;
    if (bad === 0) report(`转换完成，共 ${ok} 个文件`, "ok");
    else report(`完成 ${ok} 个，失败 ${bad} 个`, bad === total ? "err" : "");
  }

  /**
   * 依据设置与歌曲元数据决定输出文件名。
   *
   * 两个易错点：
   *  1. sourceName 带源扩展名（a.ncm），必须先去掉，否则会得到 a.ncm.mp3；
   *  2. 输出扩展名取自解密结果 res.ext（NCM 里装的是 flac 就应输出 .flac），
   *     而不是源文件的 .ncm。
   *
   * 另外 NCM 的 musicName 常见形式本身就是「歌名 - 歌手」，此时 title 已含
   * artist，再拼一次会得到「周杰伦 - 稻香 - 周杰伦.mp3」，故先做包含判断。
   */
  function buildOutputName(item) {
    const stem =
      settings.naming === "meta"
        ? metaFileStem(item.title, item.artist)
        : baseName(item.sourceName);

    const safeStem = sanitizeName(stem || item.title, "未命名");
    return uniqueName(`${safeStem}.${item.outExt || item.ext || "mp3"}`, takenNames);
  }

  /** 生成「歌手 - 歌名」形式的基础名，已含歌手时不再重复拼接 */
  function metaFileStem(title, artist) {
    const t = String(title || "").trim();
    const a = String(artist || "").trim();
    if (!t) return a;
    if (!a) return t;
    const singers = a
      .split(/\s*\/\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (singers.some((s) => t.includes(s))) return t;
    return `${a} - ${t}`;
  }

  /* =======================================================================
   * 渲染
   * ===================================================================== */

  /** 基于模板创建条目 DOM */
  function buildItemView(item) {
    const node = el.tplItem.content.firstElementChild.cloneNode(true);
    item.view = {
      root: node,
      coverImg: node.querySelector(".item__cover-img"),
      title: node.querySelector(".item__title"),
      meta: node.querySelector(".item__meta"),
      error: node.querySelector(".item__error"),
      audio: node.querySelector(".item__audio"),
      download: node.querySelector(".item__op--dl"),
      remove: node.querySelector(".item__op--del"),
    };

    // 转换中：源文件名占位
    item.view.title.textContent = item.sourceName;
    item.view.title.title = item.sourceName;
    item.view.meta.textContent = formatBytes(item.file.size);

    item.view.remove.addEventListener("click", () => removeItem(item));

    // 同一时间只播放一个
    item.view.audio.addEventListener("play", () => {
      for (const other of state.items) {
        if (other !== item && other.view) other.view.audio.pause();
      }
    });

    item.view.audio.addEventListener("error", () => {
      // 部分播放器不支持个别容器，忽略即可，不影响下载
    });

    applyStatus(item);
    return node;
  }

  /** 只更新状态相关的 DOM，避免整表重绘 */
  function setItemStatus(item, status) {
    item.status = status;
    applyStatus(item);
  }

  function applyStatus(item) {
    const v = item.view;
    if (!v) return;

    v.root.classList.toggle("is-running", item.status === "running");
    v.root.classList.toggle("is-done", item.status === "done");
    v.root.classList.toggle("is-error", item.status === "error");

    // 让辅助技术知道该行正在处理中（WCAG：可访问的忙碌状态）
    if (item.status === "running") v.root.setAttribute("aria-busy", "true");
    else v.root.removeAttribute("aria-busy");

    if (item.status === "done") {
      v.title.textContent = item.outName;
      v.title.title = item.outName;
      v.error.hidden = true;
      v.audio.hidden = false;
      v.audio.src = item.url;
      v.download.href = item.url;
      v.download.download = item.outName;
      v.download.setAttribute("download", item.outName);
      v.download.setAttribute("aria-label", `下载 ${item.outName}`);

      if (item.picture) {
        v.coverImg.src = item.picture;
        v.coverImg.hidden = false;
        v.coverImg.alt = `${item.title || item.outName} 封面`;
      }
      renderItemMeta(item);
    } else if (item.status === "error") {
      v.title.textContent = item.sourceName;
      v.title.title = item.sourceName;
      v.error.textContent = item.error;
      v.error.hidden = false;
      v.audio.hidden = true;
      v.audio.removeAttribute("src");
      v.meta.replaceChildren();
    } else {
      v.error.hidden = true;
      v.audio.hidden = true;
      v.audio.removeAttribute("src");
      v.meta.textContent =
        item.status === "running" ? "正在转换…" : formatBytes(item.file.size);
    }
  }

  function renderItemMeta(item) {
    if (!item.view) return;
    const parts = [];
    if (item.artist) parts.push(item.artist);
    if (item.album) parts.push(item.album);
    parts.push(formatBytes(item.blob ? item.blob.size : item.file.size));
    // 只保留歌手 / 专辑 / 体积。时长由播放控件自带，再列一遍反而杂乱
    // 用独立 span 承载，间隔点由 CSS 生成，便于换行时对齐
    item.view.meta.replaceChildren(
      ...parts.map((text) => {
        const span = document.createElement("span");
        span.textContent = text;
        return span;
      })
    );
  }

  function updateProgress(label, percent, force = false) {
    // 批量操作（打包 / 写目录）期间独占进度条，避免两个进度互相覆盖
    if (state.actionBusy && !force) return;
    const total = state.total;
    if (!total && !state.batching) {
      el.progress.hidden = true;
      return;
    }
    el.progress.hidden = false;
    el.progressLabel.textContent = label;
    el.progressCount.textContent = `${state.finished} / ${total}`;
    const pct =
      percent != null
        ? percent
        : total
          ? Math.round((state.finished / total) * 100)
          : 0;
    const clamped = Math.min(100, Math.max(0, pct));
    el.progressFill.style.width = `${clamped}%`;
    el.progressFill.setAttribute("aria-valuenow", String(clamped));
  }

  /**
   * 把轻提示抬到底栏之上。
   * 底栏高度会随窗口宽度换行而变化，因此实测而非写死，避免遮挡操作按钮。
   */
  function syncToastOffset() {
    const height = el.toolbar.hidden ? 0 : el.toolbar.offsetHeight;
    document.documentElement.style.setProperty(
      "--toast-offset",
      `${height + 16}px`
    );
  }

  /** 全局 UI 状态同步 */
  function render() {
    const done = state.items.filter((i) => i.status === "done");
    const errored = state.items.filter((i) => i.status === "error");
    const pending = state.items.filter(
      (i) => i.status === "pending" || i.status === "running"
    );
    const bytes = done.reduce((sum, i) => sum + (i.blob ? i.blob.size : 0), 0);

    el.result.hidden = state.items.length === 0;
    el.toolbar.hidden = done.length === 0;

    // 没有文件时投放区铺满整个内容区，有文件后收成顶部一行
    el.dropzone.classList.toggle("is-open", state.items.length === 0);

    // 统计信息合并为底栏一行，省掉独立统计条（uTools 面板高度有限）
    el.toolbarSummary.replaceChildren();
    if (done.length) {
      el.toolbarSummary.append(
        text(`${done.length} 个就绪 · ${formatBytes(bytes)}`)
      );
      if (errored.length) el.toolbarSummary.append(text(` · ${errored.length} 个失败`));
      if (pending.length) el.toolbarSummary.append(text(` · ${pending.length} 个进行中`));
    }

    const locked = state.actionBusy || done.length === 0;
    el.btnZip.disabled = locked;
    el.btnDownloadAll.disabled = locked;
    el.btnSaveFolder.disabled = locked;

    syncToastOffset();
  }

  /** 生成一个纯文本节点 */
  function text(value) {
    return document.createTextNode(value);
  }

  /* =======================================================================
   * 操作
   * ===================================================================== */

  /** 触发一次浏览器下载 */
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function doneItems() {
    return state.items.filter((i) => i.status === "done");
  }

  /** 逐个下载；浏览器会限制连续自动下载，故错峰触发 */
  async function downloadAll() {
    const items = doneItems();
    if (!items.length) return;
    if (items.length > 10) {
      report(`即将依次下载 ${items.length} 个文件，若被浏览器拦截请改用「打包 ZIP」`, "");
    }
    for (const item of items) {
      const a = document.createElement("a");
      a.href = item.url;
      a.download = item.outName;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      await delay(280);
    }
    report(`已触发 ${items.length} 个文件的下载`, "ok");
  }

  /** 打包为 ZIP；直接使用内存中的 Blob，无需再次读取 */
  async function downloadZip() {
    const items = doneItems();
    if (!items.length) {
      report("没有可打包的结果", "err");
      return;
    }
    if (typeof JSZip !== "function") {
      report("打包组件未加载", "err");
      return;
    }

    setActionBusy(true, "正在打包…");
    try {
      const zip = new JSZip();
      const folderName = settings.zipFolder.trim();
      const target = folderName ? zip.folder(folderName) : zip;
      if (!target) throw new Error("无法创建 ZIP 目录");

      for (const item of items) target.file(item.outName, item.blob);

      const blob = await zip.generateAsync(
        {
          type: "blob",
          // 音频本身已压缩，默认 STORE 最快；需要更小体积时再降级到 DEFLATE
          ...ZIP_COMPRESSION[settings.compression],
          // 分块写出，降低大包时的内存峰值
          streamFiles: true,
        },
        (meta) =>
          updateProgress(
            `正在打包 ZIP… ${Math.round(meta.percent)}%`,
            meta.percent,
            true
          )
      );

      const stamp = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const name = `ncm_music_${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(
        stamp.getDate()
      )}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}.zip`;

      downloadBlob(blob, name);
      report(`已打包 ${items.length} 个文件`, "ok");
    } catch (err) {
      console.error("[ncm2mp3] 打包失败:", err);
      report(`打包失败：${errorText(err)}`, "err");
    } finally {
      setActionBusy(false);
    }
  }

  /** 选择目录并把结果写入磁盘（需要 uTools + Node） */
  async function saveToFolder() {
    const items = doneItems();
    if (!items.length) return;
    if (!canWriteFolder) {
      report("当前环境不支持写入文件夹", "err");
      return;
    }

    let dir;
    try {
      const picked = await utools.showOpenDialog({
        title: "选择保存目录",
        properties: ["openDirectory", "createDirectory"],
      });
      dir = Array.isArray(picked) ? picked[0] : picked;
    } catch (err) {
      report(`打开目录选择器失败：${errorText(err)}`, "err");
      return;
    }
    if (!dir) return;

    setActionBusy(true, "正在写入…");
    let saved = 0;
    try {
      // 先把目录里已有的文件名读进来：否则会静默覆盖用户磁盘上的同名文件
      const used = new Set();
      try {
        const existing = await node.fs.promises.readdir(dir);
        for (const name of existing) used.add(name.toLowerCase());
      } catch (err) {
        // 读不到目录就无法保证不覆盖同名文件，宁可中止
        report(`无法读取目标目录：${errorText(err)}`, "err");
        return;
      }

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const name = uniqueName(item.outName, used);
        const target = node.path.join(dir, name);
        const buffer = Buffer.from(await item.blob.arrayBuffer());
        await node.fs.promises.writeFile(target, buffer);
        saved++;
        updateProgress(
          `正在写入… ${saved}/${items.length}`,
          Math.round(((i + 1) / items.length) * 100),
          true
        );
      }
      report(`已保存 ${saved} 个文件到所选目录`, "ok");
    } catch (err) {
      console.error("[ncm2mp3] 写入目录失败:", err);
      report(`保存失败（已写入 ${saved} 个）：${errorText(err)}`, "err");
    } finally {
      setActionBusy(false);
    }
  }

  /** 移除单个条目并回收其资源 */
  function removeItem(item) {
    item.cancelled = true;

    if (item.view) {
      item.view.audio.pause();
      item.view.audio.removeAttribute("src");
      item.view.audio.load();
      item.view.root.remove();
      item.view = null;
    }
    releaseItemUrls(item);

    const at = state.items.indexOf(item);
    if (at >= 0) state.items.splice(at, 1);
    // 释放已占用的输出名，后续同名文件可以复用该名字
    if (item.outName) takenNames.delete(item.outName.toLowerCase());
    render();
  }

  /** 清空全部结果 */
  function clearAll() {
    if (!state.items.length) return;
    // 必须对副本迭代：removeItem 会从 state.items 中删除元素
    for (const item of [...state.items]) removeItem(item);
    state.items.length = 0;
    state.queue.length = 0;
    takenNames.clear();
    seenSources.clear();
    state.total = 0;
    state.finished = 0;
    state.batching = false;
    el.progress.hidden = true;
    el.fileInput.value = "";
    render();
  }

  function setActionBusy(busy, label) {
    state.actionBusy = busy;
    render();
    if (busy) {
      if (label) updateProgress(label, 0, true);
      return;
    }
    // 交还给批量进度
    if (state.batching) updateProgress("转换中…");
    else el.progress.hidden = true;
  }

  /* =======================================================================
   * 文件接入：选择 / 拖拽 / uTools 路径
   * ===================================================================== */

  /** 从拖拽事件中递归收集文件（支持整个文件夹） */
  async function filesFromDataTransfer(dt) {
    const out = [];
    const entries = [];
    for (const item of dt.items || []) {
      if (item.kind !== "file") continue;
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
    }

    if (entries.length) {
      const walkers = entries.map((entry) => walkEntry(entry, out));
      await Promise.all(walkers);
      if (out.length) return out;
    }
    return Array.from(dt.files || []);
  }

  function walkEntry(entry, out) {
    return new Promise((resolve) => {
      if (entry.isFile) {
        entry.file(
          (file) => {
            out.push(file);
            resolve();
          },
          () => resolve()
        );
        return;
      }
      if (!entry.isDirectory) {
        resolve();
        return;
      }
      const reader = entry.createReader();
      const readBatch = () =>
        new Promise((res) => {
          reader.readEntries(
            (batch) => res(batch),
            () => res([])
          );
        });

      (async () => {
        // readEntries 每次最多返回 100 条，需循环读取
        let batch;
        do {
          batch = await readBatch();
          for (const child of batch) {
            await walkEntry(child, out);
          }
        } while (batch.length);
        resolve();
      })().catch(resolve);
    });
  }

  /** 取路径末段（忽略末尾分隔符，不依赖 node） */
  function baseOf(p) {
    const s = String(p);
    const parts = s.split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : s;
  }

  /** uTools 传入的单项：统一成 { path, isDirectory, name } */
  function normalizeEntry(item) {
    if (typeof item === "string") return item ? { path: item } : null;
    if (!item || typeof item !== "object") return null;
    // 官方 MatchFile: { isFile, isDirectory, name, path }
    const p = typeof item.path === "string" ? item.path : "";
    if (!p) return null;
    return {
      path: p,
      isDirectory: item.isDirectory === true,
      name: typeof item.name === "string" && item.name ? item.name : baseOf(p),
    };
  }

  /** 把 payload 规整为条目数组（容忍嵌套数组与纯字符串路径） */
  function normalizeEntries(payload) {
    const out = [];
    const walk = (value, depth) => {
      if (value == null || depth > 4) return;
      if (Array.isArray(value)) {
        value.forEach((v) => walk(v, depth + 1));
        return;
      }
      const entry = normalizeEntry(value);
      if (entry) out.push(entry);
    };
    walk(payload, 0);
    return out;
  }

  /**
   * 递归展开目录，只收集文件。
   * 上限用于兜住两类风险：超深目录树，以及一次性读入过多文件撑爆内存
   * （所有结果都常驻在 state.items 里）。触顶时必须让用户知道被截断了。
   */
  async function collectFiles(entries, out = [], depth = 0) {
    if (depth > MAX_SCAN_DEPTH) {
      out.truncated = true;
      return out;
    }
    for (const entry of entries) {
      // 上限必须在循环内检查：扁平目录（无子目录）不会触发递归，
      // 只在函数入口判断会让「一个文件夹里 500 个文件」这种最常见的情况失效
      if (out.length >= MAX_SCAN_FILES) {
        out.truncated = true;
        return out;
      }
        let stat;
        try {
          stat = await node.fs.promises.stat(entry.path);
      } catch (err) {
        console.warn("[ncm2mp3] 无法访问路径:", entry.path, err);
        continue;
      }
      if (stat.isDirectory()) {
        let dirents = [];
        try {
          dirents = await node.fs.promises.readdir(entry.path, {
            withFileTypes: true,
          });
        } catch (err) {
          console.warn("[ncm2mp3] 无法读取目录:", entry.path, err);
          continue;
        }
        await collectFiles(
          dirents
            .filter((d) => d.isFile() || d.isDirectory())
            .map((d) => ({
              path: node.path.join(entry.path, d.name),
              isDirectory: d.isDirectory(),
            })),
          out,
          depth + 1
        );
        continue;
      }
      if (stat.isFile()) out.push(entry.path);
    }
    return out;
  }

  /** 从绝对路径构造 File（uTools 传入文件时使用） */
  async function fileFromPath(path) {
    const stat = await node.fs.promises.stat(path);
    if (!stat.isFile()) return null;
    const buffer = await node.fs.promises.readFile(path);
    return new File([buffer], node.path.basename(path), {
      lastModified: stat.mtimeMs,
    });
  }

  /** 接收 uTools 匹配到的文件/目录并批量转换 */
  async function intakePaths(payload) {
    if (!node) {
      report("当前环境无法读取本地文件路径", "err");
      return;
    }

    const entries = normalizeEntries(payload);
    if (!entries.length) return;

    const all = await collectFiles(entries);
    if (!all.length) {
      report("没有读取到文件", "err");
      return;
    }
    if (all.truncated) {
      report(
        `文件过多或目录层级过深，仅处理前 ${MAX_SCAN_FILES} 个，请分批转换`,
        "err"
      );
    }

    // 先按扩展名过滤，避免为不支持的文件白读一遍磁盘
    const usable = all.filter((p) => SUPPORTED.has(extOf(baseOf(p))));
    const skipped = all.length - usable.length;
    if (skipped) {
      report(`已忽略 ${skipped} 个不支持的文件`, "err");
    }
    if (!usable.length) return;

    const files = [];
    for (const p of usable) {
      try {
        const file = await fileFromPath(p);
        if (file) files.push(file);
      } catch (err) {
        console.warn("[ncm2mp3] 读取文件失败:", p, err);
      }
    }
    if (files.length) enqueue(files);
    else report("没有读取到可转换的文件", "err");
  }

  /* =======================================================================
   * 设置界面
   * ===================================================================== */

  function syncSettingsUi() {
    el.optNaming.value = settings.naming;
    el.optConcurrency.value = String(settings.concurrency);
    el.optCompression.value = String(settings.compression);
    el.optZipFolder.value = settings.zipFolder;

    el.settingsHint.textContent = [
      "音频本身已压缩，ZIP 选「不压缩」通常最快。",
      canWriteFolder
        ? "「保存到文件夹」会把结果直接写入你选择的目录。"
        : "「保存到文件夹」仅在 uTools 桌面端可用。",
    ].join(" ");
    el.btnSaveFolder.hidden = !canWriteFolder;
  }

  function openSettings() {
    syncSettingsUi();
    if (typeof el.dialog.showModal === "function") el.dialog.showModal();
    else el.dialog.setAttribute("open", "");
  }

  function bindSettings() {
    el.btnSettings.addEventListener("click", openSettings);

    el.optNaming.addEventListener("change", () => {
      settings.naming = el.optNaming.value;
      saveSettings();
    });
    el.optConcurrency.addEventListener("change", () => {
      settings.concurrency = Number(el.optConcurrency.value);
      saveSettings();
      if (state.batching) pump();
    });
    el.optCompression.addEventListener("change", () => {
      settings.compression = Number(el.optCompression.value);
      saveSettings();
    });
    el.optZipFolder.addEventListener("change", () => {
      settings.zipFolder = sanitizeFolderName(el.optZipFolder.value);
      el.optZipFolder.value = settings.zipFolder;
      saveSettings();
    });

    el.btnSettingsReset.addEventListener("click", () => {
      Object.assign(settings, DEFAULT_SETTINGS);
      saveSettings();
      syncSettingsUi();
      toast("已恢复默认设置");
    });

    // 点击遮罩关闭
    el.dialog.addEventListener("click", (event) => {
      if (event.target === el.dialog) el.dialog.close();
    });
  }

  /* =======================================================================
   * 事件绑定
   * ===================================================================== */

  function bindIntake() {
    const openPicker = () => el.fileInput.click();

    el.dropzone.addEventListener("click", openPicker);
    el.dropzone.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openPicker();
      }
    });
    // 投放条常驻顶部，添加文件不需要第二个入口

    el.fileInput.addEventListener("change", (event) => {
      enqueue(event.target.files);
      // 允许重复选择同名文件
      event.target.value = "";
    });

    // 整页作为投放目标，避免只能拖到虚线框内
    let dragDepth = 0;
    const hasFiles = (event) =>
      Array.from(event.dataTransfer?.types || []).includes("Files");

    window.addEventListener("dragenter", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth++;
      el.dropzone.classList.add("is-drag");
    });
    window.addEventListener("dragover", (event) => {
      // 必须阻止默认行为，否则拖到页面其它位置会触发浏览器导航
      event.preventDefault();
      if (hasFiles(event)) event.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", (event) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) el.dropzone.classList.remove("is-drag");
    });
    window.addEventListener("drop", async (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth = 0;
      el.dropzone.classList.remove("is-drag");
      const files = await filesFromDataTransfer(event.dataTransfer);
      if (files.length) enqueue(files);
      else report("未识别到文件", "err");
    });
  }

  function bindActions() {
    el.btnZip.addEventListener("click", downloadZip);
    el.btnSaveFolder.addEventListener("click", saveToFolder);
    el.btnDownloadAll.addEventListener("click", () => {
      downloadAll().catch((err) => report(errorText(err), "err"));
    });
    el.btnClear.addEventListener("click", clearAll);

    // 底栏换行会改变高度，窗口尺寸变化时重算提示位置
    window.addEventListener("resize", syncToastOffset);
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(syncToastOffset).observe(el.toolbar);
    }
  }

  /**
   * 接收 uTools 主面板 / 超级面板传入的匹配数据。
   *
   * 官方 PluginEnterAction 契约：
   *   { code, type, payload, from, option? }
   * 其中 type 为 "text" | "img" | "file" | "regex" | "over" | "window"，
   * 文件匹配（feature.cmds 里的 type:"files"）走 type==="file"，
   * payload 为 MatchFile[]：{ isFile, isDirectory, name, path }。
   */
  function bindUTools() {
    if (!utools || typeof utools.onPluginEnter !== "function") return;
    utools.onPluginEnter((action) => {
      if (!action) return;
      // 只有文件匹配才需要自动转换；文本/窗口等匹配直接展示界面即可
      // 指令配置写的是 "files"，运行时 type 为 "file"，两种都兼容
      if (action.type !== "file" && action.type !== "files") return;
      intakePaths(action.payload).catch((err) => {
        console.error("[ncm2mp3] 处理传入文件失败:", err);
        report(errorText(err), "err");
      });
    });
  }

  /* =======================================================================
   * 启动
   * ===================================================================== */

  function showFormatHint() {
    const list = FORMAT_GROUPS.flatMap(([, exts]) => exts).join(" .");
    el.formatHint.textContent = `支持 ${list} 等 ${SUPPORTED.size} 种格式，文件夹可直接拖入`;
  }

  function init() {
    if (typeof decrypt === "undefined" || typeof decrypt.Decrypt !== "function") {
      el.dropzone.innerHTML =
        '<span class="dropzone__lead"><span>解密组件加载失败</span></span>' +
        '<span class="dropzone__tags">请确认 lib/decrypt.js 存在后重新打开插件</span>';
      el.dropzone.classList.add("is-error");
      el.dropzone.removeAttribute("tabindex");
      return;
    }

    showFormatHint();
    bindIntake();
    bindActions();
    bindSettings();
    bindUTools();
    syncSettingsUi();
    render();
  }

  // 兜底：避免任何未捕获异常导致插件静默无响应
  window.addEventListener("unhandledrejection", (event) => {
    console.warn("[ncm2mp3] 未处理的异步异常:", event.reason);
  });

  // 测试出口：仅在外部预先置入 __NCM2MP3_TEST__ 时挂载，运行时无副作用
  if (typeof globalThis.__NCM2MP3_TEST__ === "function") {
    globalThis.__NCM2MP3_TEST__({
      extOf,
      baseName,
      sanitizeName,
      sanitizeFolderName,
      uniqueName,
      formatBytes,
      errorText,
      metaFileStem,
      baseOf,
      normalizeEntries,
      SUPPORTED,
    });
  }

  init();
})();