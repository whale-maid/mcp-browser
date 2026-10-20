/**
 * frames.mjs — 把「这一集长什么样」压成一张总览图（3×3 等）。
 *
 * 两条路，先便宜的：
 *  1) `sprite`：B 站进度条缩略图（`x/player/videoshot`，默认 10×10 的 160×90 雪碧图）
 *     ⇒ 纯 HTTP + sharp 拼图，几百毫秒、免 ffmpeg、**不依赖任何浏览器后端**（扩展/原生浏览器都能用）。
 *  2) `browser`：在真页面里 `seek` 到时间点再截视频框 ⇒ 画质更好、慢一些，仅 managed / cdp 后端可用。
 *
 * 合成用 sharp（pnpm store 里的 0.35.3）：拼底板 + composite + SVG 叠字幕条，不装别的图像库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA, loadSharp, sha1, shotPath } from './util.mjs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const API = 'https://api.bilibili.com';

function mmssLocal(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(t / 60);
  return String(m).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}

export function pickTimes(totalSec, { at = [], pct = null, count = 9 } = {}) {
  const cleanList = (arr) => arr.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  if (Array.isArray(at) && at.length) return cleanList(at);
  if (typeof at === 'string' && at.trim() !== '') {
    const arr = cleanList(at.split(',').map((s) => s.trim()).filter(Boolean));
    if (arr.length) return arr;
  }
  if (!totalSec || totalSec <= 0) return [];
  const n = Math.max(1, Math.min(16, Number(count) || 9));
  const ps =
    pct === null || pct === undefined || pct === ''
      ? Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) / n) * 100))
      : String(pct)
          .split(',')
          .map(Number)
          .filter((x) => Number.isFinite(x))
          .map((x) => Math.min(99, Math.max(0, x)));
  return ps.map((p) => Math.round((p / 100) * totalSec));
}

async function fetchBuf(url, referer = REFERER) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer, accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`抓图 HTTP ${res.status}：${url.slice(0, 90)}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 内容寻址落盘（重复下载自动命中；上旬大扫除清一次）。 */
function keepSheet(buf, ext = 'jpg') {
  const dir = path.join(DATA, 'frames');
  fs.mkdirSync(dir, { recursive: true });
  const name = sha1(buf).slice(0, 16) + '.' + ext;
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
  return file;
}

function labelSvg({ width, height, labels, cellW, cellH, gap, pad, headH }) {
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const parts = [];
  for (const item of labels) {
    const col = item.col;
    const row = item.row;
    const x = pad + col * (cellW + gap) + 6;
    const y = pad + headH + row * (cellH + gap) + cellH - 8;
    parts.push(
      `<g><rect x="${x - 4}" y="${y - 13}" rx="9" ry="9" width="${Math.max(34, item.label.length * 7.4 + 12)}" height="18" fill="rgba(0,0,0,0.66)"/>` +
        `<text x="${x + 2}" y="${y}" font-family="Segoe UI,Microsoft YaHei,sans-serif" font-size="12" font-weight="600" fill="#ffffff">${esc(item.label)}</text></g>`,
    );
  }
  return `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><style>text{dominant-baseline:auto}</style>${parts.join('')}</svg>`;
}

/**
 * 拼一张联系表。cells = [{ buf, label }]；返回 { file, width, height }。
 */
export async function composeSheet({ title = '', cells = [], cols = 3, cellW = 340, cellH = 191, tag = 'frames' }) {
  const sharp = loadSharp();
  if (cells.length === 0) throw new Error('没有可拼的帧');
  const gap = 8;
  const pad = 12;
  const headH = title ? 30 : 0;
  const rows = Math.max(1, Math.ceil(cells.length / cols));
  const width = pad * 2 + cols * cellW + (cols - 1) * gap;
  const height = pad * 2 + headH + rows * cellH + (rows - 1) * gap;

  const layers = [];
  for (let i = 0; i < cells.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = pad + col * (cellW + gap);
    const top = pad + headH + row * (cellH + gap);
    const thumb = await sharp(cells[i].buf, { failOn: 'none' })
      .resize(cellW, cellH, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();
    layers.push({ input: thumb, left, top });
  }

  const headSvg = title
    ? `<svg width="${width}" height="${headH}" xmlns="http://www.w3.org/2000/svg"><text x="${pad}" y="21" font-family="Segoe UI,Microsoft YaHei,sans-serif" font-size="15" font-weight="600" fill="#f2f2f2">${String(
        title,
      )
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .slice(0, 96)}</text></svg>`
    : null;
  if (headSvg) layers.push({ input: Buffer.from(headSvg), left: 0, top: 0 });

  const labels = cells.map((c, i) => ({ col: i % cols, row: Math.floor(i / cols), label: c.label || '' }));
  layers.push({
    input: Buffer.from(labelSvg({ width, height, labels, cellW, cellH, gap, pad, headH })),
    left: 0,
    top: 0,
  });

  const file = shotPath(tag, 'png');
  await sharp({
    create: { width, height, channels: 3, background: { r: 17, g: 17, b: 17 } },
  })
    .composite(layers)
    .png()
    .toFile(file);
  return { file, width, height };
}

function cellOf(idx, geom) {
  const perSheet = geom.xLen * geom.yLen;
  const sheet = Math.floor(idx / perSheet);
  const within = idx % perSheet;
  return {
    sheet,
    col: within % geom.xLen,
    row: Math.floor(within / geom.xLen),
    x: (within % geom.xLen) * geom.xSize,
    y: Math.floor(within / geom.xLen) * geom.ySize,
  };
}

/** B 站缩略图元数据（公开接口）。 */
export async function spriteMeta({ bvid, cid, page = 1 }) {
  const url = `${API}/x/player/videoshot?bvid=${bvid}&cid=${cid}&index=${Math.max(1, Number(page) || 1)}`;
  const res = await fetch(url, { headers: { 'user-agent': UA, referer: REFERER }, signal: AbortSignal.timeout(20000) });
  const json = await res.json().catch(() => ({}));
  if (json.code !== 0 || !json.data || !Array.isArray(json.data.image) || json.data.image.length === 0) {
    throw new Error('这条片子没有进度条缩略图（videoshot 空）：' + (json.message || json.code));
  }
  const d = json.data;
  return {
    geom: {
      xLen: Number(d.img_x_len) || 10,
      yLen: Number(d.img_y_len) || 10,
      xSize: Number(d.img_x_size) || 160,
      ySize: Number(d.img_y_size) || 90,
    },
    index: (Array.isArray(d.index) ? d.index : []).map(Number),
    sheets: (d.image || []).map((u) => (String(u).startsWith('//') ? 'https:' + String(u) : String(u))),
    total: Number(d.total) || 0,
  };
}

/** 雪碧图路线：不依赖浏览器后端。 */
export async function framesFromSprite({ video, at = [], pct = null, count = 9, cols = 3 }) {
  if (!video || !video.bvid || !video.cid) throw new Error('雪碧图路线需要 bvid + cid');
  const meta = await spriteMeta({ bvid: video.bvid, cid: video.cid, page: video.page || 1 });
  const sharp = loadSharp();
  const sheetBufs = [];
  for (const u of meta.sheets) {
    const buf = await fetchBuf(u);
    keepSheet(buf, (u.match(/\.(\w+)(?:\?|$)/) || [, 'jpg'])[1]);
    sheetBufs.push(buf);
  }
  const duration = Number(video.duration) || meta.index[meta.index.length - 1] || 0;
  const wanted = pickTimes(duration, { at, pct, count });
  if (wanted.length === 0) throw new Error('拿不到时长：用 at 直接给秒数（11,45,90）');

  const cells = [];
  for (const t of wanted) {
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < meta.index.length; i++) {
      const diff = Math.abs(meta.index[i] - t);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    const pos = cellOf(best, meta.geom);
    const src = sheetBufs[pos.sheet] || sheetBufs[sheetBufs.length - 1];
    if (!src) break;
    const buf = await sharp(src, { failOn: 'none' })
      .extract({ left: pos.x, top: pos.y, width: meta.geom.xSize, height: meta.geom.ySize })
      .png()
      .toBuffer();
    cells.push({ buf, label: mmssLocal(meta.index[best] ?? t) });
  }
  const sheet = await composeSheet({
    title: `【缩略图总览】${video.title || video.bvid} · P${video.page || 1} · ${cells.length} 帧`,
    cells,
    cols,
    tag: 'frames-sprite',
  });
  return {
    source: 'sprite',
    ...sheet,
    frames: wanted.map((t, i) => ({ at: Math.round(t), label: cells[i]?.label || mmssLocal(t) })),
    fps: 0,
  };
}

/** 浏览器路线：在真页面里 seek 再截视频框（要 evalPage / shotClip 两个口子）。 */
export async function framesFromPage({ evalPage, shotClip, at = [], pct = null, count = 9, cols = 3, title = '' }) {
  const dur = Number(await evalPage(`(() => { const v = document.querySelector('video'); return v && Number.isFinite(v.duration) ? v.duration : 0 })()`)) || 0;
  const wanted = pickTimes(dur, { at, pct, count });
  if (wanted.length === 0) throw new Error('拿不到视频时长：用 at 直接给秒数（11,45,90）');
  const cells = [];
  for (const t of wanted) {
    const ok = await evalPage(`(async () => {
      const v = document.querySelector('video');
      if (!v) return false;
      try { v.pause(); } catch {}
      try {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', finish); resolve(); };
          v.addEventListener('seeked', finish);
          v.currentTime = ${Number(t)};
          setTimeout(finish, 3500);
        });
      } catch {}
      return true;
    })()`);
    if (ok === false) throw new Error('seek 失败（页面上没有 <video>）');
    await new Promise((r) => setTimeout(r, 320));
    const buf = await shotClip();
    if (buf) cells.push({ buf, label: mmssLocal(t) });
  }
  const sheet = await composeSheet({
    title: `【抽帧总览】${title} · ${cells.length} 帧`,
    cells,
    cols,
    tag: 'frames-browser',
  });
  return { source: 'browser', ...sheet, duration: dur, frames: wanted.map((t) => ({ at: Math.round(t), label: mmssLocal(t) })) };
}
