"use strict";

/**
 * 在线歌词解析（与播放器无关）
 *
 * 数据源（均免密钥）：
 *   1. 酷狗  v3 搜索 → lyrics.kugou.com 按 hash 查候选 → 下载 base64 LRC
 *   2. lrclib.net  /api/search → syncedLyrics（LRC）
 *
 * 两个源都失败才判定「无歌词」。结果按 title|artist|duration 落盘缓存，
 * 命中缓存时零网络请求。
 *
 * 只输出 lyric-kit 的 LyricLine 结构，渲染端不关心歌词从哪来。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const REQ_TIMEOUT_MS = 8000;
/** 歌词缓存有效期：正结果 30 天，负结果 1 天 */
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const NEGATIVE_TTL_MS = 24 * 3600 * 1000;

// ─────────────────────────────────────────────────────────────
// 文本归一化
// ─────────────────────────────────────────────────────────────

/** 小写、去标点、去空白，用于跨源比较标题 */
const norm = (value) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

/** 去掉标题里的括注：不由己（《黑神话：悟空》火焰山片尾曲）（Destiny）→ 不由己 */
const coreTitle = (title) =>
  String(title || "")
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** 艺术家取第一个（陈彼得 / 8082Audio → 陈彼得） */
const primaryArtist = (artist) =>
  String(artist || "")
    .split(/\s*[\/、,，&]\s*|\s+feat\.?\s+|\s+ft\.?\s+/i)
    .map((s) => s.trim())
    .filter(Boolean)[0] || "";

// ─────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────

async function fetchText(url, headers = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQ_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, ...headers },
      signal: ctl.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (error) {
    return { ok: false, status: 0, text: "", error: String(error && error.message) };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, headers) {
  const res = await fetchText(url, headers);
  if (!res.ok) return { ok: false, status: res.status, data: null, error: res.error };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text) };
  } catch (error) {
    return { ok: false, status: res.status, data: null, error: "json-parse" };
  }
}

// ─────────────────────────────────────────────────────────────
// LRC 解析
// ─────────────────────────────────────────────────────────────

/** 制作人员行：这些不是歌词，命中就丢 */
const CREDIT_RE =
  /^\s*(作词|作曲|编曲|制作人|监制|混音|母带|录音|吉他|贝斯|鼓|键盘|弦乐|铜管|和声|统筹|出品|发行|词|曲|演唱|原唱|翻唱|录音棚|制作统筹|音乐制作|OP|SP)\s*[:：]/;

const TIME_TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/**
 * LRC → LyricLine[]
 * 支持一行多个时间标签、[offset:] 元数据；行尾时间由下一行推出
 */
function parseLrc(raw) {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  let offsetMs = 0;
  const offsetMatch = text.match(/\[offset:\s*(-?\d+)\s*\]/i);
  if (offsetMatch) offsetMs = Number(offsetMatch[1]) || 0;

  const entries = [];
  for (const line of text.split("\n")) {
    const stamps = [];
    TIME_TAG_RE.lastIndex = 0;
    let m;
    while ((m = TIME_TAG_RE.exec(line)) !== null) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const fracRaw = m[3] || "";
      // [mm:ss.xx] 两位是厘秒，三位是毫秒
      const frac = fracRaw ? Number(fracRaw) / (fracRaw.length === 3 ? 1 : 10) * (fracRaw.length === 3 ? 1 : 10) : 0;
      const ms = min * 60000 + sec * 1000 + (fracRaw ? Number(fracRaw.padEnd(3, "0").slice(0, 3)) : 0);
      stamps.push(ms);
      void frac;
    }
    if (!stamps.length) continue;
    const content = line.replace(TIME_TAG_RE, "").trim();
    for (const start of stamps) entries.push({ start, text: content });
  }

  if (!entries.length) return [];
  entries.sort((a, b) => a.start - b.start);

  // 丢制作人员行，但保留空行（空行是歌词之间的停顿）
  const kept = entries.filter((e) => !CREDIT_RE.test(e.text));

  const lines = [];
  for (let i = 0; i < kept.length; i += 1) {
    const cur = kept[i];
    const next = kept[i + 1];
    const startTime = Math.max(0, cur.start + offsetMs);
    const endTime = next && next.start > cur.start ? next.start + offsetMs : startTime + 4000;
    lines.push({
      id: `L${i + 1}`,
      words: [{ startTime, endTime: Math.max(endTime, startTime + 200), word: cur.text }],
      translatedLyric: "",
      romanLyric: "",
      startTime,
      endTime: Math.max(endTime, startTime + 200),
      isBG: false,
      isDuet: false,
    });
  }
  return lines;
}

/** 纯文本歌词（无时间轴）→ 按字符数分配时间，只能当兜底 */
function plainToLines(plain, durationMs) {
  const rows = String(plain || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !CREDIT_RE.test(s));
  if (!rows.length) return [];
  const total = Math.max(durationMs || rows.length * 4000, rows.length * 1200);
  const weights = rows.map((s) => Math.max(2, s.length));
  const sum = weights.reduce((a, b) => a + b, 0);
  const lines = [];
  let cursor = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const span = Math.max(900, Math.round((weights[i] / sum) * total));
    const startTime = cursor;
    const endTime = cursor + span;
    cursor = endTime;
    lines.push({
      id: `L${i + 1}`,
      words: [{ startTime, endTime, word: rows[i] }],
      translatedLyric: "",
      romanLyric: "",
      startTime,
      endTime,
      isBG: false,
      isDuet: false,
    });
  }
  return lines;
}

// ─────────────────────────────────────────────────────────────
// 源 1：酷狗
// ─────────────────────────────────────────────────────────────

async function kugouLyrics(query, title, durationMs) {
  const search = await fetchJson(
    "http://mobilecdn.kugou.com/api/v3/search/song?format=json&page=1&pagesize=8&showtype=1&keyword=" +
      encodeURIComponent(query),
  );
  const info = search.ok && search.data && search.data.data && search.data.data.info;
  if (!Array.isArray(info) || !info.length) return null;

  const wantedTitle = norm(coreTitle(title) || title);
  const wantedDur = Math.round((Number(durationMs) || 0) / 1000);

  // 标题必须对得上；对得上再按时长接近程度排序
  const scored = [];
  for (const item of info) {
    const songName = norm(item.songname || item.songname_original || "");
    if (!songName || !wantedTitle) continue;
    let titleScore = 0;
    if (songName === wantedTitle) titleScore = 1;
    else if (songName.includes(wantedTitle) || wantedTitle.includes(songName)) titleScore = 0.72;
    if (titleScore < 0.6) continue;
    const dur = Number(item.duration) || 0;
    const durDelta = wantedDur && dur ? Math.abs(dur - wantedDur) : 0;
    if (wantedDur && dur && durDelta > 12) continue;
    scored.push({ item, score: titleScore * 100 - durDelta });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);

  for (const candidate of scored.slice(0, 3)) {
    const item = candidate.item;
    const hash = item.hash;
    if (!hash) continue;
    const lyr = await fetchJson(
      "https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=" +
        encodeURIComponent(item.songname || title) +
        "&duration=" +
        (Number(item.duration) || 0) * 1000 +
        "&hash=" +
        encodeURIComponent(hash),
    );
    const cands = lyr.ok && lyr.data && lyr.data.candidates;
    if (!Array.isArray(cands) || !cands.length) continue;

    const best = cands[0];
    const dl = await fetchJson(
      "https://lyrics.kugou.com/download?ver=1&client=pc&id=" +
        encodeURIComponent(best.id) +
        "&accesskey=" +
        encodeURIComponent(best.accesskey) +
        "&fmt=lrc&charset=utf8",
    );
    if (!dl.ok || !dl.data || !dl.data.content) continue;
    let lrc = "";
    try {
      lrc = Buffer.from(dl.data.content, "base64").toString("utf8");
    } catch {
      continue;
    }
    const lines = parseLrc(lrc);
    if (lines.length >= 4) return { lines, source: "kugou", matched: item.songname || title };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 源 2：lrclib
// ─────────────────────────────────────────────────────────────

async function lrclibLyrics(query, title, durationMs) {
  const res = await fetchJson("https://lrclib.net/api/search?q=" + encodeURIComponent(query), {
    "Lrclib-Client": "desktop-island v1 (https://github.com/IceiNate/desktop-island)",
  });
  const hits = res.ok && Array.isArray(res.data) ? res.data : [];
  if (!hits.length) return null;

  const wantedTitle = norm(coreTitle(title) || title);
  const wantedDur = Number(durationMs) || 0;

  const scored = [];
  for (const hit of hits) {
    const name = norm(hit.trackName || "");
    if (!name || !wantedTitle) continue;
    let titleScore = 0;
    if (name === wantedTitle) titleScore = 1;
    else if (name.includes(wantedTitle) || wantedTitle.includes(name)) titleScore = 0.75;
    if (titleScore < 0.6) continue;
    const durMs = (Number(hit.duration) || 0) * 1000;
    const durDelta = wantedDur && durMs ? Math.abs(durMs - wantedDur) : 0;
    if (wantedDur && durMs && durDelta > 8000) continue;
    const synced = hit.syncedLyrics ? 1 : 0;
    scored.push({ hit, score: titleScore * 100 + synced * 40 - durDelta / 1000 });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);

  for (const { hit } of scored.slice(0, 3)) {
    if (hit.syncedLyrics) {
      const lines = parseLrc(hit.syncedLyrics);
      if (lines.length >= 4) return { lines, source: "lrclib", matched: hit.trackName };
    }
  }
  // 只有纯文本时按字数铺时间，聊胜于无
  const plain = scored.find((s) => s.hit.plainLyrics);
  if (plain) {
    const lines = plainToLines(plain.hit.plainLyrics, Number(durationMs) || 0);
    if (lines.length >= 4) return { lines, source: "lrclib-plain", matched: plain.hit.trackName };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 缓存 + 主入口
// ─────────────────────────────────────────────────────────────

function cacheFile(cacheDir, title, artist, durationMs) {
  const key = crypto
    .createHash("sha1")
    .update(`${norm(title)}|${norm(artist)}|${Math.round((Number(durationMs) || 0) / 1000)}`)
    .digest("hex");
  return path.join(cacheDir, `${key}.json`);
}

function readCache(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const ttl = parsed.ok ? CACHE_TTL_MS : NEGATIVE_TTL_MS;
    if (Date.now() - Number(parsed.ts || 0) > ttl) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(file, payload) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...payload, ts: Date.now() }), "utf8");
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

/**
 * 解析歌词
 * @param {object} options
 * @param {string} options.title    SMTC 上报的标题
 * @param {string} options.artist   SMTC 上报的艺术家
 * @param {number} options.durationMs 时长（毫秒）
 * @param {string} options.cacheDir 缓存目录
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<{ok: boolean, lines: Array, source: string, matched?: string, reason?: string}>}
 */
async function resolveLyrics({ title, artist, durationMs, cacheDir, log }) {
  const say = typeof log === "function" ? log : () => {};
  if (!title) return { ok: false, lines: [], source: "none", reason: "no-title" };

  const file = cacheDir ? cacheFile(cacheDir, title, artist, durationMs) : null;
  if (file) {
    const cached = readCache(file);
    if (cached) {
      say(`lyrics cache hit ${cached.source} lines=${(cached.lines || []).length}`);
      return { ok: !!cached.ok, lines: cached.lines || [], source: cached.source || "cache", matched: cached.matched };
    }
  }

  const core = coreTitle(title) || title;
  const singer = primaryArtist(artist);
  const queries = [`${title} ${artist}`.trim()];
  if (core !== title || singer) queries.push(`${core} ${singer}`.trim());
  if (core && core !== title) queries.push(core);

  const seen = new Set();
  for (const query of queries) {
    if (!query || seen.has(query)) continue;
    seen.add(query);
    try {
      const kg = await kugouLyrics(query, title, durationMs);
      if (kg) {
        say(`lyrics kugou ok query="${query}" lines=${kg.lines.length}`);
        if (file) writeCache(file, { ok: true, lines: kg.lines, source: kg.source, matched: kg.matched });
        return { ok: true, lines: kg.lines, source: kg.source, matched: kg.matched };
      }
    } catch (error) {
      say(`kugou failed: ${error && error.message}`);
    }
    try {
      const lr = await lrclibLyrics(query, title, durationMs);
      if (lr) {
        say(`lyrics lrclib ok query="${query}" source=${lr.source} lines=${lr.lines.length}`);
        if (file) writeCache(file, { ok: true, lines: lr.lines, source: lr.source, matched: lr.matched });
        return { ok: true, lines: lr.lines, source: lr.source, matched: lr.matched };
      }
    } catch (error) {
      say(`lrclib failed: ${error && error.message}`);
    }
  }

  if (file) writeCache(file, { ok: false, lines: [], source: "none" });
  return { ok: false, lines: [], source: "none", reason: "not-found" };
}

module.exports = { resolveLyrics, parseLrc, coreTitle, primaryArtist };
