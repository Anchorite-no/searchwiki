// 引用核对：弱模型写的每条断言都要带出处，这里检查出处是不是真的。
// 这是让弱模型出错变便宜的那一道：核对不过的断言直接剔除，不进词条。
// 出处有两种：文件里的一段原文（path 是文件，quote 是逐字引用），或者目录里有什么（path 是目录，quote 是其中的条目名）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { SwError } from './scope.mjs';
import { readLines, visibleEntries, CUT, LIMITS } from './tools.mjs';
import { whenOf } from './facts.mjs';

export const MIN_QUOTE = 6; // 太短的引用没有分辨力，「80」这样的片段哪里都能找到
export const MAX_QUOTE = 800; // 引用是用来指位置的，不是用来搬运整段内容的
const NEAR = 8; // 出处上下各看几行，用来判断「附近的内容后来改过没有」，也用来找断言里的数字
const squash = (s) => s.replace(/\s+/g, ' ').trim();
const ctxOf = (lines, start, end) => crypto.createHash('sha1').update(lines.slice(Math.max(0, start - 1 - NEAR), end + NEAR).join('\n')).digest('hex').slice(0, 12);

// ---- 数字 ----
// 能机械检查的只有数字：断言和结论里出现的数字，应该能在出处里找到。

/** 一段文字里值得核对的数字。提交编号、哈希这类长串里的数字片段不算，年份和两位以内的整数也不算。 */
export function numbersIn(text) {
  const s = String(text || '').replace(/[A-Za-z0-9_-]{12,}/g, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? ' ' : m));
  const out = [];
  for (const raw of s.match(/\d+(?:[.,]\d+)*/g) || []) {
    const n = raw.replace(/,/g, '');
    if (n.replace(/\D/g, '').length < 3 && !n.includes('.')) continue; // 「02」「4 个」到处都是
    if (/^(19|20)\d\d$/.test(n)) continue; // 年份
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/** 把一段出处文字准备成可以反复查询的样子。 */
export function supportOf(text) {
  const s = String(text || '');
  const parsed = [];
  for (const raw of s.match(/\d+(?:[.,]\d+)*/g) || []) {
    const n = raw.replace(/,/g, '');
    if ((n.match(/\./g) || []).length <= 1) { const v = Number(n); if (Number.isFinite(v)) parsed.push(v); }
  }
  return { text: s, parsed };
}

/** 这个数字在出处里有没有。字面出现算；四舍五入或少写几位小数后相等也算（原文 57.222375，写成 57.2224 或 57.22）。 */
export function supported(raw, sup) {
  const n = raw.replace(/,/g, '');
  if (sup.text.includes(n) || sup.text.includes(raw)) return true;
  if ((n.match(/\./g) || []).length > 1) return false; // 9.0.0 这类版本号只认字面
  const v = Number(n);
  if (!Number.isFinite(v)) return false;
  const tol = 0.5 * 10 ** -(n.split('.')[1] || '').length + 1e-9;
  return sup.parsed.some((x) => Math.abs(x - v) <= tol);
}

/** text 里有哪些数字在 support 里找不到。 */
export function numbersMissing(text, support) {
  const sup = typeof support === 'string' ? supportOf(support) : support;
  return numbersIn(text).filter((raw) => !supported(raw, sup));
}

// ---- 断言 ----

function cleanQuote(q) {
  let s = String(q).replace(/\r\n?/g, '\n');
  const cut = s.indexOf(CUT.trim());
  if (cut >= 0) s = s.slice(0, cut);
  // 模型有时把 read 返回的行号前缀也抄了进来
  if (s.split('\n').every((l) => /^\s*\d+: /.test(l) || !l.trim())) s = s.split('\n').map((l) => l.replace(/^\s*\d+: /, '')).join('\n');
  return s.replace(/^\n+|\n+$/g, '');
}

/** 目录型出处：quote 里写的条目是不是都在这个目录下。 */
function verifyDir(scope, base, dir, allow) {
  let ents;
  try { ents = visibleEntries(scope, dir.abs, dir.rel); } catch { return { ...base, status: 'bad_path' }; }
  const names = new Set(ents.map((e) => e.name.toLowerCase()));
  const want = base.quote.split(/[\s,，、;；|]+/).map((t) => t.replace(/[/\\]+$/, '')).filter((t) => t && !/^\d+$/.test(t) && t !== '字节');
  if (!want.length || want.length > 40) return { ...base, path: dir.rel, status: 'missing' };
  if (!want.every((t) => names.has(t.toLowerCase()))) return { ...base, path: dir.rel, status: 'missing' };
  const miss = numbersMissing(base.text, `${base.quote}\n${dir.rel}\n${allow}\n${ents.length}\n${ents.map((e) => e.name).join('\n')}`);
  if (miss.length) return { ...base, path: dir.rel, status: 'mismatch', missing: miss };
  return { ...base, path: dir.rel, start: 0, end: 0, kind: 'dir', status: 'ok' };
}

/**
 * 核对一条断言。返回 { status, path, start, end, quote, … }。
 * status: ok | missing | mismatch | too_short | too_long | bad_path | binary | too_big | malformed
 * @param {{allow?: string}} [opts] allow: 提问的原话。断言里重复问题里的数字（「不是 310」）不算没有出处
 */
export function verifyClaim(scope, claim, { allow = '' } = {}) {
  if (!claim || typeof claim !== 'object' || typeof claim.path !== 'string' || typeof claim.quote !== 'string') return { ...claim, status: 'malformed' };
  const quote = cleanQuote(claim.quote);
  const text = typeof claim.text === 'string' ? claim.text.trim().slice(0, 200) : '';
  // 行号可能是任何东西（字符串、对象、NaN），只认数字和数字样子的字符串
  const num = (v) => { const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : 0; return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
  const base = { text, path: claim.path.slice(0, 400), start: num(claim.start), end: num(claim.end), quote: quote.slice(0, MAX_QUOTE) };
  if (quote.length > MAX_QUOTE) return { ...base, status: 'too_long' };

  let f;
  try {
    const r = scope.resolve(claim.path);
    if (fs.existsSync(r.abs) && fs.statSync(r.abs).isDirectory()) return squash(quote) ? verifyDir(scope, base, r, allow) : { ...base, status: 'too_short' };
    if (squash(quote).length < MIN_QUOTE) return { ...base, status: 'too_short' };
    f = scope.file(claim.path);
  } catch (e) {
    if (e instanceof SwError) return { ...base, status: squash(quote).length < MIN_QUOTE ? 'too_short' : 'bad_path' };
    throw e;
  }
  base.path = f.rel;
  let lines;
  try {
    lines = readLines(f.abs);
  } catch {
    return { ...base, status: 'bad_path' };
  }
  if (!lines) return { ...base, status: 'binary' };
  if (lines.length > 400000) return { ...base, status: 'too_big' };

  const hits = [];
  const whole = lines.join('\n');
  // 一：逐字。可能出现多处，取离模型给的行号最近的一处
  for (let i = whole.indexOf(quote); i >= 0 && hits.length < 200; i = whole.indexOf(quote, i + 1)) {
    let line = 1;
    for (let k = 0; k < i; k++) if (whole.charCodeAt(k) === 10) line++;
    hits.push({ start: line, end: line + quote.split('\n').length - 1, loose: false });
  }
  // 二：只有空白不一样（缩进、行尾空格、被折成一行）也算
  if (!hits.length) {
    const q = squash(quote);
    const span = Math.min(lines.length, quote.split('\n').length + 3);
    for (let i = 0; i < lines.length && hits.length < 50; i++) {
      if (!lines[i].trim()) continue;
      for (let n = 1; n <= span && i + n <= lines.length; n++) {
        const win = squash(lines.slice(i, i + n).join(' '));
        if (win.includes(q)) { hits.push({ start: i + 1, end: i + n, loose: true }); break; }
        if (win.length > q.length + LIMITS.lineChars * 4) break;
      }
    }
  }
  if (!hits.length) return { ...base, status: 'missing' };
  const want = base.start || 1;
  hits.sort((a, b) => Math.abs(a.start - want) - Math.abs(b.start - want));
  const h = hits[0];

  // 引用存在只说明这段话在文件里，不说明它支持这条断言。断言里的数字得在出处找得到：
  // 先看引用本身和它上下几行（断言常常概括相邻的几行或一个表格），再看整个文件。整个文件里都没有的数，才算对不上。
  const near = lines.slice(Math.max(0, h.start - 1 - NEAR), h.end + NEAR).join('\n');
  let miss = numbersMissing(text, `${quote}\n${near}\n${f.rel}\n${allow}`);
  let far;
  if (miss.length) {
    miss = numbersMissing(miss.join(' '), whole);
    if (miss.length) return { ...base, start: h.start, end: h.end, status: 'mismatch', missing: miss };
    far = true;
  }
  // 这条记录是什么时候的：文件最后一次改动的时间，和（取得到的话）它讲的事是哪天的。提问的人要靠这个判断它是不是比自己手上的消息旧
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(f.abs).mtimeMs; } catch { /* 刚被删掉 */ }
  const when = mtimeMs ? whenOf(f.rel, lines, h.start, h.end, mtimeMs) : null;
  return { ...base, start: h.start, end: h.end, status: 'ok', moved: h.start !== base.start, loose: h.loose || undefined, far, ctx: ctxOf(lines, h.start, h.end), ...(mtimeMs ? { at: new Date(mtimeMs).toISOString() } : {}), ...(when ? { when } : {}) };
}

export function verifyClaims(scope, claims, opts) {
  const list = Array.isArray(claims) ? claims : [];
  const out = list.map((c) => verifyClaim(scope, c, opts));
  // 同一处原文被引用多次时只留一条
  const seen = new Set();
  return out.filter((c) => {
    if (c.status !== 'ok') return true;
    const key = `${c.path}\n${squash(c.quote)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 结论是模型自由写的，没法逐句核对，能查的还是数字。分两种：
 *   uncited  模型读过的资料里有这个数，只是没给出处。多半是对的，要用就自己核对一下。
 *   unseen   它读过的资料里根本没有这个数。可能是它自己算的，也可能是编的。
 * @param {string} seen 调研过程中工具返回过的全部文字
 */
export function answerNumbers(answer, okClaims, { seen = '', allow = '' } = {}) {
  const cited = supportOf(`${okClaims.map((c) => `${c.quote}\n${c.path}`).join('\n')}\n${allow}`);
  const read = supportOf(seen);
  const uncited = [];
  const unseen = [];
  for (const raw of numbersIn(answer)) {
    if (supported(raw, cited)) continue;
    (supported(raw, read) ? uncited : unseen).push(raw);
  }
  return { uncited: uncited.slice(0, 8), unseen: unseen.slice(0, 8) };
}

/** 结论里没有出处的数字（不区分见没见过）。 */
export function unsupportedNumbers(answer, okClaims) {
  const r = answerNumbers(answer, okClaims);
  return [...r.uncited, ...r.unseen].slice(0, 8);
}
