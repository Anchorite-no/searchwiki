// Wiki 里「建」出来的那一半：事实和页面。
//   事实  从项目的笔记、证据里抽出来的一句话，带出处，入库前核对过。一处原文只对应一条事实。
//   页面  按对象组织的视图，比如「评测点/04」。页面不单独存内容，是「标了这个页面的事实」算出来的。
// 存法：
//   sources/<键>.json   一个源文件一份：它处理到哪个版本了，以及从它抽出来的全部事实。只有处理这个源文件的人会写它。
//   marks/<事实编号>.json  事实后来被加上的记号：被哪条新事实取代了、被谁标记有误。和事实本体分开存，谁都可以加。
//   wiki/pages/*.md     页面的 Markdown 版，给人看的，坏了可以重建
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SwError } from './scope.mjs';
import { writeAtomic } from './wiki.mjs';

const squash = (s) => String(s).replace(/\s+/g, ' ').trim();
const sha = (algo, s, n) => crypto.createHash(algo).update(s).digest('hex').slice(0, n);
export const factId = (rel, quote) => `f-${sha('sha256', `${rel}\n${squash(quote)}`, 10)}`;
export const lineHash = (line) => sha('sha1', String(line).trimEnd(), 8);
export const OTHER = '其他/未分类';

// 页面分哪几类。项目可以在配置里换成自己的（pageTypes）。每一类可以再加两种约束：
//   names   这一类只有这几个页面（比如评测点只有 01 到 15），模型写了名单之外的，归到「类型/其他」
//   single  这一类只有一个页面「类型/全部」（比如所有的决定列在一页）
// 第一版没有这两种约束，在真实笔记上 17 个文件就起了 124 个页面，页面名成了每条事实的标题。
export const ALL = '全部';
export const DEFAULT_PAGE_TYPES = [
  { type: '主题', hint: '一个机制、一种做法、一个方向。名字用项目里已经在用的叫法' },
  { type: '对象', hint: '一个具体的东西：一个测试点、一个版本、一个候选、一个模块。名字用它的编号或名字' },
  { type: '工具', hint: '一个脚本、命令或流程怎么用' },
  { type: '未解问题', hint: '还没查清或还没解决的事', single: true },
  { type: '决定', hint: '已经定下来的要求、约定和取舍', single: true },
];

const canon = (s) => String(s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

// ---- 时间 ----
// 一条事实有两个时间：事情是哪天发生的（when，从原文里取，取不到就没有），和它是什么时候被记下来的（time，源文件的修改时间）。
// 排新旧先看前一个：项目复制过一遍之后所有文件的修改时间都一样，日志里写的日期不会变。
const DATE = /(?<!\d)(20\d\d)(?:[-/.年](\d{1,2})[-/.月](\d{1,2})|(\d\d)(\d\d))(?!\d)/g;
/** 一段文字里的第一个日期，写成 YYYY-MM-DD。notAfter 之后的不算：写在将来的日期是计划，不是事情发生的时间。 */
export function dateIn(text, notAfter) {
  for (const m of String(text).matchAll(DATE)) {
    const mo = Number(m[2] ?? m[4]);
    const d = Number(m[3] ?? m[5]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const s = `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (notAfter && s > notAfter) continue;
    return s;
  }
  return null;
}
/** 一条事实讲的事是哪天的：先看它引用的那几行，再往上找带日期的标题，最后看文件名和目录名。都没有就返回 null。 */
export function whenOf(rel, lines, start, end, mtimeMs) {
  const cap = new Date(mtimeMs + 86400000).toISOString().slice(0, 10);
  const own = dateIn(lines.slice(start - 1, end).join('\n'), cap);
  if (own) return own;
  // 往上找它所在的小节和各级上层小节的标题。平级的别的小节不算：那是另一天的事
  let level = 7;
  for (let i = start - 2, n = 0; i >= 0 && n < 400; i--, n++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (!m || m[1].length >= level) continue;
    level = m[1].length;
    const d = dateIn(lines[i], cap);
    if (d) return d;
  }
  return dateIn(rel, cap);
}
/** 排新旧用的时间：有发生日期用发生日期，没有用记下来的时间。 */
export const whenKey = (f) => (f.when ? `${f.when}T12:00:00.000Z` : String(f.time));
export const dayOf = (f) => f.when || String(f.time).slice(0, 10);
// 「目前最快」「当前在用」这类说法讲的是当时的状况，过后可能就不对了，原文却不会变，引用核对发现不了。
// 所以不靠模型来分，凡是带这些字眼的事实，给人和给模型看的时候都标明是哪天的说法
const STATUS = /目前|当前|现在|如今|暂时|最新|截至|迄今|至今|最快|最慢|最好|最差|最高|最低|最优|currently|so far|latest/i;
export const statusLike = (f) => STATUS.test(f.text) || STATUS.test(f.quote);
const localDay = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
/** 哪天核对过这句「当时的说法」仍然成立；没核对过返回空字符串。 */
export const checkedDay = (f) => (f.checked && typeof f.checked.time === 'string' ? localDay(f.checked.time) : '');
/** 给模型看的时间说明。 */
export const dateLabel = (f) => (statusLike(f) ? `截至 ${dayOf(f)} 的说法${checkedDay(f) ? `，${checkedDay(f)} 核对过仍然成立` : ''}` : f.when || `记于 ${dayOf(f)}`);
/** 给人看的页面上，状态性说法前面的记号。 */
export const statusTag = (f) => (statusLike(f) ? `〔当时的说法${checkedDay(f) ? `，${checkedDay(f).slice(5)} 核对过` : ''}〕` : '');

/** 把模型写的页面名整理成「类型/名字」。类型不在约定里的、格式不对的返回 null。 */
export function normPage(raw, types) {
  if (typeof raw !== 'string') return null;
  const list = types.map((t) => (typeof t === 'string' ? { type: t } : t));
  const s = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const i = s.indexOf('/');
  const type = (i < 0 ? s : s.slice(0, i)).trim();
  const t = list.find((x) => x.type === type);
  if (!t) return null;
  if (t.single) return `${type}/${ALL}`;
  if (i <= 0) return null;
  const name = s.slice(i + 1).replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 40) return null;
  if (Array.isArray(t.names) && t.names.length) {
    const hit = t.names.find((n) => canon(n) === canon(name));
    return `${type}/${hit || '其他'}`;
  }
  return `${type}/${name}`;
}

/** 自由起名的页面：和已有的某个页面只是写法不同（空格、标点、大小写），或者字面非常像，就用已有的那个。 */
export function reusePage(page, existing) {
  const i = page.indexOf('/');
  const type = page.slice(0, i + 1);
  const name = page.slice(i + 1);
  const key = canon(name);
  const g = grams(name);
  let best = null;
  let score = 0;
  for (const p of existing) {
    if (!p.startsWith(type) || p === page) { if (p === page) return page; continue; }
    const other = p.slice(i + 1);
    if (canon(other) === key) return p;
    const h = grams(other);
    if (g.size < 2 || h.size < 2) continue; // 太短的名字只认完全相同
    let both = 0;
    for (const x of g) if (h.has(x)) both++;
    const j = both / (g.size + h.size - both);
    if (j > score) { score = j; best = p; }
  }
  return score >= 0.7 ? best : page;
}

export function grams(s) {
  const t = String(s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
/** a 里的字面片段有多少比例出现在 b 里，0 到 1。 */
export function covered(a, bGrams) {
  const x = a instanceof Set ? a : grams(a);
  if (!x.size) return 0;
  let n = 0;
  for (const g of x) if (bGrams.has(g)) n++;
  return n / x.size;
}

function readJson(file) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (i < 15 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; }
      return null;
    }
  }
}

const str = (v) => (typeof v === 'string' ? v : '');
function cleanFact(f, rel) {
  if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !/^f-[0-9a-f]{10}$/.test(f.id) || typeof f.text !== 'string' || !f.text.trim() || typeof f.quote !== 'string') return null;
  const pos = (v) => (Number.isInteger(v) && v > 0 ? v : 1);
  const pages = (Array.isArray(f.pages) ? f.pages : []).filter((p) => typeof p === 'string' && p.includes('/')).slice(0, 4);
  const o = { id: f.id, text: f.text, path: rel, start: pos(f.start), end: Math.max(pos(f.start), pos(f.end)), quote: f.quote, pages: pages.length ? pages : [OTHER], time: Number.isNaN(Date.parse(f.time)) ? new Date(0).toISOString() : f.time };
  if (typeof f.ctx === 'string') o.ctx = f.ctx;
  if (typeof f.when === 'string' && /^20\d\d-\d\d-\d\d$/.test(f.when)) o.when = f.when;
  if (f.stale === true) o.stale = true;
  return o;
}
function cleanSource(r) {
  if (!r || typeof r !== 'object' || typeof r.path !== 'string' || !r.path || !Array.isArray(r.facts)) return null;
  return {
    path: r.path, hash: typeof r.hash === 'string' ? r.hash : null, size: Number.isFinite(r.size) ? r.size : -1, mtimeMs: Number.isFinite(r.mtimeMs) ? r.mtimeMs : -1,
    lines: Array.isArray(r.lines) ? r.lines.filter((x) => typeof x === 'string') : [], builtAt: str(r.builtAt), skipped: str(r.skipped) || undefined,
    facts: r.facts.map((f) => cleanFact(f, r.path)).filter(Boolean),
  };
}
function cleanMark(m) {
  if (!m || typeof m !== 'object') return null;
  const o = {};
  if (typeof m.supersededBy === 'string' && /^f-[0-9a-f]{10}$/.test(m.supersededBy)) o.supersededBy = m.supersededBy;
  if (m.flag && typeof m.flag === 'object' && typeof m.flag.reason === 'string') o.flag = { reason: m.flag.reason, time: str(m.flag.time) };
  // 巡检时有人核对过：这句「当时的说法」到那个时候为止仍然成立
  if (m.checked && typeof m.checked === 'object' && typeof m.checked.time === 'string' && !Number.isNaN(Date.parse(m.checked.time))) o.checked = { time: new Date(m.checked.time).toISOString(), note: str(m.checked.note) };
  return Object.keys(o).length ? o : null;
}

const local = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
/** 一条事实现在还作数吗：原文还在、没被取代、没被标记有误。 */
export const live = (f) => !f.stale && !f.supersededBy && !f.flag;
export const newest = (a, b) => whenKey(b).localeCompare(whenKey(a)) || String(a.path).localeCompare(String(b.path)) || b.start - a.start;

export class Facts {
  constructor(home) {
    this.home = path.resolve(home);
    this.dirs = { sources: path.join(this.home, 'sources'), marks: path.join(this.home, 'marks'), pages: path.join(this.home, 'wiki', 'pages') };
    for (const d of Object.values(this.dirs)) fs.mkdirSync(d, { recursive: true });
    this._cache = { sources: new Map(), marks: new Map() };
  }

  /** 读一个目录下的全部 JSON。进程是长驻的，所以记着上次读的结果，只重读变过的文件。 */
  _scan(kind, clean) {
    const dir = this.dirs[kind];
    const cache = this._cache[kind];
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    const seen = new Set(names);
    for (const k of [...cache.keys()]) if (!seen.has(k)) cache.delete(k);
    for (const n of names) {
      let st;
      try { st = fs.statSync(path.join(dir, n)); } catch { cache.delete(n); continue; }
      const c = cache.get(n);
      if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) continue;
      const v = clean(readJson(path.join(dir, n)), n);
      if (v) cache.set(n, { mtimeMs: st.mtimeMs, size: st.size, v }); else cache.delete(n);
    }
    return cache;
  }

  key(rel) { return sha('sha1', rel, 16); }

  /** 所有处理过的源文件。 */
  sources() { return [...this._scan('sources', cleanSource).values()].map((c) => c.v); }

  source(rel) {
    const c = this._scan('sources', cleanSource).get(`${this.key(rel)}.json`);
    return c && c.v.path === rel ? c.v : null;
  }

  writeSource(rec) {
    writeAtomic(path.join(this.dirs.sources, `${this.key(rec.path)}.json`), `${JSON.stringify(rec)}\n`);
  }

  marks() {
    const out = new Map();
    for (const [name, c] of this._scan('marks', cleanMark)) out.set(name.slice(0, -5), c.v);
    return out;
  }

  /** 给一条事实加记号。读了再写，两个人同时加不同的记号时后写的可能盖掉先写的，下次再加就是。 */
  mark(id, patch) {
    if (!/^f-[0-9a-f]{10}$/.test(String(id))) throw new SwError(`事实编号不对：${id}`);
    const file = path.join(this.dirs.marks, `${id}.json`);
    const cur = cleanMark(readJson(file)) || {};
    writeAtomic(file, `${JSON.stringify({ ...cur, ...patch })}\n`);
  }

  /** 全部事实，带上各自的记号。 */
  all() {
    const marks = this.marks();
    const out = [];
    for (const rec of this.sources()) for (const f of rec.facts) out.push(marks.has(f.id) ? { ...f, ...marks.get(f.id) } : f);
    // 「被取代」要看取代它的那条：那条根本不在库里（没收成、记号是旧的），或者后来被标记有误，取代就不作数，旧事实恢复。
    // 那条只是原文后来改了的不恢复：多半是又有了更新的说法，旧结论不该跟着回来
    const flagged = new Map(out.map((f) => [f.id, !!f.flag]));
    for (const f of out) if (f.supersededBy && flagged.get(f.supersededBy) !== false) delete f.supersededBy;
    return out;
  }

  get(id) { return this.all().find((f) => f.id === id) || null; }

  /** 页面名 → 这个页面上的事实（新的在前）。 */
  pages(all = this.all()) {
    const map = new Map();
    for (const f of all) for (const p of f.pages) { if (!map.has(p)) map.set(p, []); map.get(p).push(f); }
    for (const list of map.values()) list.sort(newest);
    return map;
  }

  pageFile(name) {
    const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60);
    return path.join(this.dirs.pages, `${safe}-${sha('sha1', name, 6)}.md`);
  }

  /** 重写页面的 Markdown 版和页面目录。只是给人看的副本，读页面时不靠它。 */
  render(names) {
    try {
      const pages = this.pages();
      for (const name of names || pages.keys()) {
        const list = pages.get(name);
        if (!list) { try { fs.unlinkSync(this.pageFile(name)); } catch { /* 本来就没有 */ } continue; }
        writeAtomic(this.pageFile(name), renderPage(name, list));
      }
      const rows = [...pages.entries()].map(([name, list]) => [name, list.filter(live).length, list.length]).sort((a, b) => a[0].localeCompare(b[0]));
      const lines = ['# 页面目录', '', `共 ${rows.length} 个页面。这个文件由程序生成，不要手工改。`, ''];
      for (const [name, n, total] of rows) lines.push(`- [${name}](pages/${path.basename(this.pageFile(name))}) — ${n} 条${total > n ? `，另有 ${total - n} 条已过时` : ''}`);
      writeAtomic(path.join(this.home, 'wiki', 'pages.md'), `${lines.join('\n')}\n`);
    } catch { /* 写不成不影响事实本身 */ }
  }
}

export function renderPage(name, list) {
  const now = list.filter(live);
  const old = list.filter((f) => !live(f));
  const row = (f) => `- ${f.when || local(f.time)} ${statusTag(f)}${f.text}（\`${f.path}:${f.start}\`，${f.id}）`;
  const out = [`# ${name}`, '', `> ${now.length} 条事实${old.length ? `，另有 ${old.length} 条已过时` : ''}。每条后面是出处，入库时核对过。`, '', ...now.map(row), ''];
  if (old.length) {
    out.push('## 已过时', '');
    for (const f of old) out.push(`${row(f)} — ${f.supersededBy ? `被 ${f.supersededBy} 取代` : f.flag ? `被标记有误：${f.flag.reason}` : '原文已经改了'}`);
    out.push('');
  }
  return `${out.join('\n')}\n`;
}
