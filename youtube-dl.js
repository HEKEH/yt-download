#!/usr/bin/env node

const { execFile, spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const YTDLP = "yt-dlp";
/** 仅中英：英语 + 简体 / 繁体（下载阶段都尝试，合并时简体优先） */
const SUB_LANGS = "en,zh-Hans,zh-Hant";
const SUB_FORMAT = "srt";
const COOKIE_BROWSER = "chrome";

function log(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

function info(msg) {
  log("INFO", msg);
}
function warn(msg) {
  log("WARN", msg);
}
function error(msg) {
  log("ERROR", msg);
}

function run(args, opts = {}) {
  const { quiet = false, cwd } = opts;
  return new Promise((resolve, reject) => {
    const proc = execFile(
      YTDLP,
      args,
      {
        maxBuffer: 50 * 1024 * 1024,
        ...(cwd ? { cwd } : {}),
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : stdout?.toString() ?? "";
        const errStr = typeof stderr === "string" ? stderr : stderr?.toString() ?? "";
        if (!quiet) {
          if (out && process.stdout.isTTY) process.stdout.write(out);
          if (errStr && process.stderr.isTTY) process.stderr.write(errStr);
        }
        if (err) {
          const detail = errStr.trim() || out.trim();
          reject(
            new Error(
              err.code === "ENOENT"
                ? `Failed to spawn ${YTDLP}: ${err.message}`
                : `${YTDLP} exited with error\n${detail || err.message}`
            )
          );
          return;
        }
        resolve({ stdout: out, stderr: errStr });
      }
    );
  });
}

/**
 * 流式运行 yt-dlp，实时输出进度、网速（终端下为原生进度条；管道/重定向时用 --newline）。
 */
function runStreaming(args, opts = {}) {
  const { cwd } = opts;
  const inherited = process.stderr.isTTY && process.stdout.isTTY;
  const childArgs = inherited ? args : insertBeforeUrl(args, "--newline");

  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP, childArgs, {
      stdio: inherited ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
      ...(cwd ? { cwd } : {}),
    });

    let stderrBuf = "";
    let stdoutBuf = "";

    proc.on("error", (err) => {
      reject(new Error(`Failed to spawn ${YTDLP}: ${err.message}`));
    });

    if (!inherited) {
      proc.stdout.on("data", (d) => {
        stdoutBuf += d;
        process.stdout.write(d);
      });
      proc.stderr.on("data", (d) => {
        stderrBuf += d;
        process.stderr.write(d);
      });
    }

    proc.on("close", (code, signal) => {
      if (code === 0) {
        resolve({ stdout: stdoutBuf, stderr: stderrBuf });
        return;
      }
      const detail = (stderrBuf || stdoutBuf).trim();
      reject(
        new Error(
          `${YTDLP} exited with code ${code}${signal ? ` (${signal})` : ""}${detail ? `\n${detail}` : ""}`
        )
      );
    });
  });
}

/** 在最后一个 URL 参数前插入 flag（yt-dlp 要求 URL 在最后）。 */
function insertBeforeUrl(args, flag) {
  if (args.length === 0) return [flag];
  const last = args[args.length - 1];
  if (typeof last === "string" && /^https?:\/\//i.test(last)) {
    return [...args.slice(0, -1), flag, last];
  }
  return [flag, ...args];
}

async function checkYtdlp() {
  try {
    await run(["--version"], { quiet: true });
    info(`${YTDLP} is available`);
  } catch (e) {
    error(`${YTDLP} not found. Please install: brew install yt-dlp`);
    throw e;
  }
}

/**
 * 只从浏览器拉一次 cookie，写入 Netscape 文件；后续仅用 --cookies。
 */
async function exportCookiesFromBrowser(url, cookieFile) {
  info(`Exporting cookies from ${COOKIE_BROWSER} (one-time) → ${cookieFile}`);
  await run(
    [
      "--cookies-from-browser",
      COOKIE_BROWSER,
      "--cookies",
      cookieFile,
      "--skip-download",
      "--no-warnings",
      url,
    ],
    { quiet: true }
  );
}

/**
 * 用已导出的 cookie 拉元数据，判断人工 / 自动字幕语言。
 */
async function fetchMeta(url, cookieFile) {
  const { stdout } = await run(
    ["--cookies", cookieFile, "-J", "--skip-download", "--no-warnings", url],
    { quiet: true }
  );
  let meta;
  try {
    meta = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse yt-dlp JSON metadata");
  }
  const manualLangs = Object.keys(meta.subtitles || {});
  const autoLangs = Object.keys(meta.automatic_captions || {});
  return { manualLangs, autoLangs };
}

function pickSubArgs(availManual, availAuto) {
  const subLangList = [...new Set([...availManual, ...availAuto])].join(",");
  if (!subLangList) return { subArgs: [], hasSubs: false };

  const args = ["--sub-lang", subLangList, "--sub-format", SUB_FORMAT, "--convert-subs", SUB_FORMAT];

  if (availManual.length > 0) {
    args.push("--write-sub");
    info("Using manual subtitles (preferred)");
  }
  const needAuto = availAuto.filter((l) => !availManual.includes(l));
  if (needAuto.length > 0 || availManual.length === 0) {
    args.push("--write-auto-sub");
    if (availManual.length === 0) {
      info("No manual subtitles for target langs, using auto-generated where needed");
    } else {
      info(`Auto-generated for: ${needAuto.join(", ") || "some requested langs"}`);
    }
  }
  return { subArgs: args, hasSubs: true };
}

function timeToMs(t) {
  const m = String(t).match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  if (!m) return 0;
  return (((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]) | 0;
}

function msToSrtTime(ms) {
  const z2 = (n) => String(n).padStart(2, "0");
  const z3 = (n) => String(n).padStart(3, "0");
  const s = Math.floor(ms / 1000);
  const frac = ms % 1000;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${z2(h)}:${z2(m)}:${z2(sec)},${z3(frac)}`;
}

function parseSrt(text) {
  const blocks = text.replace(/\r\n/g, "\n").trim().split(/\n\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    if (lines.length < 2) continue;
    let ti = 0;
    if (/^\d+$/.test(lines[0].trim())) ti = 1;
    const timeLine = lines[ti];
    const tm = timeLine.match(
      /(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})/
    );
    if (!tm) continue;
    const start = timeToMs(tm[1].replace(".", ","));
    const end = timeToMs(tm[2].replace(".", ","));
    const body = lines.slice(ti + 1).join("\n").trim();
    cues.push({ start, end, text: body });
  }
  return cues;
}

function overlapMs(a0, a1, b0, b1) {
  const lo = Math.max(a0, b0);
  const hi = Math.min(a1, b1);
  return Math.max(0, hi - lo);
}

/**
 * 以英语时间轴为主；每条英文字幕匹配时间重叠最大的中文。返回按时间排序的结构化条目。
 */
function mergeBilingualToCues(enCues, zhCues) {
  const usedZh = new Set();
  const merged = [];
  let ord = 0;
  for (const en of enCues) {
    let best = -1;
    let bestJ = -1;
    for (let j = 0; j < zhCues.length; j++) {
      if (usedZh.has(j)) continue;
      const z = zhCues[j];
      const ov = overlapMs(en.start, en.end, z.start, z.end);
      if (ov > best) {
        best = ov;
        bestJ = j;
      }
    }
    let zhText = "";
    if (bestJ >= 0 && best > 0) {
      zhText = zhCues[bestJ].text;
      usedZh.add(bestJ);
    }
    merged.push({ start: en.start, end: en.end, en: en.text, zh: zhText, ord: ord++ });
  }
  merged.sort((a, b) => a.start - b.start || a.ord - b.ord);
  return merged;
}

/**
 * 在合并后的中英轨上按「下一条英语条目的开始时间」切开，消除时间重叠；
 * 每条显示：当前条与下一条的英文，再接当前条与下一条的中文（最后一条仅当前条的中英两行）。
 */
function nonOverlapBilingualSrt(merged) {
  if (merged.length === 0) return "";
  const out = [];
  let seq = 1;
  for (let i = 0; i < merged.length; i++) {
    const cur = merged[i];
    const next = merged[i + 1];
    const tStart = cur.start;
    const tEnd = next ? next.start : cur.end;
    if (tEnd <= tStart) continue;

    let body;
    if (next) {
      body = [cur.en || "", cur.zh || "", next.en || "", next.zh || ""].join("\n");
    } else {
      body = cur.zh ? `${cur.en}\n${cur.zh}` : cur.en;
    }

    out.push(`${seq++}\n${msToSrtTime(tStart)} --> ${msToSrtTime(tEnd)}\n${body}\n`);
  }
  return out.join("\n").trimEnd() + "\n";
}

function mergeBilingualSrt(enCues, zhCues) {
  return nonOverlapBilingualSrt(mergeBilingualToCues(enCues, zhCues));
}

/** 视为「主视频」的常见扩展名（含 .part 等未合并片段）。 */
const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v|avi|flv|opus|m4a|part)$/i;

/**
 * 在目录内选取主视频文件：优先与 hint 全名一致，其次文件名以 hint 开头，否则取体积最大者。
 */
function pickMainVideoFile(dir, hintBase) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => VIDEO_EXT.test(f));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const norm = (s) => String(s || "").toLowerCase();
  const hb = norm(hintBase);
  if (hb) {
    const exact = files.find((f) => norm(path.basename(f, path.extname(f))) === hb);
    if (exact) return path.join(dir, exact);
    const pref = files.filter((f) =>
      norm(path.basename(f, path.extname(f))).startsWith(hb),
    );
    if (pref.length) files = pref;
  }
  files.sort((a, b) => {
    const sa = fs.statSync(path.join(dir, a)).size;
    const sb = fs.statSync(path.join(dir, b)).size;
    return sb - sa;
  });
  return path.join(dir, files[0]);
}

/**
 * 根据 marker 路径解析「字幕所在目录」与「与磁盘视频文件名一致的 stem」（含 Part 1 等与 title 不完全一致的情况）。
 */
function resolveSubMergeContext(downloadRoot, videoPathRaw) {
  const trimmed = String(videoPathRaw || "").trim();
  if (!trimmed) return null;

  let absVideo = path.isAbsolute(trimmed)
    ? path.normalize(trimmed)
    : path.resolve(downloadRoot, trimmed);
  const markerBase = path.basename(absVideo, path.extname(absVideo));

  try {
    if (fs.existsSync(absVideo) && fs.statSync(absVideo).isFile()) {
      return {
        dir: path.dirname(absVideo),
        diskBase: path.basename(absVideo, path.extname(absVideo)),
        absVideo,
      };
    }
  } catch {
    return null;
  }

  const sub = path.join(downloadRoot, markerBase);
  if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) {
    const v = pickMainVideoFile(sub, markerBase);
    if (v)
      return {
        dir: path.dirname(v),
        diskBase: path.basename(v, path.extname(v)),
        absVideo: v,
      };
  }

  const dir = path.dirname(absVideo);
  const flat = path.normalize(dir) === path.normalize(downloadRoot);
  if (!flat && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    const v = pickMainVideoFile(dir, markerBase);
    if (v)
      return {
        dir: path.dirname(v),
        diskBase: path.basename(v, path.extname(v)),
        absVideo: v,
      };
  }

  return null;
}

/** 从 `*.en.srt` 推断与 yt-dlp 命名一致的字幕/视频主文件名（无视频文件时使用）。 */
function inferStemFromEnglishSrt(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const enFile = names.find((f) => /\.en(?:[-_][A-Za-z0-9]+)?\.srt$/i.test(f));
  if (!enFile) return null;
  return enFile.replace(/\.en(?:[-_][A-Za-z0-9]+)?\.srt$/i, "");
}

/** 自下载开始后 mtime 最新的、同时含英/中字幕的目录（仅字幕模式 marker 缺失时用）。 */
function findNewestDirWithSubs(downloadRoot, sinceMs) {
  let best = null;
  let bestM = -1;
  let entries;
  try {
    entries = fs.readdirSync(downloadRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(downloadRoot, ent.name);
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if (sinceMs && st.mtimeMs < sinceMs) continue;
    const { enPath, zhPath } = scanSrtPaths(dir, null);
    if (!enPath || !zhPath) continue;
    if (st.mtimeMs >= bestM) {
      bestM = st.mtimeMs;
      best = dir;
    }
  }
  return best;
}

function resolveFromSubtitlesFallback(downloadRoot, sinceMs) {
  const dir = findNewestDirWithSubs(downloadRoot, sinceMs);
  if (!dir) return null;
  const v = pickMainVideoFile(dir, "");
  if (v)
    return {
      dir: path.dirname(v),
      diskBase: path.basename(v, path.extname(v)),
      absVideo: v,
    };
  const stem = inferStemFromEnglishSrt(dir);
  if (!stem) return null;
  return { dir, diskBase: stem, absVideo: null };
}

function scanSrtPaths(dir, videoBaseName) {
  const files = fs.readdirSync(dir);
  let enPath = null;
  let zhHans = null;
  let zhHant = null;
  /** 部分来源使用 zh-CN / zh-TW / zh，与简体/繁体对应识别 */
  let zhCn = null;
  let zhTw = null;
  let zhGeneric = null;
  for (const f of files) {
    if (!f.endsWith(".srt")) continue;
    if (videoBaseName && f === `${videoBaseName}.srt`) continue;
    const full = path.join(dir, f);
    if (/\.en(?:[-_][A-Za-z0-9]+)?\.srt$/i.test(f)) enPath = enPath || full;
    if (/\.zh-Hans\.srt$/i.test(f)) zhHans = full;
    if (/\.zh-Hant\.srt$/i.test(f)) zhHant = full;
    if (/\.zh-CN\.srt$/i.test(f)) zhCn = full;
    if (/\.zh-TW\.srt$/i.test(f)) zhTw = full;
    if (/\.zh\.srt$/i.test(f)) zhGeneric = full;
  }
  const zhPath =
    zhHans || zhCn || zhGeneric || zhHant || zhTw || null;
  return { enPath, zhPath };
}

async function download(url, opts = {}) {
  const { subsOnly = false } = opts;
  info(subsOnly ? `Starting subtitles-only (no video): ${url}` : `Starting download: ${url}`);

  await checkYtdlp();

  const cookieFile = path.join(
    os.tmpdir(),
    `yt-dlp-cookies-${crypto.randomBytes(8).toString("hex")}.txt`
  );
  const markerFile = path.join(
    os.tmpdir(),
    `yt-dlp-lastpath-${crypto.randomBytes(8).toString("hex")}.txt`
  );

  try {
    await exportCookiesFromBrowser(url, cookieFile);
    info("Cookies exported; subsequent steps use --cookies only (no browser).");

    const { manualLangs, autoLangs } = await fetchMeta(url, cookieFile);

    const targetLangs = SUB_LANGS.split(",");
    const availManual = targetLangs.filter((l) => manualLangs.includes(l));
    const availAuto = targetLangs.filter((l) => autoLangs.includes(l));

    info(`Manual subs (en/zh): ${availManual.length ? availManual.join(", ") : "none"}`);
    info(`Auto subs (en/zh): ${availAuto.length ? availAuto.join(", ") : "none"}`);

    const { subArgs, hasSubs } = pickSubArgs(availManual, availAuto);
    if (!hasSubs) warn("No en/zh-Hans/zh-Hant subtitles available for this video");

    const downloadRoot = process.cwd();
    const outTemplate = path
      .join(downloadRoot, "%(title)s", "%(title)s.%(ext)s")
      .split(path.sep)
      .join("/");

    const args = [
      "--cookies",
      cookieFile,
      "-o",
      outTemplate,
      "--no-warnings",
      ...(subsOnly ? ["--skip-download"] : []),
      ...subArgs,
    ];
    if (!subsOnly) {
      args.push("--print-to-file", "after_video:%(filepath)s", markerFile);
    }
    args.push(url);

    const runStartedAt = Date.now();
    info(`Running: ${YTDLP} ${args.filter((a) => a !== cookieFile).join(" ")} [cookies file redacted]`);
    await runStreaming(args);

    let videoPath = "";
    if (!subsOnly) {
      try {
        const raw = fs.readFileSync(markerFile, "utf8").trim();
        const lines = raw.split(/\r?\n/).filter(Boolean);
        videoPath = lines.length ? lines[lines.length - 1] : "";
      } catch {
        warn("Could not read last video path marker; merge will try subtitle folder fallback");
      }
    }

    if (hasSubs) {
      let ctx = videoPath ? resolveSubMergeContext(downloadRoot, videoPath) : null;
      if (!ctx)
        ctx = resolveFromSubtitlesFallback(
          downloadRoot,
          Math.max(0, runStartedAt - 2000)
        );
      if (!ctx) {
        warn("Could not resolve folder / stem for subtitle merge");
      } else {
        const { dir, diskBase } = ctx;
        const { enPath, zhPath } = scanSrtPaths(dir, diskBase);
        if (enPath && zhPath && fs.existsSync(enPath) && fs.existsSync(zhPath)) {
          const merged = mergeBilingualSrt(
            parseSrt(fs.readFileSync(enPath, "utf8")),
            parseSrt(fs.readFileSync(zhPath, "utf8"))
          );
          const mergedOut = path.join(dir, `${diskBase}.srt`);
          fs.writeFileSync(mergedOut, merged, "utf8");
          info(`Wrote bilingual subtitles: ${mergedOut}`);
        } else {
          warn(
            `Bilingual merge skipped (need both en and zh srt in ${dir}). en=${Boolean(enPath)} zh=${Boolean(zhPath)}`
          );
        }
      }
    }

    info(subsOnly ? "Subtitles step finished." : "Download completed successfully!");
  } finally {
    for (const f of [cookieFile, markerFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }
}

// --- Main ---
const SUBS_ONLY_FLAGS = new Set(["--subs-only", "--subtitles-only", "--no-video"]);

function parseCli(argv) {
  const tokens = argv.slice(2);
  const subsOnly = tokens.some((t) => SUBS_ONLY_FLAGS.has(t));
  const rest = tokens.filter((t) => !SUBS_ONLY_FLAGS.has(t));
  const url = rest.find((t) => /^https?:\/\//i.test(t));
  return { url, subsOnly };
}

const { url, subsOnly } = parseCli(process.argv);

if (!url) {
  error("Usage: node youtube-dl.js [--subs-only] <youtube-url>");
  error("  --subs-only | --subtitles-only | --no-video   Only fetch + merge subtitles (no video).");
  error("Example: node youtube-dl.js https://www.youtube.com/watch?v=ssHLN9CQnxc");
  error("Example: node youtube-dl.js --subs-only https://www.youtube.com/watch?v=ssHLN9CQnxc");
  process.exit(1);
}

const youtubeRegex =
  /^(https?:\/\/)?(www\.)?(youtube\.com\/(watch\?v=|shorts\/)|youtu\.be\/).+/;
if (!youtubeRegex.test(url)) {
  error(`Invalid YouTube URL: ${url}`);
  process.exit(1);
}

download(url, { subsOnly }).catch((err) => {
  error(`Fatal: ${err.message}`);
  process.exit(1);
});
