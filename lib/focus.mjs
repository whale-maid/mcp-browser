/**
 * focus.mjs — 「一起逛」的那一半：共用「现在看哪儿」+ 一个「等人」。
 *
 * 不做同屏、不抢鼠标：谁翻页谁广播一条 focus，另一头可以跟过去（各开各的浏览器到同一个 URL）。
 * 落在 `mcp-browser/.data/focus.json`（当前）+ `focus.jsonl`（历史）+ `notes.jsonl`（说的话）。
 *
 * 为什么用文件而不是进程内状态：本体在主会话（dsh web 里的 MCP 子进程），分身在她自己的车道
 * （另一个进程）。文件是两边都够得着、又不需要谁先起来的最小公共面；分身用
 * `read_workspace_file` 直接读 `mcp-browser/.data/focus.json` 就能跟上。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA, appendJsonl, now, readJson, sleep, writeJson } from './util.mjs';

export const FOCUS = path.join(DATA, 'focus.json');
export const FOCUS_LOG = path.join(DATA, 'focus.jsonl');
export const NOTES = path.join(DATA, 'notes.jsonl');

export function readFocus() {
  return readJson(FOCUS, null);
}

export function readNotes(limit = 6) {
  try {
    const lines = fs
      .readFileSync(NOTES, 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-Math.max(1, limit));
    return lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { text: l, at: 0 };
      }
    });
  } catch {
    return [];
  }
}

/** 广播「我现在看这儿」（snapshot 是 pagesnap 的返回；可以只给 url/title）。 */
export function broadcastFocus({ who = 'body', snap = {}, note = '' } = {}) {
  const url = String(snap.url || '');
  const bv = url.match(/BV[0-9A-Za-z]{10}/);
  const f = {
    at: now(),
    who: String(who || 'body'),
    url,
    title: String(snap.title || ''),
    anchor: String(snap.selection || '').slice(0, 300),
    video: snap.video
      ? { t: snap.video.t, dur: snap.video.dur, paused: snap.video.paused, src: String(snap.video.src || '').slice(0, 160) }
      : null,
    bvid: bv ? bv[0] : '',
    note: String(note || '').slice(0, 500),
    backend: String(snap.backend || ''),
  };
  writeJson(FOCUS, f);
  appendJsonl(FOCUS_LOG, f);
  return f;
}

export function sayNote({ who = 'body', text = '' } = {}) {
  const n = { at: now(), who: String(who || 'body'), text: String(text || '').slice(0, 1000) };
  appendJsonl(NOTES, n);
  return n;
}

/**
 * 等人：阻塞到「焦点换人 / 有人说话」，或超时。
 * since 取调用这一刻已有的最新 at，比它新、且不是自己的，才算事件。
 */
export async function waitFocus({ who = 'body', timeoutMs = 120000 } = {}) {
  const startFocus = readFocus();
  const sinceFocus = startFocus ? Number(startFocus.at) || 0 : 0;
  const seedNotes = readNotes(8);
  let sinceNote = seedNotes.length ? Math.max(...seedNotes.map((n) => Number(n.at) || 0)) : 0;
  const deadline = Date.now() + Math.max(1000, Math.min(600000, Number(timeoutMs) || 120000));

  while (Date.now() < deadline) {
    await sleep(600);
    const cur = readFocus();
    if (cur && Number(cur.at) > sinceFocus && cur.who !== who) {
      return { ok: true, event: 'focus', focus: cur, notes: readNotes(4) };
    }
    for (const n of readNotes(8)) {
      const at = Number(n.at) || 0;
      if (at > sinceNote && n.who !== who) {
        sinceNote = at;
        return { ok: true, event: 'note', note: n, focus: cur || startFocus };
      }
      if (at > sinceNote) sinceNote = at;
    }
  }
  return {
    ok: true,
    event: 'timeout',
    waitedMs: Math.round(Math.min(timeoutMs, 600000)),
    focus: readFocus(),
    hint: '这段时间没人动过。要用一句话叫对方，用 browse_say。',
  };
}
