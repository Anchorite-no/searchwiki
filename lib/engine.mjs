// 把各部分串起来：一个问题进来，先看 Wiki 里有没有还站得住的词条，没有就去调研，核对后存进 Wiki。
// 调研和收录里动脑的那一步交给 chat。实际干活的是客户端里的子代理（见 session.mjs），chat 上带着 external 记号；
// 测试里用的是事先写好回复的假模型，没有这个记号。
import fs from 'node:fs';
import path from 'node:path';
import { Scope, SwError } from './scope.mjs';
import { Wiki, idOf, normQ, writeAtomic } from './wiki.mjs';
import { dataShapes } from './shapes.mjs';
import { research, answerFromWiki } from './research.mjs';
import { verifyClaims, answerNumbers } from './verify.mjs';
import { probeFiles } from './tools.mjs';
import { Facts, grams, covered, live, ALL, dateLabel, statusLike, whenKey, newest } from './facts.mjs';
import { build, discover, pageTypesOf, BUILD_DEFAULTS } from './build.mjs';

export const DEFAULTS = {
  rounds: 3, // 最多查几轮。实测 2 轮够查单个事实，要列全的问题 3 轮明显比 2 轮全，4 轮比 3 轮慢四成、多不出多少
  workers: 1, // 同一个问题并行派几路
  thoroughWorkers: 1, // 详查时派几路。详查总是每路多查 2 轮；这里写 3 就是原来的「3 路各多查 2 轮」，花费约是 3 倍
  timeoutSec: 90,
  // 思考强度只对程序自己调的模型接口有意义，随请求一起交给 chat。子代理的思考强度写在它自己的角色文件里，不看这两项
  effort: 'none',
  submitEffort: 'low',
  respectGitignore: true,
  deny: [], // 在通用黑名单之外再排除的路径（正则）
  map: '', // 几行项目说明，告诉弱模型东西大概放在哪
  checkNewHits: true, // 命中旧词条时，重跑当时的检索式看有没有新内容
  negativeTtlSec: 600, // 「没查到」的词条多久之内不再重查
  stateTtlSec: 1800, // 问现状、要比大小、要列全的词条最多用多久。这之前靠重跑当时的检索式发现变化，这个数是兜底
  nearMatch: true, // 问法不同但意思相同时，让模型判断能不能用已有词条
  relatedHints: true, // 调研新问题时，把以前查过的相近问题的出处当线索交给模型
  // 给弱模型的 grep 加一个按数值排序的选项，「最快、最小、最大是多少」由程序来比。
  // 在合成项目上实测：没有它时模型靠猜数字范围的正则去找更小的数，常常只信笔记里写的「目前最快」
  grepSort: true,
  // 调研开始时，把项目里成批出现的文件（每批实验一个的 summary.json、每天一篇的日志）各给一个样例的开头。
  // 实测弱模型查原始数据时最常栽在不知道文件里怎么写：靠猜字段名去搜，搜不到，轮数就用完了
  dataShapes: true,
  shapesTtlSec: 600, // 样例多久重新找一次。找一次要把项目里的文件列一遍，大项目上要几秒
  // Wiki 里相关的事实够多时，先只看这些事实回答，不够再去查原始文件。默认关。
  // 实测：走成的时候快两三成，但 6 题里有 1 题把已经合入主线的方案说成了没采用（讲最终状态的那条事实
  // 没有被归到被问的页面上），还有 1 题没走成、反而慢了两倍。答得快但答错不值得，所以默认只把事实当线索。
  wikiDirect: false,
  wikiDirectMin: 5, // 相关的事实至少有几条才走这条近路
  autoBuild: false, // 每次 search 时顺手在后台把新写的笔记和证据收进 Wiki，不让提问的人等。MCP 入口默认打开
  ...BUILD_DEFAULTS,
};

const SEEDS = [
  undefined,
  '这一次先从原始记录入手（实验证据、日志、配置、源码），再看笔记。',
  '这一次先用 grep 在整个项目里搜关键词，看命中分布在哪些目录，再决定读什么。',
  '这一次先读导航和目录类文件（README、index、current 之类），顺着链接往下找。',
];

const EXT_STEPS = 4; // 子代理来查时，原来的一轮折成几次工具调用
const EXT_TIMEOUT_SEC = 900; // 子代理来查时，一次调研最长多久
const EXT_LOCK_WAIT_SEC = 60; // 子代理来查时，别的 session 正在查同一个问题，最多等它多久。再久这一次工具调用就超时了

const overlap = (a, b) => a.path === b.path && a.start <= b.end + 1 && b.start <= a.end + 1;
// 问现状、要比大小、要列全的问题：答案会随着项目往前走而变。这几类只看 Wiki 里的事实答不好（见 investigate），
// 旧词条也不能只凭「引用还在」就接着用（见 outdated）
const COMPARE = /目前|当前|现在|如今|最近|还在|还能|仍然|最快|最慢|最大|最小|最高|最低|最新|最好|最差|最多|最少|最短|最长|哪几|哪些|列全|列出|一共|所有|全部|都试过|都做过|\b(?:currently|current|latest|fastest|slowest|largest|smallest|highest|lowest|best|worst|most|least|list\s+all)\b/i;

export class Engine {
  /**
   * @param {object} o
   * @param {string} o.root 项目根目录
   * @param {string} [o.home] Wiki 存在哪，默认 <root>/.searchwiki
   * @param {object} [o.cfg] 覆盖配置文件里的设置
   * @param {object} [o.defaults] 这个入口自己的默认值，配置文件里写了就以配置文件为准
   * @param {Function} o.chat 模型接口
   */
  constructor({ root, home, cfg, chat, defaults }) {
    this.root = path.resolve(root);
    this.home = path.resolve(home || path.join(this.root, '.searchwiki'));
    let fileCfg = {};
    const cfgFile = path.join(this.home, 'config.json');
    if (fs.existsSync(cfgFile)) {
      try { fileCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { throw new SwError(`配置文件不是合法的 JSON：${cfgFile}（${e.message}）`); }
    }
    this.cfg = { ...DEFAULTS, ...(defaults || {}), ...fileCfg, ...(cfg || {}) };
    if (!Array.isArray(this.cfg.buildInclude) || this.cfg.buildInclude.some((g) => typeof g !== 'string')) throw new SwError('配置里的 buildInclude 必须是一组通配符');
    this.scope = new Scope(this.root, { deny: this.cfg.deny, respectGitignore: this.cfg.respectGitignore, home: this.home });
    this.wiki = new Wiki(this.home);
    this.facts = new Facts(this.home);
    this.chat = chat;
    this._building = null;
  }

  /** 把新写的笔记和证据收进 Wiki。limit: 这次最多处理几个文件，不写就用配置里的 buildMaxFiles；传 Infinity 是全部。 */
  async build({ limit, budgetMs, chat = this.chat } = {}) {
    this.scope.refresh();
    return build({ scope: this.scope, facts: this.facts, wiki: this.wiki, chat, cfg: this.cfg, limit, budgetMs });
  }

  /** 还有几个文件的新内容没收进 Wiki。只是数一数，不收。 */
  async unbuilt() {
    this.scope.refresh();
    return (await discover(this.scope, this.facts, this.cfg)).changed.filter((f) => !f.skip).length;
  }

  /**
   * 项目里成批出现的文件各长什么样。找一次要把文件列一遍，所以记着：进程里记一份，Wiki 目录里也存一份给别的 session 用。
   * 第一次要现找，最多等 8 秒；等不到这次调研就先不带，后台找完下次用。
   */
  async shapes() {
    if (this.cfg.dataShapes === false) return '';
    const ttl = (this.cfg.shapesTtlSec ?? 600) * 1000;
    const fresh = (s) => s && typeof s.text === 'string' && Number.isFinite(s.at) && Date.now() - s.at < ttl;
    if (fresh(this._shapes)) return this._shapes.text;
    const usable = (s) => s && typeof s.text === 'string' && Number.isFinite(s.at);
    let stale = usable(this._shapes) ? this._shapes : null;
    const file = path.join(this.home, 'shapes.json');
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (fresh(saved)) { this._shapes = saved; return saved.text; }
      if (!stale && usable(saved)) stale = saved;
    } catch { /* 还没有，或者坏了：重新找 */ }
    if (!this._shaping) {
      this._shaping = dataShapes(this.scope)
        .then((text) => { this._shapes = { at: Date.now(), text }; try { writeAtomic(file, `${JSON.stringify(this._shapes)}\n`); } catch { /* 存不下来不要紧 */ } return text; })
        .catch(() => '')
        .finally(() => { this._shaping = null; });
    }
    // 有一份过期的就先用着，新的在后台找：成批的文件长什么样变得很慢，而大项目上找一次要好几秒，不该让提问的人每十分钟等一回
    if (stale) return stale.text;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(''), 8000); });
    try { return await Promise.race([this._shaping, late]); } finally { clearTimeout(timer); }
  }

  /** 在后台收一小批，不等结果。已经有一批在收就不重复起。 */
  buildSoon() {
    if (!this._building) this._building = this.build({ limit: 4 }).catch(() => {}).finally(() => { this._building = null; });
    return this._building;
  }

  /**
   * Wiki 里和这个问题有关的事实：问题里提到了哪个页面的名字，就取那个页面的全部；再补上字面相近的。
   * @returns {{text: string, pages: Record<string, number>, n: number} | null}
   */
  wikiFor(question) {
    const all = this.facts.all().filter(live);
    if (!all.length) return null;
    const pages = this.facts.pages(all);
    const q = String(question).normalize('NFKC').toLowerCase();
    // 问题里按字面提到了哪些页面。只看「有没有这几个字」不够，另有两条规矩：
    //   名字两头是英文字母或数字时，命中的地方前后不能再挨着字母数字，不然「v2」会被「v248」命中、「det」会被「detail」命中；
    //   同一处字面被两个页面名命中时只认长的那个，不然问「短矩阵v2」会把「v2」这个页面也带上。
    // 真实 Wiki 上实测：问 v248 和 v241 的差别多取了「版本/v2」，问「compact-grid 的 detail 设计」取了「版本/Det」的 20 条。
    // 取错的页面会挤掉相关的事实（交给弱模型的线索有字数上限），返回里的「相关页面」也跟着列错
    const WORD = /[a-z0-9]/;
    const direct = new Set(); // 不看位置就算提到了的页面
    const spans = []; // 字面命中的位置
    for (const name of pages.keys()) {
      const cut = name.indexOf('/');
      const type = name.slice(0, cut).normalize('NFKC').toLowerCase();
      const n = name.slice(cut + 1).normalize('NFKC').toLowerCase();
      if (n === '其他' || n === '未分类') continue; // 兜底的页面不是一个对象，不按名字认
      if (n === ALL) { if (type.length >= 2 && q.includes(type)) direct.add(name); continue; } // 只有一页的类型（比如「决定/全部」），问题里提到这一类就算
      if (n.length < 2) continue;
      if (/^\d+$/.test(n)) {
        // 纯数字的名字（比如 04）要求前后不挨着别的数字，免得被日期、小数误中
        for (const m of q.matchAll(new RegExp(`(?<![0-9.])${n}(?![0-9])`, 'g'))) spans.push({ name, at: m.index, end: m.index + n.length });
        // 不写前导零的说法（「评测点 4」）：只有紧跟在类型名后面才认，免得「试了 4 种办法」也算
        const bare = String(Number(n));
        if (bare !== n && type.length >= 2 && new RegExp(`${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*${bare}(?!\\.?[0-9])`).test(q)) direct.add(name);
        continue;
      }
      const head = WORD.test(n[0]);
      const tail = WORD.test(n.at(-1));
      for (let i = q.indexOf(n); i >= 0; i = q.indexOf(n, i + 1)) {
        if (head && i > 0 && WORD.test(q[i - 1])) continue;
        if (tail && WORD.test(q[i + n.length] || '')) continue;
        spans.push({ name, at: i, end: i + n.length });
      }
    }
    for (const s of spans) {
      if (!spans.some((t) => t.at <= s.at && t.end >= s.end && t.end - t.at > s.end - s.at)) direct.add(s.name);
    }
    const hit = [...pages.keys()].filter((p) => direct.has(p));
    const picked = new Map();
    for (const p of hit) for (const f of pages.get(p).slice(0, 60)) picked.set(f.id, f);
    const qg = grams(question);
    const near = all.filter((f) => !picked.has(f.id)).map((f) => [f, covered(qg, grams(f.text))]).filter(([, c]) => c >= 0.2).sort((a, b) => b[1] - a[1]).slice(0, 20);
    for (const [f] of near) picked.set(f.id, f);
    if (!picked.size) return null;
    let text = '';
    let n = 0;
    for (const f of [...picked.values()].slice(0, 80)) {
      const row = `- [${f.id}] ${f.path}:${f.start} （${dateLabel(f)}）${f.text} ‖ 原文：${f.quote.replace(/\s+/g, ' ').slice(0, 160)}\n`;
      if (text.length + row.length > 14000) break;
      text += row;
      n++;
    }
    return { text, pages: Object.fromEntries(hit.map((p) => [p, pages.get(p).length])), n };
  }

  /** 页面列表：名字、现在作数的事实有几条、一共几条。 */
  pages() {
    const rows = [...this.facts.pages().entries()].map(([name, list]) => ({ name, live: list.filter(live).length, total: list.length })).sort((a, b) => b.live - a.live || a.name.localeCompare(b.name));
    // 页面有没有人看也记进日志：建库是花了额度的，值不值要查得到（sw usage）
    this.wiki.log({ event: 'pages', n: rows.length });
    return rows;
  }

  /** 看一个页面。名字可以只写「/」后面那一截。 */
  page(name) {
    const want = String(name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!want) throw new SwError('要看哪个页面？不写名字时用 pages 列出全部');
    const pages = this.facts.pages();
    const found = (p) => {
      this.wiki.log({ event: 'page', page: p, facts: pages.get(p).length });
      return { name: p, facts: pages.get(p) };
    };
    if (pages.has(want)) return found(want);
    const low = want.toLowerCase();
    const cands = [...pages.keys()].filter((p) => p.slice(p.indexOf('/') + 1).toLowerCase() === low);
    const loose = cands.length ? cands : [...pages.keys()].filter((p) => p.toLowerCase().includes(low));
    if (loose.length === 1) return found(loose[0]);
    if (!loose.length) throw new SwError(`没有叫「${want}」的页面`);
    throw new SwError(`有 ${loose.length} 个页面的名字里带「${want}」，请写全：${loose.slice(0, 12).join('、')}`);
  }

  /** 重新核对一条词条的引用：原文还在不在，行号变了没有。 */
  revalidate(entry) {
    const checked = verifyClaims(this.scope, entry.claims, { allow: [entry.question, ...(entry.aliases || [])].join('\n') });
    const ok = checked.filter((c) => c.status === 'ok');
    return { ok, broken: checked.length - ok.length };
  }

  /** 重跑词条当时用过的检索式，找出之后才出现的命中。只查命中不多的检索式，太宽的没有分辨力。 */
  async newHits(entry) {
    if (!this.cfg.checkNewHits) return [];
    const usable = (entry.probes || []).filter((p) => !p.capped && p.files.length <= 40).slice(0, 6);
    const news = new Map();
    await Promise.all(usable.map(async (p) => {
      let now;
      try { now = await probeFiles(this.scope, p); } catch { return; }
      if (!now) return;
      const was = new Map(p.files);
      for (const [file, n] of now.files) {
        const before = was.get(file) || 0;
        if (n > before && !news.has(file)) news.set(file, { file, was: before, now: n });
      }
    }));
    return [...news.values()].slice(0, 10);
  }

  /** 字面相近的词条里，有没有能直接回答这个问题的。由模型判断，拿不准就当没有。 */
  async match(question, cands, chat = this.chat) {
    // 这一步要模型直接回一行字。子代理只会调工具，问不了：相近的词条改成当线索交给它（见 search 里的 relatedHints）
    if (!this.cfg.nearMatch || !cands.length || chat.external) return null;
    const list = cands.map((c) => `${c.entry.id}｜问题：${c.entry.question}｜结论：${String(c.entry.answer).slice(0, 120)}`).join('\n');
    const messages = [
      { role: 'system', content: '判断已有记录里有没有一条能直接回答新问题。只有两个问题问的是同一件事（对象、范围、条件都相同）才算；只是相关、或者对象不同（比如换了一个编号、版本、文件），都不算。只输出一行 JSON：{"id":"w-…"} 或 {"id":null}，不要别的文字。' },
      { role: 'user', content: `新问题：${question}\n\n已有记录：\n${list}` },
    ];
    let r;
    // 这一步只是为了省一次调研，等不起：20 秒没判断出来就当没有，照常去查
    try { r = await chat({ messages, maxTokens: 400, purpose: 'match', budgetMs: 20000 }); } catch { return null; }
    const m = String(r.message?.content || '').match(/\{[^{}]*\}/);
    let hit = null;
    if (m) {
      try {
        const id = JSON.parse(m[0]).id;
        hit = cands.find((c) => c.entry.id === id) || null;
      } catch { /* 回的不是合法 JSON：当没有 */ }
    }
    // 这一步也调用了模型，花了多少同样记进日志，不然 usage 里看不到
    this.wiki.log({ event: 'match', hit: hit ? hit.entry.id : null, cands: cands.length, prompt: r.usage?.prompt || 0, cached: r.usage?.cached || 0, completion: r.usage?.completion || 0 });
    return hit ? hit.entry : null;
  }

  /** 派一路或几路去调研，核对后合成一份。 */
  async investigate(question, hints, thorough = false, wiki = null, allowDirect = true, chat = this.chat) {
    const ext = !!chat.external;
    const base = ext ? 1 : Math.max(1, Math.min(4, this.cfg.workers || 1));
    // 详查：每路多查两轮。派几路由 thoroughWorkers 定，默认不多派。
    // 原来固定至少派 3 路。接进真实项目后头半小时的账：19 次调研里 14 次是详查，一次平均读入 38 万 token，是普通调研的 8 倍，
    // 调研读入的总量里 96% 是它花的。而合成项目上比过，多派的那两路没有让答案更对，起作用的是多出来的两轮
    const n = ext ? 1 : thorough ? Math.max(base, Math.max(1, Math.min(4, this.cfg.thoroughWorkers || 1))) : base;
    let cfg = thorough ? { ...this.cfg, rounds: this.cfg.rounds + 2, timeoutSec: this.cfg.timeoutSec + 30 } : this.cfg;
    // 子代理来查时，一步是一次工具调用：原来一轮里同时发出的三四个调用，现在是三四步，所以上限按四倍算。
    // 它每一步都要自己想一会儿，时限也按这个放宽
    if (ext) cfg = { ...cfg, rounds: cfg.rounds * EXT_STEPS, timeoutSec: Math.max(cfg.timeoutSec, EXT_TIMEOUT_SEC) };
    let spent = null; // 只看 Wiki 那一步没走成时花掉的。并到后面调研的用量里，不然这一次调用在账上就没了
    // Wiki 里相关的事实够多时，先只看这些事实回答：够就一次交掉，不够再去查原始文件。
    // 详查、明确要求重新查（fresh）、原来的词条被标记有误时，不走这条近路，老老实实去翻原始文件
    // 要比大小、要列全的问题也不走。Wiki 里的事实来自笔记：笔记里写的「目前最快」常常没更新，真正的最值得到原始数据里比；
    // 事实又是从笔记里挑着抽的，拿它列「一共有哪几批」一定列不全。
    // 合成项目上实测，5 道「最快是多少」的题走这条近路 15 次，全都答成了笔记里的旧数；一道「把批次列全」的题 3 次都漏
    // 子代理来查时也不走：它拿到的材料里本来就有这些事实，够用它自己会直接交
    if (!ext && wiki && !thorough && allowDirect && this.cfg.wikiDirect && (this.cfg.wikiDirectGate === false || !COMPARE.test(question)) && Object.keys(wiki.pages).length && wiki.n >= this.cfg.wikiDirectMin) {
      const d = await answerFromWiki({ question, wiki: wiki.text, chat, cfg: this.cfg });
      if (d.answer) {
        const checked = verifyClaims(this.scope, d.claims.slice(0, 12), { allow: question });
        const ok = checked.filter((c) => c.status === 'ok');
        if (ok.length) { // 一条出处都核对不过的不算数，照常去调研
          const answer = d.answer.slice(0, 1200);
          const nums = answerNumbers(answer, ok, { seen: wiki.text, allow: question });
          return {
            answer, gaps: String(d.gaps || '').slice(0, 600), claims: ok.map((c) => ({ ...c, support: 1 })),
            dropped: checked.filter((c) => c.status !== 'ok').map((c) => ({ text: String(c.text || '').slice(0, 120), path: String(c.path || '').slice(0, 200), status: c.status, ...(c.missing ? { missing: c.missing.slice(0, 5) } : {}) })),
            unsupported: nums.unseen, uncited: nums.uncited, probes: [], reads: [],
            stat: { workers: 1, failed: 0, direct: true, totalMs: d.ms, rounds: 0, toolCalls: 0, prompt: d.usage.prompt || 0, cached: d.usage.cached || 0, completion: d.usage.completion || 0, toolChars: 0 },
          };
        }
      } else if (d.more) {
        hints = [hints, `只看 Wiki 里的事实不够：${d.more}`].filter(Boolean).join('\n');
      }
      spent = d.usage || {};
    }
    const shapes = await this.shapes();
    const runs = await Promise.all(Array.from({ length: n }, (_, i) => research({ question, scope: this.scope, chat, cfg, hints, wiki: wiki ? wiki.text : undefined, seed: SEEDS[i], shapes }).catch((e) => ({ error: e instanceof SwError ? e.message : `调研出错：${e.message}`, probes: [], reads: [], stat: {} }))));
    // 没有结论也没有任何断言的答复等于什么都没交，不算一次成功的调研
    const empty = (r) => !String(r.answer || '').trim() && !(Array.isArray(r.claims) && r.claims.length);
    const good = runs.filter((r) => !r.error && !empty(r));
    if (!good.length) return { error: runs.find((r) => r.error)?.error || '模型交了一份空的答复', probes: runs.flatMap((r) => r.probes || []), reads: [...new Set(runs.flatMap((r) => r.reads || []))] };
    for (const r of good) {
      // 模型交多少都有上限：词条是给人快速看的，不是让它把读到的东西全搬过来
      r.answer = String(r.answer || '').slice(0, 1200);
      r.gaps = String(r.gaps || '').slice(0, 600);
      const checked = verifyClaims(this.scope, (Array.isArray(r.claims) ? r.claims : []).slice(0, 12), { allow: question });
      r.ok = checked.filter((c) => c.status === 'ok');
      r.dropped = checked.filter((c) => c.status !== 'ok').map((c) => ({ text: String(c.text || '').slice(0, 120), path: String(c.path || '').slice(0, 200), status: c.status, ...(c.missing ? { missing: c.missing.slice(0, 5) } : {}) }));
      const nums = answerNumbers(r.answer, r.ok, { seen: r.seen || '', allow: question });
      r.unsupported = nums.unseen; // 它读过的资料里根本没有的数
      r.uncited = nums.uncited; // 资料里有，只是没给出处
    }
    good.sort((a, b) => b.ok.length - a.ok.length || a.unsupported.length - b.unsupported.length);
    const main = good[0];
    const claims = main.ok.map((c) => ({ ...c, support: 1 }));
    for (const r of good.slice(1)) {
      for (const c of r.ok) {
        const same = claims.find((x) => overlap(x, c));
        if (same) same.support++;
        else if (claims.length < 12) claims.push({ ...c, support: 1, extra: true });
      }
    }
    const sum = (k) => runs.reduce((a, r) => a + ((r.stat && r.stat[k]) || 0), (spent && spent[k]) || 0);
    return {
      answer: main.answer, gaps: main.gaps, claims, dropped: main.dropped, unsupported: main.unsupported, uncited: main.uncited, unstructured: main.unstructured || undefined,
      probes: good.flatMap((r) => r.probes).map((p) => ({ pattern: p.pattern, path: p.path, glob: p.glob, files: p.files.slice(0, 60), capped: p.capped || p.files.length > 60, ...(p.sort && p.top ? { sort: p.sort, top: p.top } : {}) })),
      reads: [...new Set(good.flatMap((r) => r.reads))],
      stat: { workers: n, failed: runs.length - good.length, totalMs: Math.max(...runs.map((r) => (r.stat && r.stat.totalMs) || 0)), rounds: main.stat.rounds, toolCalls: sum('toolCalls'), prompt: sum('prompt'), cached: sum('cached'), completion: sum('completion'), toolChars: sum('toolChars') },
    };
  }

  /** 排过序的检索式重排一遍：排在最前的那一处换了没有。换了，「最快、最大是多少」的结论多半就不对了。 */
  async topMoved(entry) {
    const sorted = (entry.probes || []).filter((p) => p.sort && p.top).slice(0, 4);
    const out = [];
    await Promise.all(sorted.map(async (p) => {
      let now;
      try { now = await probeFiles(this.scope, p); } catch { return; }
      if (!now || now.capped) return; // 这次没排全，说明不了什么
      const t = now.top || null;
      if (!t || t.file !== p.top.file || t.v !== p.top.v) out.push({ pattern: p.pattern, path: p.path, glob: p.glob, sort: p.sort, was: p.top, now: t });
    }));
    return out;
  }

  /**
   * 一条引用都还对得上的旧词条，结论是不是已经过时了。是的话返回一段说明（重新调研时交给模型），不是返回空字符串。
   * 引用核对只管「原文还在不在」，管不了「之后又有了新的」。实测：项目里多了一批更快的实验、又作废了一批，
   * 问「最快是多少」「哪些批次作废了」9 次全是旧答案，0.2 秒就回来了，看上去还很新鲜。
   */
  outdated(entry, news, moved) {
    const lines = moved.map((m) => `检索式 "${m.pattern}"（范围 ${m.path}${m.glob ? `，${m.glob}` : ''}）按数值${m.sort === 'asc' ? '从小到大' : '从大到小'}排，上次排在最前的是 ${m.was.file}:${m.was.line}（${m.was.v}），现在${m.now ? `是 ${m.now.file}:${m.now.line}（${m.now.v}）` : '没有命中了'}。`);
    // 问的是现状或者要列全：当时的检索式有了新命中，就不只是提醒了，直接重查
    const state = COMPARE.test(entry.question);
    if (state && news.length) lines.push(`这些文件是上次调研之后才有命中的，先看它们：${news.map((n) => n.file).join('、')}`);
    // 兜底：问的是会变的事，词条又放了很久。上面两样都靠当时的检索式，检索式没覆盖到的变化只能靠时间
    if (!lines.length && state && Date.now() - Date.parse(entry.updated) > (this.cfg.stateTtlSec ?? 1800) * 1000) lines.push('上次调研已经过去比较久了，问的又是会变的事。');
    return lines.length ? `上次调研之后情况有变，之前的结论多半要改：\n${lines.join('\n')}` : '';
  }

  hintsOf(entry) {
    const lines = [`之前的结论：${entry.answer}`];
    for (const c of entry.claims.slice(0, 8)) lines.push(`- ${c.path}:${c.start} ${c.text}`);
    // 记下来的结论会过时，当时是怎么找到的不会。把命中过出处的检索式也交给它，重查或者查相近的问题时不用再摸索写法
    const cited = new Set(entry.claims.map((c) => c.path));
    const recipes = (entry.probes || []).filter((p) => p.files.some(([f]) => cited.has(f))).sort((a, b) => (b.sort ? 1 : 0) - (a.sort ? 1 : 0)).slice(0, 3);
    if (recipes.length) lines.push('当时管用的检索式：', ...recipes.map((p) => `- grep "${p.pattern}"，范围 ${p.path}${p.glob ? `（${p.glob}）` : ''}${p.sort ? `，sort 是 ${p.sort}` : ''}`));
    if (entry.flag) lines.push(`有人指出这条记录有问题：${entry.flag.reason}`);
    return lines.join('\n');
  }

  /**
   * @param {string} question
   * @param {{fresh?: boolean, thorough?: boolean}} [opts] fresh: 不用已有词条，重新调研。thorough: 详查，用于要列全、要比较的问题
   * @returns {Promise<{entry?: object, source: string, news?: object[], ms: number, error?: string, leads?: string[], nearOf?: string}>}
   */
  async search(question, { fresh = false, thorough = false, chat = this.chat } = {}) {
    const ext = !!chat.external;
    const t0 = performance.now();
    if (typeof question !== 'string' && typeof question !== 'number') throw new SwError('问题不能为空，而且要是一句话');
    const q = String(question).replace(/\s+/g, ' ').trim();
    if (!q) throw new SwError('问题不能为空，而且要是一句话');
    if (q.length > 1000) throw new SwError('问题太长了，请压到 1000 字以内');
    const done = (r) => ({ ...r, ms: performance.now() - t0 });
    this.scope.refresh();
    if (this.cfg.autoBuild && !ext) this.buildSoon(); // 顺手在后台收新写的记录，这次提问不等它。子代理来查时没有能在后台自己干活的模型，不收：有多少没收的，MCP 入口会在结果后面提一句

    let entry = this.wiki.findExact(q);
    let via = entry ? 'exact' : null;
    if (entry && fresh && normQ(entry.question) !== normQ(q)) {
      // 这种问法之前被判成和另一个问题相同。现在明确要求重查，说明那个判断可能不对：解除关联，当成独立的问题来查
      entry.aliases = (entry.aliases || []).filter((a) => a !== normQ(q));
      this.wiki.put(entry);
      entry = null;
      via = null;
    }
    if (!entry && !fresh) {
      const hit = await this.match(q, this.wiki.candidates(q), chat);
      if (hit) { entry = hit; via = 'near'; }
    }

    // 要求详查，而已有的词条只是普通调研的：不够用，重新查
    const enough = (e) => !thorough || e.thorough === true;
    let why = ''; // 旧词条的引用都还在，但有迹象表明结论已经变了。不为空时重新调研，并把这些迹象交给模型
    if (entry && !fresh && !entry.flag && enough(entry)) {
      const usable = this.reuse(entry);
      if (usable) {
        const [news, moved] = await Promise.all([this.newHits(entry), this.topMoved(entry)]);
        why = this.outdated(entry, news, moved);
        if (!why) {
          if (via === 'near') { entry.aliases = [...new Set([...(entry.aliases || []), normQ(q)])].slice(-20); this.wiki.put(entry); }
          else if (usable.moved) this.wiki.put(entry);
          // 词条之后，相关的 Wiki 页面上有没有新收进来的事实
          const nowWiki = this.wikiFor(entry.question);
          const wikiNews = nowWiki ? Object.entries(nowWiki.pages).map(([page, now]) => ({ page, was: entry.wiki?.pages?.[page] || 0, now })).filter((x) => x.now > x.was) : [];
          this.wiki.log({ event: 'hit', id: entry.id, via, news: news.length, touched: usable.touched.length, wikiNews: wikiNews.length });
          return done({ entry, source: via === 'near' ? 'near' : 'hit', news, wikiNews, touched: usable.touched, nearOf: via === 'near' ? entry.question : undefined });
        }
        this.wiki.log({ event: 'outdated', id: entry.id, moved: moved.length, news: news.length });
      }
    }

    const id = entry ? entry.id : idOf(q);
    const limitSec = ext ? Math.max(this.cfg.timeoutSec, EXT_TIMEOUT_SEC) : this.cfg.timeoutSec;
    const waitSec = this.cfg.lockWaitSec ?? (ext ? EXT_LOCK_WAIT_SEC : this.cfg.timeoutSec + 30);
    const lock = await this.wiki.lock(id, { waitMs: waitSec * 1000, staleMs: (limitSec + 60) * 1000 });
    try {
      if (lock.waited && !fresh) {
        // 等的时候别的 session 已经把这个问题调研完了，直接用它的结果
        const other = this.wiki.findExact(q);
        const usable = other && !other.flag && enough(other) ? this.reuse(other) : null;
        if (usable) return done({ entry: other, source: 'hit', news: [], touched: usable.touched });
      }
      // 只有确认是同一个问题的旧词条才拿来当线索；编号碰巧相同的别的问题不算
      const old = entry ? this.wiki.get(id) : null;
      let hints = old ? this.hintsOf(old) : undefined;
      if (old && why) hints = `${hints}\n${why}`;
      if (!old && this.cfg.relatedHints) {
        // Wiki 也是弱模型的记忆：问的是新问题，但以前查过相近的，就把那些词条的出处当线索给它，不用从零找起
        const related = this.wiki.candidates(q, { k: 3, min: 0.2 }).filter((c) => !c.entry.flag && c.entry.claims.length);
        if (related.length) hints = related.map((c) => `以前查过的相近问题「${c.entry.question}」\n${this.hintsOf(c.entry)}`).join('\n\n');
      }
      const wiki = this.wikiFor(old ? old.question : q);
      const out = await this.investigate(old ? old.question : q, hints, thorough, wiki, !fresh && !why && !(old && old.flag), chat);
      if (out.error) {
        this.wiki.log({ event: 'error', id, error: out.error });
        const leads = [...new Set([...(out.reads || []), ...(out.probes || []).flatMap((p) => p.files.map(([f]) => f))])].slice(0, 15);
        return done({ source: 'error', error: out.error, leads });
      }
      const now = new Date().toISOString();
      const fresh1 = {
        id, question: old ? old.question : q, aliases: [...new Set([...(old?.aliases || []), ...(old && normQ(q) !== normQ(old.question) ? [normQ(q)] : [])])],
        answer: out.answer, claims: out.claims, gaps: out.gaps, dropped: out.dropped, unsupported: out.unsupported, uncited: out.uncited, unstructured: out.unstructured,
        probes: out.probes, reads: out.reads, stat: out.stat,
        created: old?.created || now, updated: now, revision: (old?.revision || 0) + 1, flag: null,
        ...(thorough ? { thorough: true } : {}),
        ...(wiki ? { wiki: { pages: wiki.pages, facts: wiki.n } } : {}),
      };
      this.wiki.put(fresh1);
      // 用量也记进日志：花了多少要查得到（sw usage），不然只能等看账单
      this.wiki.log({ event: old ? 'refresh' : 'new', id, ms: Math.round(out.stat.totalMs), claims: out.claims.length, dropped: out.dropped.length, workers: out.stat.workers || 1, ...(thorough ? { thorough: true } : {}), ...(why ? { outdated: true } : {}), prompt: out.stat.prompt || 0, cached: out.stat.cached || 0, completion: out.stat.completion || 0 });
      return done({ entry: fresh1, source: old ? 'refreshed' : 'new', news: [] });
    } finally {
      lock.release();
    }
  }

  /**
   * 只看有没有现成能用的词条，不调研。命令行用：那里没有子代理，查不了新问题。
   * @returns {Promise<{entry: object, source: 'hit', news: object[], touched: string[], ms: number} | null>}
   */
  async lookup(question) {
    const t0 = performance.now();
    const q = String(question ?? '').replace(/\s+/g, ' ').trim();
    if (!q) throw new SwError('问题不能为空，而且要是一句话');
    this.scope.refresh();
    const entry = this.wiki.findExact(q);
    if (!entry || entry.flag) return null;
    const usable = this.reuse(entry);
    if (!usable) return null;
    const news = await this.newHits(entry);
    if (this.outdated(entry, news, await this.topMoved(entry))) return null;
    if (usable.moved) this.wiki.put(entry);
    this.wiki.log({ event: 'hit', id: entry.id, via: 'exact', news: news.length, touched: usable.touched.length });
    return { entry, source: 'hit', news, touched: usable.touched, ms: performance.now() - t0 };
  }

  /** 一条已有词条现在还能不能直接用。能用时顺手把变了的行号更新掉。 */
  reuse(entry) {
    if (!entry.claims.length) {
      // 「没查到」的词条：短时间内直接用，过后重新查，免得项目里后来有了却一直说没有
      return Date.now() - Date.parse(entry.updated) < this.cfg.negativeTtlSec * 1000 ? { moved: false, touched: [] } : null;
    }
    const rv = this.revalidate(entry);
    if (rv.broken) return null;
    let moved = false;
    const touched = []; // 引用还在，但它上下几行的内容在词条之后改过：结论可能已经变了
    entry.claims = rv.ok.map((c) => {
      const old = entry.claims.find((x) => x.path === c.path && x.quote === c.quote) || entry.claims.find((x) => x.quote === c.quote) || {};
      if (old.start !== c.start || old.path !== c.path) moved = true;
      if (old.ctx && c.ctx && old.ctx !== c.ctx) touched.push(`${c.path}:${c.start}`);
      // ctx 留着调研当时的值：提醒要一直给到有人重新调研为止，不能提醒一次就消失
      return { ...old, ...(c.at ? { at: c.at } : {}), ...(c.when ? { when: c.when } : {}), text: c.text, path: c.path, start: c.start, end: c.end, quote: c.quote, ...(c.kind ? { kind: c.kind } : {}), ...(old.ctx || c.ctx ? { ctx: old.ctx || c.ctx } : {}) };
    });
    return { moved, touched };
  }

  open(id) {
    const e = this.wiki.get(String(id || '').trim());
    if (!e) throw new SwError(`没有 ${id} 这条词条`);
    this.wiki.log({ event: 'open', id: e.id });
    return e;
  }

  /** 标记有误。编号是 w- 开头的词条，或者 f- 开头的事实。 */
  flag(id, reason) {
    if (!String(reason || '').trim()) throw new SwError('请写明哪里不对');
    const key = String(id || '').trim();
    if (key.startsWith('f-')) {
      const f = this.facts.get(key);
      if (!f) throw new SwError(`没有 ${key} 这条事实`);
      this.facts.mark(key, { flag: { reason: String(reason).slice(0, 500), time: new Date().toISOString() } });
      this.facts.render(f.pages);
      this.wiki.log({ event: 'flag', id: key, reason: String(reason).slice(0, 500) });
      return { ...f, flag: { reason: String(reason).slice(0, 500) } };
    }
    return this.wiki.flag(key, reason);
  }

  /**
   * 巡检：把值得回头看一眼的东西列出来，交给人或者强模型去判断。
   * 只读：不调用模型，不改词条和事实。不放进日常流程里自动跑（那样会打扰正在干活的 session），要查的时候手动跑一次。
   */
  async patrol() {
    this.scope.refresh();
    // 词条：引用对不上的、结论多半过时的、被标记有误的。这些下次有人问到会自己重查，列出来只是让人心里有数
    const entries = this.list();
    const E = { total: entries.length, broken: [], outdated: [], flagged: [] };
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const e = entries[next++];
        const row = { id: e.id, question: e.question };
        if (e.flag) { E.flagged.push({ ...row, why: e.flag.reason }); continue; }
        if (!e.claims.length) continue; // 「没查到」的词条到点自己会重查
        const rv = this.revalidate(e);
        if (rv.broken) { E.broken.push({ ...row, why: `${rv.broken} 条引用对不上了` }); continue; }
        const [news, moved] = await Promise.all([this.newHits(e), this.topMoved(e)]);
        if (this.outdated(e, news, moved)) E.outdated.push({ ...row, why: moved.length ? '排序排在最前的那一处换了' : news.length ? `当时的检索式多了 ${news.length} 个文件命中` : '问的是会变的事，放得久了' });
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    for (const k of ['broken', 'outdated', 'flagged']) E[k].sort((a, b) => a.id.localeCompare(b.id));

    // 事实：没有东西会自动替它们纠错，这才是要人看的。「目前最快」「当前在用」这类说法讲的是当时的状况，
    // 原文不改核对就一直通过。同一个页面上之后又收进了更新的事实，它就可能已经不对了
    const all = this.facts.all();
    const now = all.filter(live);
    const pages = this.facts.pages(now);
    const dated = [];
    let confirmed = 0; // 核对过仍然成立、之后页面上也没有新写下的事实：不再列
    for (const f of now.filter(statusLike)) {
      const newer = new Map();
      for (const p of f.pages) for (const g of pages.get(p) || []) if (g.id !== f.id && whenKey(g) > whenKey(f)) newer.set(g.id, g);
      if (!newer.size) continue;
      // 有人核对过的：只看核对之后才写下来的事实（按源文件的修改时间算）。一条也没有就不用再看；有，就带着「上次什么时候核对的」再列出来
      const since = f.checked ? f.checked.time : '';
      const list = since ? [...newer.values()].filter((g) => String(g.time) > since) : [...newer.values()];
      if (!list.length) { confirmed++; continue; }
      dated.push({ fact: f, count: list.length, newer: list.sort(newest).slice(0, 3), ...(since ? { checked: since } : {}) });
    }
    dated.sort((a, b) => whenKey(a.fact).localeCompare(whenKey(b.fact)) || a.fact.id.localeCompare(b.fact.id)); // 越早的说法越可能已经不对

    // 页面：自由起名的那几类容易碎。只有一条事实的、名字很像的，列出来看要不要把说明写紧或者改成固定名单
    const free = new Set(pageTypesOf(this.cfg).filter((t) => !t.single && !t.names).map((t) => t.type));
    const names = [...pages.keys()].filter((p) => free.has(p.slice(0, p.indexOf('/')))).sort();
    const lonely = names.filter((p) => pages.get(p).length === 1);
    const alike = [];
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const [a, b] = [names[i], names[j]];
        if (a.slice(0, a.indexOf('/')) !== b.slice(0, b.indexOf('/'))) continue;
        const [x, y] = [grams(a.slice(a.indexOf('/') + 1)), grams(b.slice(b.indexOf('/') + 1))];
        if (x.size < 2 || y.size < 2) continue;
        let both = 0;
        for (const g of x) if (y.has(g)) both++;
        if (both / (x.size + y.size - both) >= 0.5) alike.push([a, b]);
      }
    }
    const { changed } = await discover(this.scope, this.facts, this.cfg);
    return { entries: E, facts: { total: all.length, live: now.length, dated, confirmed }, pages: { total: pages.size, lonely, alike }, unbuilt: changed.length };
  }

  /**
   * 最近一段时间花了多少：调研了几次、各读写多少 token、build 花了多少。从操作日志里算，不调用模型。
   * 加这项记录之前的调研，日志里没有用量，拿词条里存的最近一次的数顶上（guessed 是这样的有几次）。
   */
  usage({ hours = 24 } = {}) {
    const since = Date.now() - hours * 3600000;
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.home, 'log.jsonl'), 'utf8').split('\n'); } catch { /* 还没有日志 */ }
    const blank = () => ({ n: 0, prompt: 0, cached: 0, completion: 0 });
    const out = { hours, plain: blank(), thorough: blank(), build: { n: 0, calls: 0, prompt: 0, completion: 0 }, match: blank(), hits: 0, errors: 0, guessed: 0, pages: 0, opens: 0, top: [] };
    for (const l of lines) {
      let e;
      try { e = JSON.parse(l); } catch { continue; }
      if (!e || typeof e !== 'object' || !(Date.parse(e.time) >= since)) continue;
      if (e.event === 'hit') out.hits++;
      else if (e.event === 'error') out.errors++;
      else if (e.event === 'page' || e.event === 'pages') out.pages++;
      else if (e.event === 'open') out.opens++;
      else if (e.event === 'match') {
        out.match.n++; out.match.prompt += e.prompt || 0; out.match.cached += e.cached || 0; out.match.completion += e.completion || 0;
      }
      else if (e.event === 'build' && e.calls > 0) {
        out.build.n++; out.build.calls += e.calls; out.build.prompt += e.prompt || 0; out.build.completion += e.completion || 0;
      } else if (e.event === 'new' || e.event === 'refresh') {
        let u = e;
        if (!Number.isFinite(e.prompt)) {
          const en = this.wiki.get(e.id);
          u = en ? { prompt: en.stat.prompt, cached: en.stat.cached, completion: en.stat.completion, thorough: en.thorough, workers: en.stat.workers } : {};
          out.guessed++;
        }
        const g = u.thorough ? out.thorough : out.plain;
        g.n++; g.prompt += u.prompt || 0; g.cached += u.cached || 0; g.completion += u.completion || 0;
        out.top.push({ id: String(e.id), time: e.time, prompt: u.prompt || 0, thorough: !!u.thorough, workers: u.workers || 1 });
      }
    }
    out.top = out.top.sort((a, b) => b.prompt - a.prompt).slice(0, 5);
    return out;
  }

  /**
   * 巡检时用：核对过了，这几条事实现在仍然成立。下次巡检不再列它们，直到同一个页面上又写下了更新的事实。
   * 和 flag 相反：flag 是「已经不对了」，这个是「看过了，还对」。只记一个时间，不改事实本身。
   * @param {string[]} ids 事实编号（f- 开头）
   * @returns {object[]} 记上了的那些事实
   */
  confirm(ids, note = '') {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!list.length) throw new SwError('要确认哪几条事实？写它们的编号（f- 开头）');
    const all = new Map(this.facts.all().map((f) => [f.id, f]));
    // 先全部检查一遍再动手：有一条不对就一条都不记，免得记了一半
    for (const id of list) {
      const f = all.get(id);
      if (!f) throw new SwError(`没有 ${id} 这条事实`);
      if (!live(f)) throw new SwError(`${id} 已经不作数了（${f.flag ? '被标记有误' : f.supersededBy ? '被取代' : '原文已经改了'}），不能再确认`);
    }
    const time = new Date().toISOString();
    const pages = new Set();
    for (const id of list) {
      this.facts.mark(id, { checked: { time, note: String(note || '').slice(0, 300) } });
      for (const p of all.get(id).pages) pages.add(p);
    }
    this.facts.render([...pages]);
    this.wiki.log({ event: 'confirm', ids: list, note: String(note || '').slice(0, 300) });
    return list.map((id) => ({ ...all.get(id), checked: { time } }));
  }

  list() {
    return this.wiki.all().sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }

  /** 把所有词条重新核对一遍，报告哪些引用已经对不上了。不调用模型。 */
  lint() {
    return this.list().map((e) => {
      const rv = this.revalidate(e);
      return { id: e.id, question: e.question, claims: e.claims.length, broken: rv.broken, flagged: !!e.flag };
    });
  }

  /** 从 JSON 重新生成所有给人类阅读的 Markdown 视图（词条页、索引与对象页面）。不调用模型。 */
  rebuild() {
    const entries = this.wiki.all();
    for (const e of entries) this.wiki.put(e);
    if (!entries.length) this.wiki.reindex();
    const pages = this.facts.pages();
    this.facts.render([...pages.keys()]);
    return { entries: entries.length, pages: pages.size };
  }
}
