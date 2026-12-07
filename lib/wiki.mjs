// Wiki 的存储。所有 session 共用一个目录，都是普通文件：
//   entries/<id>.json   词条本体，一条一个文件，写的时候先写临时文件再改名
//   wiki/<id>.md        词条的 Markdown 版，wiki/index.md 是目录。这两样都是从 JSON 生成的，坏了可以重建
//   pending/<id>.lock   有人正在调研这个问题
//   log.jsonl           操作日志，只追加
// 没有数据库，也没有全局锁：不同词条互不相干，同一条词条后写的覆盖先写的。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SwError } from './scope.mjs';

export const normQ = (q) => String(q).normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/[?？。.!！;；,，\s]+$/u, '').toLowerCase();
export const idOf = (q) => `w-${crypto.createHash('sha256').update(normQ(q)).digest('hex').slice(0, 10)}`;

function grams(s) {
  const t = normQ(s).replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  if (t.length === 1) set.add(t);
  return set;
}
/** 两个问题字面上有多像，0 到 1。只用来挑候选，像不像由模型定。 */
export function similarity(a, b) {
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const g of x) if (y.has(g)) both++;
  return both / (x.size + y.size - both);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows 上目标文件正被别的进程读时改名会失败，稍等再试
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.unlinkSync(tmp); } catch { /* 不要紧 */ } throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
}
const local = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * 词条文件是普通文件，可能被别的程序或人改过。读进来先整理一遍：
 * 关键字段不对就当没有这条词条；次要字段类型不对就换成空值。后面的代码可以放心用，不用到处判断。
 */
function sanitize(e, id) {
  if (!e || typeof e !== 'object' || Array.isArray(e) || e.id !== id || typeof e.question !== 'string' || !e.question.trim() || !Array.isArray(e.claims)) return null;
  const str = (v, d = '') => (typeof v === 'string' ? v : d);
  const pos = (v) => (Number.isInteger(v) && v > 0 ? v : 1);
  const strs = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
  e.aliases = strs(e.aliases);
  e.answer = str(e.answer);
  e.gaps = str(e.gaps);
  e.claims = e.claims
    .filter((c) => c && typeof c === 'object' && typeof c.path === 'string' && typeof c.quote === 'string')
    .map((c) => {
      const o = { ...c, text: str(c.text), start: pos(c.start), end: Math.max(pos(c.start), pos(c.end)) };
      if (o.kind === 'dir') { o.start = 0; o.end = 0; } else delete o.kind; // 目录型出处没有行号
      if (typeof o.ctx !== 'string') delete o.ctx;
      if (!Number.isInteger(o.support)) delete o.support;
      return o;
    });
  e.dropped = (Array.isArray(e.dropped) ? e.dropped : []).filter((d) => d && typeof d === 'object').map((d) => ({ text: str(d.text), path: str(d.path), status: str(d.status), ...(strs(d.missing).length ? { missing: strs(d.missing) } : {}) }));
  e.unsupported = strs(e.unsupported);
  if (e.uncited !== undefined) e.uncited = strs(e.uncited);
  e.probes = (Array.isArray(e.probes) ? e.probes : [])
    .filter((p) => p && typeof p === 'object' && typeof p.pattern === 'string' && Array.isArray(p.files))
    .map((p) => {
      const o = { pattern: p.pattern, path: str(p.path, '.'), glob: typeof p.glob === 'string' ? p.glob : null, capped: !!p.capped, files: p.files.filter((f) => Array.isArray(f) && typeof f[0] === 'string' && Number.isFinite(f[1])).map((f) => [f[0], f[1]]) };
      // 排过序的检索式：当时排在最前的是哪一处
      const t = p.top;
      if ((p.sort === 'asc' || p.sort === 'desc') && t && typeof t === 'object' && typeof t.file === 'string' && Number.isInteger(t.line) && Number.isFinite(t.v)) { o.sort = p.sort; o.top = { file: t.file, line: t.line, v: t.v }; }
      return o;
    });
  e.reads = strs(e.reads);
  e.stat = e.stat && typeof e.stat === 'object' && !Array.isArray(e.stat) ? e.stat : {};
  e.revision = pos(e.revision);
  if (typeof e.updated !== 'string' || Number.isNaN(Date.parse(e.updated))) e.updated = new Date(0).toISOString();
  if (typeof e.created !== 'string' || Number.isNaN(Date.parse(e.created))) e.created = e.updated;
  e.flag = e.flag && typeof e.flag === 'object' && typeof e.flag.reason === 'string' ? { reason: e.flag.reason, time: str(e.flag.time) } : null;
  return e;
}

export function renderEntry(e) {
  const out = [`# ${e.question}`, '', `> 词条 ${e.id} · 调研于 ${local(e.updated)} · 第 ${e.revision} 版 · 引用 ${e.claims.length} 条核对通过${e.flag ? ` · 已被标记有误：${e.flag.reason}` : ''}`, '', e.answer || '（没有结论）', ''];
  if (e.claims.length) {
    out.push('## 出处', '');
    e.claims.forEach((c, i) => {
      if (c.kind === 'dir') { out.push(`${i + 1}. \`${c.path}/\` ${c.text}`, `   > 目录里有：${c.quote}`); return; }
      out.push(`${i + 1}. \`${c.path}:${c.start}${c.end > c.start ? `-${c.end}` : ''}\` ${c.text}`);
      for (const l of c.quote.split('\n')) out.push(`   > ${l}`);
    });
    out.push('');
  }
  if (e.gaps) out.push('## 没查清的', '', e.gaps, '');
  if (e.dropped?.length || e.unsupported?.length || e.uncited?.length) {
    out.push('## 核对时发现的问题', '');
    if (e.dropped?.length) out.push(`- ${e.dropped.length} 条断言的出处对不上，已剔除。`);
    if (e.unsupported?.length) out.push(`- 结论里这些数字在它读过的资料里找不到：${e.unsupported.join('、')}`);
    if (e.uncited?.length) out.push(`- 结论里这些数字资料里有，但没有给出处：${e.uncited.join('、')}`);
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

export class Wiki {
  constructor(home) {
    this.home = path.resolve(home);
    this.dirs = { entries: path.join(this.home, 'entries'), wiki: path.join(this.home, 'wiki'), pending: path.join(this.home, 'pending') };
    for (const d of Object.values(this.dirs)) fs.mkdirSync(d, { recursive: true });
  }

  file(id) {
    if (!/^w-[0-9a-f]{10}$/.test(String(id))) throw new SwError(`词条编号不对：${id}`);
    return path.join(this.dirs.entries, `${id}.json`);
  }

  get(id) {
    let f;
    try { f = this.file(id); } catch { return null; }
    for (let i = 0; ; i++) {
      try {
        return sanitize(JSON.parse(fs.readFileSync(f, 'utf8')), id);
      } catch (e) {
        // Windows 上别的进程正在替换这个文件的一瞬间会读不到，稍等再读；不然会把「正在写」误当成「没有」
        if (i < 15 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; }
        return null; // 不存在，或者是一个坏文件：都当没有，下次调研会重写
      }
    }
  }

  all() {
    const out = [];
    for (const name of fs.readdirSync(this.dirs.entries)) {
      if (!name.endsWith('.json')) continue;
      const e = this.get(name.slice(0, -5));
      if (e) out.push(e);
    }
    return out;
  }

  put(entry) {
    writeAtomic(this.file(entry.id), `${JSON.stringify(entry, null, 1)}\n`);
    try {
      writeAtomic(path.join(this.dirs.wiki, `${entry.id}.md`), renderEntry(entry));
      this.reindex();
    } catch { /* Markdown 版只是给人看的，写不成不影响词条本身 */ }
  }

  reindex() {
    const rows = this.all().sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    const lines = ['# 词条目录', '', `共 ${rows.length} 条。这个文件由程序生成，不要手工改。`, ''];
    for (const e of rows) lines.push(`- [${e.id}](${e.id}.md) ${e.question} — ${local(e.updated)}，引用 ${e.claims.length} 条${e.flag ? '，已被标记有误' : ''}`);
    writeAtomic(path.join(this.dirs.wiki, 'index.md'), `${lines.join('\n')}\n`);
  }

  /** 问过一模一样的问题（或者被登记成同一个问题的别的问法）。 */
  findExact(question) {
    const n = normQ(question);
    const direct = this.get(idOf(question));
    // 编号只取了哈希的前 10 位，万一两个问题撞了编号，不能把别的问题的词条当成这个问题的
    if (direct && normQ(direct.question) === n) return direct;
    return this.all().find((e) => Array.isArray(e.aliases) && e.aliases.includes(n)) || null;
  }

  /** 字面上相近的词条，按相近程度排。 */
  candidates(question, { k = 5, min = 0.3 } = {}) {
    return this.all()
      .map((entry) => ({ entry, score: Math.max(similarity(question, entry.question), ...(entry.aliases || []).map((a) => similarity(question, a))) }))
      .filter((x) => x.score >= min)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  flag(id, reason) {
    const e = this.get(id);
    if (!e) throw new SwError(`没有 ${id} 这条词条`);
    e.flag = { reason: String(reason || '').slice(0, 500), time: new Date().toISOString() };
    this.put(e);
    this.log({ event: 'flag', id, reason: e.flag.reason });
    return e;
  }

  log(event) {
    try { fs.appendFileSync(path.join(this.home, 'log.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...event })}\n`); } catch { /* 日志写不下来不影响干活 */ }
  }

  /**
   * 占住一个问题，免得两个 session 同时调研同一件事。占不到就等。
   * 这把锁只是为了省一次重复调研：万一两边都拿到了，结果只是后写的覆盖先写的，不会坏数据。
   * 所以等到上限还拿不到时不报错，直接放行（timedOut），让调用的人自己去查。
   */
  async lock(id, { waitMs = 120000, staleMs = 150000 } = {}) {
    const p = path.join(this.dirs.pending, `${id}.lock`);
    const t0 = Date.now();
    let waited = false;
    for (;;) {
      try {
        const fd = fs.openSync(p, 'wx');
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }));
        fs.closeSync(fd);
        return { waited, release: () => { try { fs.unlinkSync(p); } catch { /* 已经没了 */ } } };
      } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      }
      if (Date.now() - t0 > waitMs) return { waited: true, timedOut: true, release: () => {} };
      let info = null;
      let mtime = 0;
      try { mtime = fs.statSync(p).mtimeMs; info = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* 对方刚建好还没写完，或者刚删掉，或者内容坏了 */ }
      if (!mtime) { await sleep(20); continue; } // 占位文件刚被删，马上再抢
      // 内容读不懂的占位文件（写到一半断电之类）按文件时间算，免得永远没人敢清
      const valid = info && typeof info === 'object' && Number.isInteger(info.pid) && Number.isFinite(info.time);
      const dead = valid && !alive(info.pid);
      const old = Date.now() - (valid ? info.time : mtime) > staleMs;
      if (dead || old) { try { fs.unlinkSync(p); } catch { /* 别人先清掉了 */ } continue; }
      waited = true;
      await sleep(120);
    }
  }
}
