// 给弱模型用的四个只读工具：grep、glob、ls、read。全部经过 Scope，返回的文字先打码。
// 原则：结果有上限时不悄悄截断，而是说明总共多少、还有多少没列出。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SwError, redact } from './scope.mjs';

const RG = () => process.env.SW_RG || 'rg';
export const LIMITS = { grepLines: 80, grepFiles: 30, sortLines: 30, lineChars: 300, globFiles: 150, globCheck: 3000, lsItems: 320, readLines: 400, readDefault: 200, readChars: 24000, fileBytes: 5 * 1024 * 1024 };
export const CUT = ' …[本行已截断]';

function run(cmd, args, { cwd, timeout = 25000, cap = 6 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true });
    } catch {
      // 这里的报错原文会把参数整个带出来，不往外传
      return resolve({ out: '', err: '启动 ripgrep 失败，参数里可能有不合法的字符', code: -1, capped: false });
    }
    const chunks = [];
    let size = 0;
    let err = '';
    let capped = false;
    const timer = setTimeout(() => { capped = true; child.kill(); }, timeout);
    child.stdout.on('data', (d) => {
      if (size < cap) { chunks.push(d); size += d.length; } else if (!capped) { capped = true; child.kill(); }
    });
    child.stderr.on('data', (d) => { if (err.length < 4000) err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ out: '', err: e.code === 'ENOENT' ? `找不到 ${cmd}。search wiki 需要 ripgrep，可以用环境变量 SW_RG 指定它的位置。` : String(e.message), code: -1, capped }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ out: Buffer.concat(chunks).toString('utf8'), err, code, capped }); });
  });
}

const textOf = (o) => (o && typeof o.text === 'string' ? o.text : o && o.bytes ? Buffer.from(o.bytes, 'base64').toString('utf8') : '');
const slash = (p) => p.split('\\').join('/').replace(/^\.\//, '');
const clip = (line) => (line.length > LIMITS.lineChars ? line.slice(0, LIMITS.lineChars) + CUT : line);

// 贴在字母、下划线后面的数字是名字的一部分（case07_us、e057、v8），不是要比的数
const NUM = /(?<![A-Za-z0-9_.])\d+(?:\.\d+)?/g;
/**
 * 排序用的数：一处命中里要比的是哪个数。
 * 检索式里用括号括了一段，就取括号里的数；没有括号，取命中的那一段里最后一个数；那一段里没有数，取它后面的第一个数。
 * @param {boolean} [afterOnly] 只取命中后面的第一个数
 */
function valueOf(row, re, afterOnly = false) {
  if (re && !afterOnly && row.text.length <= 2000) {
    // 括了几段时取最后一段里的数：要比的数一般写在最后（「case 02 iter (\d+) elapsed ([0-9.]+)」要比的是耗时，不是第几次）
    const m = re.exec(row.text);
    for (let i = m ? m.length - 1 : 0; i >= 1; i--) {
      const n = typeof m[i] === 'string' ? m[i].match(/\d+(?:\.\d+)?/) : null;
      if (n) return Number(n[0]);
    }
  }
  const hit = row.sub ? textOf(row.sub.match) : '';
  const inside = afterOnly ? null : hit.match(NUM);
  if (inside) return Number(inside.at(-1));
  // rg 给的位置是按字节算的，中文一个字占三个字节，不能直接当字符位置用
  const after = row.sub && Number.isInteger(row.sub.end) ? Buffer.from(row.text, 'utf8').subarray(row.sub.end).toString('utf8').match(NUM) : null;
  return after ? Number(after[0]) : NaN;
}

/** 读一个文本文件成行数组。二进制返回 null。 */
export function readLines(abs) {
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return null;
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s.split(/\r\n|\n|\r/);
}

/**
 * 只读文件开头的一小段，切成行。二进制返回 null。
 * 给模型看样例时用：成批的原始数据单个文件可能有几百兆，不能为了看前几行把整个文件读进来。
 */
export function readHead(abs, bytes = 16384) {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    const part = buf.subarray(0, n);
    if (part.subarray(0, 8000).includes(0)) return null;
    let s = part.toString('utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    const lines = s.split(/\r\n|\n|\r/);
    if (n === bytes && lines.length > 1) lines.pop(); // 最后一行多半被截在半中间，不要
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

/** 一个目录下模型能看到的条目。ls 工具和「目录型出处」的核对用的是同一套规则。 */
export function visibleEntries(scope, abs, rel) {
  const ents = fs.readdirSync(abs, { withFileTypes: true });
  const full = (name) => (rel === '.' ? '' : `${rel}/`) + name;
  // 目录只按黑名单筛（.gitignore 常把目录整个排除又放行里面的部分文件），文件还要过 .gitignore
  const vis = scope.visible(ents.filter((e) => !e.isDirectory()).map((e) => full(e.name)));
  const out = [];
  for (const e of ents) {
    if (e.isDirectory()) { if (!scope.deniedDir(full(e.name))) out.push({ name: e.name, dir: true }); } else if (vis.has(full(e.name))) {
      let size = 0;
      try { size = fs.statSync(path.join(abs, e.name)).size; } catch { /* 刚被删掉 */ }
      out.push({ name: e.name, dir: false, size });
    }
  }
  return out;
}

export function makeTools(scope) {
  const probes = []; // 每次 grep 的检索式和命中分布，之后用来判断词条有没有过时
  const reads = new Set();
  const seen = []; // 工具返回过的全部文字。核对结论里的数字时用：模型到底见没见过这个数

  async function rgMatches(args) {
    const r = await run(RG(), args, { cwd: scope.root });
    if (r.code === -1) throw new SwError(r.err);
    const rows = [];
    for (const line of r.out.split('\n')) {
      if (!line.startsWith('{"type":"match"')) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; } // 被截在一半的最后一行
      rows.push({ file: slash(textOf(j.data.path)), line: j.data.line_number, text: textOf(j.data.lines).replace(/\r?\n$/, ''), sub: Array.isArray(j.data.submatches) ? j.data.submatches[0] : undefined });
    }
    return { rows, capped: r.capped, err: r.err, code: r.code };
  }

  const tools = {
    async grep({ pattern, path: p, glob, sort, plain }) {
      if (!pattern || typeof pattern !== 'string') throw new SwError('缺少 pattern');
      if (pattern.includes('\0') || (glob != null && String(glob).includes('\0'))) throw new SwError('参数里有不合法的字符');
      if (pattern.length > 2000) throw new SwError('检索式太长了');
      const { rel } = scope.resolve(p);
      // 模型给的通配符放在前面，我们的排除规则放在后面：rg 里后给出的优先
      const argsFor = (pat) => { const a = ['--json', '-S', '--max-filesize', '5M']; if (glob) a.push('-g', String(glob)); a.push(...scope.rgArgs(), '-e', pat, '--', rel); return a; };
      let r = await rgMatches(argsFor(pattern));
      let regrouped = '';
      // 实测里模型好几次把分组的括号写成了 \( \)（当成字面上的括号），结果一处都匹配不上，白白用掉一轮。
      // 带排序、没命中、检索式里又有成对的 \( \) 时，按分组再搜一次
      if (!plain && (sort === 'asc' || sort === 'desc') && !r.rows.length && r.code !== 2 && /\\\(.*\\\)/.test(pattern)) {
        const alt = pattern.replace(/\\([()])/g, '$1');
        const again = await rgMatches(argsFor(alt));
        if (again.rows.length) { r = again; pattern = alt; regrouped = '检索式里的 \\( 和 \\) 按分组用了。'; }
      }
      if (r.code === 2 && !r.rows.length) return `检索式有问题：${r.err.split('\n')[0].slice(0, 300)}`;
      const vis = scope.visible([...new Set(r.rows.map((x) => x.file))]);
      const rows = r.rows.filter((x) => vis.has(x.file));
      const perFile = new Map();
      for (const x of rows) perFile.set(x.file, (perFile.get(x.file) || 0) + 1);
      const files = [...perFile.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      probes.push({ pattern, path: rel, glob: glob || null, files, capped: r.capped });
      if (!rows.length) {
        // 整个项目里都没有，就是没有。限定了目录、文件或通配符却没命中，更常见的原因是检索式的写法和文件里的写法对不上
        // （实测里模型反复猜 case02_us、case_02，而文件里写的是 "02": ）。把范围里一个文件的开头给它看，省掉一轮摸索
        if (plain || (rel === '.' && !glob)) return '没有命中';
        const fa = ['--files'];
        if (glob) fa.push('-g', String(glob));
        fa.push(...scope.rgArgs(), '--', rel);
        const fr = await run(RG(), fa, { cwd: scope.root });
        const list = [...scope.visible(fr.out.split(/\r?\n/).filter(Boolean).map(slash))].sort();
        // 不把通配符原样写回去：被排除的文件和不存在的文件，回答得一模一样
        if (!list.length) return '没有命中。这个范围里没有可以搜的文件，路径或通配符可能写错了。';
        for (const f of list.slice(0, 5)) {
          let head = null;
          try { head = readHead(path.join(scope.root, f)); } catch { /* 刚被删掉 */ }
          while (head && head.length && !head.at(-1).trim()) head.pop();
          if (!head || !head.length) continue;
          return `没有命中。这个范围里有 ${list.length} 个文件，其中 ${f} 的开头是这样的（先看清里面的写法，再换检索式）：\n${head.slice(0, 12).map((l, i) => `${i + 1}: ${clip(l)}`).join('\n')}`;
        }
        return '没有命中';
      }
      if (!plain && (sort === 'asc' || sort === 'desc')) {
        // 「最快、最小、最大是多少」要把候选都找出来再比。让模型自己从几十上百行里挑容易挑错，也常常因为列不全而漏掉，所以由程序来排
        // 取括号里的数要把检索式放到 JS 里再匹配一遍。rg 的正则不会卡死，JS 的会：括号里外都带 * + 的写法（比如 (x+)+y）
        // 碰上不匹配的长行能算到天荒地老，整个进程跟着卡住。这种写法不拿到 JS 里跑，退回去按「最后一个数」取
        let re = null;
        const risky = /\([^)]*[*+][^)]*\)\s*[*+{]/.test(pattern);
        if (!risky && /\((?!\?)/.test(pattern)) { try { re = new RegExp(pattern, /[A-Z]/.test(pattern) ? '' : 'i'); } catch { /* rg 认的写法 JS 不一定认，那就不按括号取 */ } }
        const take = (afterOnly) => rows.map((x) => ({ ...x, v: valueOf(x, re, afterOnly) })).filter((x) => Number.isFinite(x.v));
        const flat = (list) => list.length > 1 && list.every((x) => x.v === list[0].v);
        let valued = take(false);
        // 取到的数全都一样（比如检索式是 "02": ，取到的是每一行的 02）：要比的多半是命中后面的那个数
        if (flat(valued)) { const alt = take(true); if (alt.length && !flat(alt)) valued = alt; }
        if (!valued.length) return `共 ${rows.length} 处命中，但命中的内容里取不到数值，没法排序。检索式要把要比的那个数匹配进去，比如 "耗时": ([0-9.]+)`;
        valued.sort((a, b) => (sort === 'asc' ? a.v - b.v : b.v - a.v) || a.file.localeCompare(b.file) || a.line - b.line);
        const top = valued.slice(0, LIMITS.sortLines);
        // 记下当时排在最前的是谁。以后再用到这次调研的结论时重排一遍：第一名换了，「最快是多少」的结论就过时了
        if (!r.capped) Object.assign(probes.at(-1), { sort, top: { file: top[0].file, line: top[0].line, v: top[0].v } });
        let s = `${regrouped}共 ${rows.length}${r.capped ? ' 处以上' : ' 处'}命中，分布在 ${files.length} 个文件。按每处命中里的数值从${sort === 'asc' ? '小到大' : '大到小'}排，下面是前 ${top.length} 处`;
        s += `${valued.length < rows.length ? `（另有 ${rows.length - valued.length} 处取不到数值，没有参加排序）` : ''}：\n`;
        s += top.map((x) => `${x.file}:${x.line}:${clip(x.text)}`).join('\n');
        // 找到最小、最大的那一处之后，接着总要问「它是谁的」（哪一批、哪个候选）。把第一名周围的内容一起给，省掉一轮去读它
        try {
          const all = readLines(path.join(scope.root, top[0].file));
          if (all) {
            while (all.length && !all.at(-1).trim()) all.pop();
            const whole = all.length <= 30;
            const a = whole ? 1 : Math.max(1, top[0].line - 6);
            const b = whole ? all.length : Math.min(all.length, top[0].line + 6);
            s += `\n排在最前的那一处所在的${whole ? '整个文件' : `前后几行（第 ${a}–${b} 行）`}（${top[0].file}）：\n`;
            s += Array.from({ length: b - a + 1 }, (_, k) => `${a + k}: ${clip(all[a + k - 1])}`).join('\n');
          }
        } catch { /* 读不到就不给，不影响排序结果 */ }
        if (flat(valued)) s += '\n注意：排序用的数全都一样，检索式多半没有把要比的那个数匹配进去。用括号把它括起来再试。';
        if (r.capped) s += '\n注意：命中太多，搜索中途停了，排序只覆盖了已经扫到的那部分。缩小范围再排。';
        return s;
      }
      let s = `共 ${rows.length}${r.capped ? ' 处以上（命中太多已中止，请缩小范围）' : ' 处'}命中，分布在 ${files.length} 个文件。\n`;
      s += rows.slice(0, LIMITS.grepLines).map((x) => `${x.file}:${x.line}:${clip(x.text)}`).join('\n');
      if (rows.length > LIMITS.grepLines) {
        s += `\n… 另有 ${rows.length - LIMITS.grepLines} 处没有列出。各文件的命中数：\n`;
        s += files.slice(0, LIMITS.grepFiles).map(([f, n]) => `${f} (${n})`).join('\n');
        if (files.length > LIMITS.grepFiles) s += `\n… 另有 ${files.length - LIMITS.grepFiles} 个文件`;
      }
      return s;
    },

    async glob({ pattern }) {
      if (!pattern || typeof pattern !== 'string') throw new SwError('缺少 pattern');
      if (pattern.includes('\0') || pattern.length > 1000) throw new SwError('参数里有不合法的字符');
      const r = await run(RG(), ['--files', '-g', pattern, ...scope.rgArgs()], { cwd: scope.root });
      if (r.code === -1) throw new SwError(r.err);
      const all = r.out.split(/\r?\n/).filter(Boolean).map(slash).sort();
      // 匹配到的太多时只核对排在前面的一部分：拿 git 核对忽略规则是同步的，几万个文件核一遍整个进程要卡上好几秒
      const many = all.length > LIMITS.globCheck;
      const vis = scope.visible(many ? all.slice(0, LIMITS.globCheck) : all);
      const list = all.filter((f) => vis.has(f));
      if (many) return `匹配到 ${all.length} 个文件，太多了，把通配符写窄一点。按名字排在最前面的是：\n${list.slice(0, LIMITS.globFiles).join('\n')}`;
      if (!list.length) return '没有匹配的文件';
      return `共 ${list.length} 个文件。\n${list.slice(0, LIMITS.globFiles).join('\n')}${list.length > LIMITS.globFiles ? `\n… 另有 ${list.length - LIMITS.globFiles} 个没有列出` : ''}`;
    },

    async ls({ path: p }) {
      const { abs, rel } = scope.resolve(p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return '目录不存在';
      const rows = visibleEntries(scope, abs, rel).map((e) => (e.dir ? `${e.name}/` : `${e.name}  ${e.size} 字节`)).sort();
      return `${rel} 下共 ${rows.length} 项。\n${rows.slice(0, LIMITS.lsItems).join('\n')}${rows.length > LIMITS.lsItems ? `\n… 另有 ${rows.length - LIMITS.lsItems} 项没有列出` : ''}`;
    },

    async read({ path: p, start, end }) {
      const { abs, rel } = scope.file(p);
      if (fs.statSync(abs).size > LIMITS.fileBytes) return '文件超过 5MB。先用 grep 定位，再读别的较小的文件。';
      const all = readLines(abs);
      if (!all) return '这是二进制文件，读不了';
      const a = Math.max(1, Math.floor(Number(start)) || 1);
      if (a > all.length) return `${rel} 只有 ${all.length} 行`;
      const want = Math.floor(Number(end)) || a + LIMITS.readDefault - 1;
      const b = Math.min(all.length, Math.max(a, want), a + LIMITS.readLines - 1);
      let s = '';
      let last = a - 1;
      for (let i = a; i <= b; i++) {
        s += `${i}: ${clip(all[i - 1])}\n`;
        last = i;
        if (s.length > LIMITS.readChars) break;
      }
      reads.add(rel);
      const more = last < all.length ? `后面还有 ${all.length - last} 行没读。` : '已到文件末尾。';
      return `${rel} 共 ${all.length} 行，以下是第 ${a}–${last} 行。${more}\n${s}`;
    },
  };

  /** 执行一次工具调用，出错也返回文字而不是抛出去，让模型自己调整。 */
  async function call(name, args) {
    if (typeof name !== 'string' || !Object.hasOwn(tools, name)) return `没有 ${name || '（没写名字）'} 这个工具，可用的是 grep、glob、ls、read、submit`;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return '参数必须是一个对象';
    try {
      const out = redact(await tools[name](args));
      if (seen.reduce((a, s) => a + s.length, 0) < 600000) seen.push(out);
      return out;
    } catch (e) {
      if (e instanceof SwError) return `出错：${e.message}`;
      return `出错：${String(e.message || e).slice(0, 200)}`;
    }
  }

  return { call, probes, reads, seen, tools };
}

export const TOOL_DEFS = [
  { name: 'grep', description: '按正则搜索文本（ripgrep 语法）。返回 路径:行号:内容；命中多时给出总数和各文件的命中数。', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: '相对项目根的目录或文件，不写就是整个项目' }, glob: { type: 'string', description: '可选的文件名通配，如 *.md' }, sort: { type: 'string', enum: ['asc', 'desc'], description: `可选。按每处命中里的数值排序，只返回最小（asc）或最大（desc）的 ${LIMITS.sortLines} 处。找最快、最小、最大时用。检索式里用一对圆括号把要比的那个数括起来（正则的分组，不要加反斜杠），比如 耗时: ([0-9.]+)` } }, required: ['pattern'] } },
  { name: 'glob', description: '按通配符列出文件路径，如 notes/**/*.md', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
  { name: 'ls', description: '列出一个目录下的子目录和文件', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'read', description: `读取文件的行范围。不写范围时读前 ${LIMITS.readDefault} 行，一次最多 ${LIMITS.readLines} 行`, parameters: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } }, required: ['path'] } },
];

/** 按通配符列出可查范围内的文件（几条通配符是「或」的关系）。build 用它找要收进 Wiki 的笔记和证据。 */
export async function listFiles(scope, globs) {
  const args = ['--files'];
  for (const g of globs) { if (typeof g === 'string' && g && !g.includes('\0')) args.push('-g', g); }
  if (args.length === 1) return [];
  args.push(...scope.rgArgs());
  const r = await run(RG(), args, { cwd: scope.root, cap: 64 * 1024 * 1024, timeout: 60000 });
  if (r.code === -1) throw new SwError(r.err);
  const all = r.out.split(/\r?\n/).filter(Boolean).map(slash);
  const vis = scope.visible(all);
  return all.filter((f) => vis.has(f)).sort();
}

/**
 * 项目里全部看得到的文件，快的那种：靠 rg 自己按 .gitignore 过滤，再过一遍黑名单，不拿 git 逐个复核。
 * 在一个 14 万个文件的真实项目上，rg 列一遍半秒，拿 git 逐个复核要几十秒，而且那是同步的，整个进程都得等。
 * 只用在不把文件内容交出去的地方（数一数、分分组）。要读其中哪个文件，读之前再用 scope.visible 单独核那一个。
 */
export async function listAll(scope) {
  const r = await run(RG(), ['--files', ...scope.rgArgs()], { cwd: scope.root, cap: 64 * 1024 * 1024, timeout: 60000 });
  if (r.code === -1) throw new SwError(r.err);
  return scope.quick(r.out.split(/\r?\n/).filter(Boolean).map(slash));
}

/** 重跑一个检索式，只要命中分布（排过序的还要现在排在最前的是谁），用来判断词条有没有过时。 */
export async function probeFiles(scope, probe) {
  const t = makeTools(scope);
  await t.call('grep', { pattern: probe.pattern, path: probe.path, glob: probe.glob || undefined, sort: probe.sort || undefined, plain: !probe.sort });
  return t.probes[0] || null;
}
