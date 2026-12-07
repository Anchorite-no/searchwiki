// 把结果排成给强模型看的文字。默认短：结论加一行一条的出处；逐字引用和覆盖情况放在 open 里。
import { statusLike, statusTag, checkedDay } from './facts.mjs';

const local = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const loc = (c) => (c.kind === 'dir' ? `${c.path}/` : `${c.path}:${c.start}${c.end > c.start ? `-${c.end}` : ''}`);
const WHY = { missing: '原文里没有这段引用', mismatch: '里面的数字在出处里找不到', bad_path: '路径不在可查范围或不存在', too_short: '引用太短', too_long: '引用太长', binary: '是二进制文件', malformed: '格式不对', old: '引用的是以前处理过的内容' };
const shortTime = (iso) => local(iso).slice(5);

export function fmtBuild(r) {
  if (!r.files && !r.removed && !r.errors.length && !r.skipped.length && !r.remaining && !r.stale && !r.busy) return '没有新写的内容要收。';
  const lines = [`收了 ${r.files} 个文件，新增 ${r.added} 条事实${r.replaced ? `，取代了 ${r.replaced} 条旧的` : ''}，用时 ${secs(r.ms)}。`];
  if (r.pages.length) lines.push(`涉及的页面：${r.pages.slice(0, 15).join('、')}${r.pages.length > 15 ? ` 等 ${r.pages.length} 个` : ''}`);
  if (r.stale) lines.push(`${r.stale} 条旧事实的原文已经改了或者不在了，标成了过时。`);
  if (r.dropped.length) {
    const by = {};
    for (const d of r.dropped) by[d.status] = (by[d.status] || 0) + 1;
    lines.push(`${r.dropped.length} 条没通过核对，没有收：${Object.entries(by).map(([k, n]) => `${WHY[k] || k} ${n} 条`).join('，')}。`);
  }
  if (r.errors.length) lines.push(`${r.errors.length} 个文件没收成，下次再试：${r.errors.slice(0, 3).map((e) => `${e.file}（${e.error}）`).join('；')}`);
  if (r.skipped.length) lines.push(`${r.skipped.length} 个文件跳过了：${r.skipped.slice(0, 5).map((s) => `${s.file}（${s.why === 'too_big' ? '太大' : '不是文本'}）`).join('、')}`);
  if (r.busy) lines.push(`${r.busy} 个文件别的 session 正在收，这次没有碰。`);
  if (r.remaining) lines.push(`还有 ${r.remaining} 个文件没处理，再调用一次 build 继续。`);
  // 子代理来抽时，token 记在客户端那边，这里没有数
  if (r.calls && (r.prompt || r.completion)) lines.push(`调用了 ${r.calls} 次模型，读入 ${r.prompt} token，写出 ${r.completion} token。`);
  return lines.join('\n');
}

export function fmtPages(rows) {
  if (!rows.length) return 'Wiki 里还没有页面。先让 searchwiki 子代理执行 build，把笔记和证据收进来。';
  return [`共 ${rows.length} 个页面（括号里是现在作数的事实条数）：`, ...rows.map((r) => `${r.name}（${r.live}${r.total > r.live ? `，另有 ${r.total - r.live} 条已过时` : ''}）`)].join('\n');
}

export function fmtPage({ name, facts }) {
  const now = facts.filter((f) => !f.stale && !f.supersededBy && !f.flag);
  const old = facts.length - now.length;
  const lines = [`【${name}】${now.length} 条事实${old ? `，另有 ${old} 条已过时` : ''}。新的在前，每条后面是出处，入库时核对过。`];
  // 「目前最快」这类说法讲的是当时的状况。原文没改，核对就一直通过，所以明说它是哪天的说法，让看的人自己掂量
  if (now.slice(0, 80).some(statusLike)) lines.push('标着〔当时的说法〕的讲的是那一天的状况，之后可能已经变了，要用先到原始数据里确认。');
  for (const f of now.slice(0, 80)) lines.push(`- ${f.when ? f.when.slice(5) : shortTime(f.time)} ${statusTag(f)}${f.text}（${f.path}:${f.start}，${f.id}）`);
  if (now.length > 80) lines.push(`… 另有 ${now.length - 80} 条更早的没有列出`);
  const gone = facts.filter((f) => f.stale || f.supersededBy || f.flag).slice(0, 15);
  if (gone.length) {
    lines.push('已过时的：');
    for (const f of gone) lines.push(`- ${shortTime(f.time)} ${f.text}（${f.supersededBy ? `被 ${f.supersededBy} 取代` : f.flag ? `被标记有误：${f.flag.reason}` : '原文已经改了'}）`);
  }
  return lines.join('\n');
}
const age = (c) => (typeof c.when === 'string' ? `〔${c.when.slice(5)} 的记录〕` : typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) ? `〔文件改于 ${local(c.at).slice(5, 10)}〕` : '');
const secs = (ms) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒`;

function warnings(e) {
  const w = [];
  if (!e.claims.length && e.answer) w.push('这条结论没有任何核对通过的出处，只能当线索。');
  if (e.dropped?.length) w.push(`${e.dropped.length} 条断言的出处对不上，已剔除。`);
  if (e.unsupported?.length) w.push(`结论里这些数字在它读过的资料里找不到，可能是它自己算的或者记错了：${e.unsupported.join('、')}。`);
  if (e.flag) w.push(`这条词条被标记有误：${e.flag.reason}`);
  return w;
}

export function fmtSearch(r) {
  if (r.source === 'error') {
    const lines = [`调研没有完成：${r.error}`];
    if (r.leads?.length) lines.push('已经碰到的相关文件，可以自己去看：', ...r.leads.map((f) => `  ${f}`));
    return lines.join('\n');
  }
  const e = r.entry;
  const how = {
    new: `新调研，用时 ${secs(r.ms)}`,
    refreshed: `原来的词条已经过时，重新调研，用时 ${secs(r.ms)}`,
    hit: `已有词条，调研于 ${local(e.updated)}，引用刚重新核对过`,
    near: `已有词条，调研于 ${local(e.updated)}，引用刚重新核对过`,
  }[r.source];
  const lines = [`[${e.id}] ${how}${e.thorough ? (e.stat?.workers > 1 ? `（详查，${e.stat.workers} 路）` : '（详查）') : ''}${e.stat?.direct ? '（只依据 Wiki 里的事实，没有再翻原始文件；要翻原始文件重新查就加 fresh）' : ''}`];
  if (r.source === 'near') lines.push(`注意：这是之前对另一种问法的调研，原问题是「${r.nearOf}」。不对题就加 fresh 重新查。`);
  lines.push(`问：${e.question}`, `答：${e.answer || '（没有结论）'}`);
  if (e.claims.length) {
    lines.push('出处：');
    // 每条出处后面是这条记录的时间：讲的是哪天的事，取不到就写文件最后一次改动是哪天。记录比手上的消息旧，就以手上的为准
    e.claims.forEach((c, i) => lines.push(`  ${i + 1}. ${loc(c)} ${c.text}${age(c)}${c.support > 1 ? `（${c.support} 路都查到）` : ''}`));
  }
  if (e.gaps) lines.push(`没查清的：${e.gaps}`);
  // 结论只有几句，列不全。相关的页面上有多少条事实写出来，要看全的可以直接看页面
  const related = Object.entries(e.wiki?.pages || {});
  if (related.length) lines.push(`相关页面：${related.map(([p, n]) => `${p}（${n} 条事实）`).join('、')}。要看全部用 page。`);
  for (const w of warnings(e)) lines.push(`注意：${w}`);
  if (r.touched?.length) {
    lines.push(`注意：这些出处附近的内容在词条之后改过，结论可能已经变了：${r.touched.join('、')}。先看一眼这几处，或者加 fresh 重新查。`);
  }
  if (r.wikiNews?.length) {
    lines.push(`注意：这条词条之后，相关的 Wiki 页面收进了新的事实：${r.wikiNews.map((x) => `${x.page}（${x.was} 条变成 ${x.now} 条）`).join('、')}。结论可能不完整，需要的话加 fresh 重新查，或者用 page 直接看那个页面。`);
  }
  if (r.news?.length) {
    lines.push(`注意：这条词条之后，同样的检索式又多了这些命中，结论可能不完整：${r.news.map((n) => n.file).join('、')}。需要的话加 fresh 重新查。`);
  }
  if (e.claims.length) lines.push(`逐字引用和查找范围：open("${e.id}")`);
  return lines.join('\n');
}

export function fmtOpen(e) {
  const lines = [`[${e.id}] 第 ${e.revision} 版，调研于 ${local(e.updated)}`, `问：${e.question}`];
  if (e.aliases?.length) lines.push(`别的问法：${e.aliases.join('；')}`);
  lines.push(`答：${e.answer || '（没有结论）'}`);
  if (e.claims.length) {
    lines.push('出处（引用都是原文，已核对）：');
    e.claims.forEach((c, i) => {
      lines.push(`  ${i + 1}. ${loc(c)} ${c.text}`);
      if (c.kind === 'dir') lines.push(`     目录里有：${c.quote}`);
      else for (const l of c.quote.split('\n')) lines.push(`     > ${l}`);
    });
  }
  if (e.gaps) lines.push(`没查清的：${e.gaps}`);
  for (const w of warnings(e)) lines.push(`注意：${w}`);
  if (e.uncited?.length) lines.push(`结论里这些数字资料里有，但没有给出处，要用先核对：${e.uncited.join('、')}。`);
  if (e.dropped?.length) lines.push('被剔除的断言：', ...e.dropped.map((d) => `  - ${d.text}（${d.path || '没有路径'}：${WHY[d.status] || d.status}${d.missing?.length ? ` ${d.missing.join('、')}` : ''}）`));
  if (e.wiki?.facts) lines.push(`调研时参考了 Wiki 里的 ${e.wiki.facts} 条事实${Object.keys(e.wiki.pages || {}).length ? `，来自页面 ${Object.keys(e.wiki.pages).join('、')}` : ''}。`);
  const greps = (e.probes || []).slice(0, 12).map((p) => `  "${p.pattern}" 在 ${p.path}${p.glob ? `（${p.glob}）` : ''}：${p.capped ? '命中太多' : `${p.files.reduce((a, [, n]) => a + n, 0)} 处，${p.files.length} 个文件`}`);
  if (greps.length) lines.push('用过的检索式：', ...greps);
  if (e.reads?.length) lines.push(`读过的文件（${e.reads.length} 个）：${e.reads.slice(0, 20).join('、')}${e.reads.length > 20 ? ' 等' : ''}`);
  if (e.stat?.totalMs) lines.push(`调研用时 ${secs(e.stat.totalMs)}，${e.stat.workers > 1 ? `${e.stat.workers} 路并行，` : ''}工具调用 ${e.stat.toolCalls} 次。`);
  return lines.join('\n');
}

/** 用量。 */
export function fmtUsage(u) {
  const wan = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n));
  const hhmm = (iso) => local(iso).slice(11);
  // 子代理来查、来抽的那些，token 记在客户端那边，日志里是 0：这种只写次数，不写一串 0
  const blind = (g, n) => n > 0 && !g.prompt && !g.completion;
  const row = (name, g) => (blind(g, g.n) ? `${name} ${g.n} 次` : `${name} ${g.n} 次：读入 ${wan(g.prompt)} token（其中 ${wan(g.cached)} 命中缓存），写出 ${wan(g.completion)}${g.n ? `，平均每次读入 ${wan(Math.round(g.prompt / g.n))}` : ''}`);
  const lines = [`最近 ${u.hours} 小时的用量，从操作日志里算的：`];
  lines.push(row('普通调研', u.plain), row('详查', u.thorough));
  lines.push(blind(u.build, u.build.calls) ? `收录时抽事实 ${u.build.calls} 段` : `build 调用模型 ${u.build.calls} 次：读入 ${wan(u.build.prompt)} token，写出 ${wan(u.build.completion)}`);
  const m = u.match || { n: 0, prompt: 0, completion: 0 };
  if (m.n) lines.push(`判断相近问法 ${m.n} 次：读入 ${wan(m.prompt)} token，写出 ${wan(m.completion)}`);
  lines.push(`直接用词条 ${u.hits} 次，没有调用模型${u.errors ? `；调研失败 ${u.errors} 次，用量没有记下来` : ''}`);
  // Wiki 建起来之后有没有人看：页面和词条全文各被看了几次
  if (u.pages || u.opens) lines.push(`看页面 ${u.pages || 0} 次，看词条全文 ${u.opens || 0} 次`);
  const [tin, tout] = [u.plain.prompt + u.thorough.prompt + u.build.prompt + m.prompt, u.plain.completion + u.thorough.completion + u.build.completion + m.completion];
  const someBlind = blind(u.plain, u.plain.n) || blind(u.thorough, u.thorough.n) || blind(u.build, u.build.calls);
  if (tin || tout || !someBlind) lines.push(`合计读入 ${wan(tin)} token，写出 ${wan(tout)}`);
  if (someBlind) lines.push('只写了次数的那几项是子代理做的，它用了多少 token 记在客户端那边，这里没有数。');
  if (u.top.some((t) => t.prompt)) {
    lines.push('读入最多的几次调研：');
    for (const t of u.top) lines.push(`  [${t.id}] ${hhmm(t.time)} ${wan(t.prompt)}${t.thorough ? `（详查${t.workers > 1 ? `，${t.workers} 路` : ''}）` : ''}`);
  }
  if (u.guessed) lines.push(`其中 ${u.guessed} 次调研发生在开始记用量之前，用的是词条里存的最近一次的数，重查过的会算少。`);
  return lines.join('\n');
}

/** 巡检的结果。默认每一类只列前几条，all 时列全。 */
export function fmtPatrol(r, { all = false } = {}) {
  const cap = (list, n) => (all ? list : list.slice(0, n));
  const more = (list, n) => (!all && list.length > n ? [`  … 另有 ${list.length - n} 条，加 --all 列全`] : []);
  const E = r.entries;
  const lines = ['巡检结果。只是列出来，什么都没改。'];
  lines.push('', `词条 ${E.total} 条：引用对不上的 ${E.broken.length} 条，结论多半过时的 ${E.outdated.length} 条，被标记有误的 ${E.flagged.length} 条。${E.broken.length + E.outdated.length + E.flagged.length ? '这些下次有人问到会自动重查，不用处理。' : ''}`);
  for (const [list, n] of [[E.outdated, 8], [E.broken, 5], [E.flagged, 5]]) { for (const x of cap(list, n)) lines.push(`  [${x.id}] ${x.question}（${x.why}）`); lines.push(...more(list, n)); }
  const F = r.facts;
  lines.push('', `事实 ${F.total} 条，现在作数的 ${F.live} 条。`);
  if (F.dated.length) {
    lines.push(`其中 ${F.dated.length} 条是「当时的说法」，同一个页面上之后又收进了更新的事实。事实不会自己重查，请逐条看一眼：`, '已经不对的用 flag <编号> <原因> 标掉；核对过仍然成立的用 confirm <编号> 记一下，下次不再列；拿不准的让 searchwiki 子代理加 fresh 重新查，到原始数据里确认。');
    for (const d of cap(F.dated, 12)) {
      const f = d.fact;
      lines.push(`  ${f.id} 截至 ${f.when || String(f.time).slice(0, 10)}：${f.text}（${f.path}:${f.start}）`);
      lines.push(`      ${d.checked ? `${checkedDay({ checked: { time: d.checked } })} 核对过，那之后` : '之后'}同一页面（${f.pages.join('、')}）上又有 ${d.count} 条，最近的：`);
      for (const g of d.newer) lines.push(`      ${g.when || String(g.time).slice(0, 10)} ${g.text}（${g.path}:${g.start}）`);
    }
    lines.push(...more(F.dated, 12));
  } else lines.push('没有需要回头看的「当时的说法」。');
  if (F.confirmed) lines.push(`另有 ${F.confirmed} 条核对过仍然成立，那之后页面上没有新写下的事实，没有列出。`);
  const P = r.pages;
  lines.push('', `页面 ${P.total} 个。`);
  if (P.lonely.length) lines.push(`只有一条事实的 ${P.lonely.length} 个：${cap(P.lonely, 15).join('、')}${!all && P.lonely.length > 15 ? ' 等' : ''}。多的话把那一类页面的说明写紧，或者改成固定名单。`);
  if (P.alike.length) lines.push(`名字很像、可能是同一个东西的 ${P.alike.length} 对：${cap(P.alike, 10).map(([a, b]) => `${a} ≈ ${b}`).join('；')}${!all && P.alike.length > 10 ? ' 等' : ''}。`);
  if (r.unbuilt) lines.push('', `还有 ${r.unbuilt} 个文件的新内容没收进 Wiki，先让 searchwiki 子代理执行 build。`);
  return lines.join('\n');
}

export function fmtList(entries) {
  if (!entries.length) return 'Wiki 里还没有词条。';
  return [`共 ${entries.length} 条：`, ...entries.map((e) => `[${e.id}] ${local(e.updated)} ${e.question}（引用 ${e.claims.length} 条${e.flag ? '，已标记有误' : ''}）`)].join('\n');
}

export function fmtLint(rows) {
  if (!rows.length) return 'Wiki 里还没有词条。';
  const bad = rows.filter((r) => r.broken || r.flagged);
  const lines = [`核对了 ${rows.length} 条词条，${bad.length} 条有问题。`];
  for (const r of bad) lines.push(`[${r.id}] ${r.question}：${r.broken ? `${r.broken} 条引用已经对不上` : ''}${r.broken && r.flagged ? '，' : ''}${r.flagged ? '被标记有误' : ''}`);
  return lines.join('\n');
}
