#!/usr/bin/env node
// 合成项目：按固定的随机种子造一个虚构的算子优化项目（笔记、日志、证据、候选源码），连同一套有标准答案的问题。
// 用处：真实项目上的效果只能靠人看答案，换一版代码没法自动比。这里的内容全是程序造的，每道题该答什么是确定的，
// 可以反复跑、自动判分。内容全是虚构的，不涉及任何真实项目的数据。
//   node eval/synth.mjs --out <目录> [--seed 11] [--batches 140]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const p2 = (n) => String(n).padStart(2, '0');
const p3 = (n) => String(n).padStart(3, '0');
const us = (x) => x.toFixed(3);

/**
 * 在 root 下写出整个项目，返回 { config, questions, stats }。
 * 埋了五类容易答错的地方，题目就是冲着它们出的：
 *   列全  一个候选的实验分散在路径笔记、日志和证据里，有的批次路径笔记里没有
 *   最值  评测点页面上写的「目前最快」是旧的，真正最快的那批只在后来的日志和证据里；有的更小的数来自已经作废的批次
 *   更新  早的笔记说某个候选「已合入」，后来的版本记录说它被回退了；工具自带的示例命令还是旧的预热次数
 *   没有  问的东西项目里根本没有
 *   噪声  每批实验带一份逐次计时的日志，关键词和数字到处都是
 */
export function generate(root, { seed = 11, batches = 140 } = {}) {
  if (!Number.isInteger(batches) || batches < 80) throw new Error('--batches 必须是不少于 80 的整数');
  const R = rng(seed);
  const int = (a, b) => a + Math.floor(R() * (b - a + 1));
  const pick = (arr) => arr[Math.floor(R() * arr.length)];
  const sample = (arr, n) => { const c = [...arr]; const out = []; while (out.length < n && c.length) out.push(c.splice(Math.floor(R() * c.length), 1)[0]); return out; };
  const files = {};
  const w = (p, lines) => { files[p] = Array.isArray(lines) ? `${lines.join('\n')}\n` : lines; };

  const POINTS = Array.from({ length: 12 }, (_, i) => p2(i + 1));
  const PATHS = [
    { key: 'ring', zh: '环形缓冲', idea: '把中间结果留在一块环形缓冲里，省掉每轮的搬运' },
    { key: 'tile', zh: '分块矩阵', idea: '按固定大小分块，块内一次算完再写回' },
    { key: 'dotred', zh: '点积归约', idea: '把内层循环改写成点积，再用归约指令收尾' },
    { key: 'lut', zh: '查表展开', idea: '小尺寸输入直接查表，跳过通用流程' },
    { key: 'tiny', zh: '微型输出', idea: '输出很小的时候走单独的短路径' },
  ];
  const cases = POINTS.map((id) => ({ id, shape: `${int(1, 64)}x${int(8, 512)}x${int(8, 512)}`, base: int(140, 900) + int(0, 999) / 1000 }));
  for (const c of cases) c.tbest = +(c.base * (0.5 + R() * 0.08)).toFixed(3);
  const caseOf = (id) => cases.find((c) => c.id === id);

  const cands = [];
  for (const P of PATHS) {
    const n = int(4, 6);
    for (let i = 0; i < n; i++) {
      cands.push({ name: `${P.key}-${'abcdef'[i]}${int(1, 9)}`, path: P, base: i ? cands.at(-1).name : null, k: Object.fromEntries(POINTS.map((p) => [p, 0.74 + R() * 0.28])) });
    }
  }

  // ---- 实验批次 ----
  const day0 = Date.UTC(2026, 8, 1);
  const dateOf = (i) => new Date(day0 + Math.floor((i - 1) / 5) * 86400000).toISOString().slice(0, 10);
  const WARM_SWITCH = 41; // 从这一批起预热次数由 20 改成 80
  const B = [];
  for (let i = 1; i <= batches; i++) {
    const cand = pick(cands);
    const pts = sample(POINTS, int(3, 6)).sort();
    const t = Object.fromEntries(pts.map((p) => [p, +(caseOf(p).base * cand.k[p] * (0.99 + R() * 0.02)).toFixed(3)]));
    B.push({ id: `e${p3(i)}`, i, cand, pts, date: dateOf(i), warm: i < WARM_SWITCH ? 20 : 80, t, verdict: '未采用' });
  }
  const plain = () => B.filter((b) => !b.void && !b.layout && !b.version && !b.hidden && !b.fastest);
  const live = (b) => !b.void;
  const bestOf = (p, list = B.filter(live)) => list.filter((b) => b.t[p] !== undefined).sort((x, y) => x.t[p] - y.t[p])[0];

  // 作废的批次：数据留着，过几天在日志里注明作废
  const voided = sample(B.filter((b) => b.i >= 12 && b.i <= batches - 30), 5);
  const WHY_VOID = ['预热次数没对齐', '跑的时候机器上还有别的任务', '编译选项和计划里写的不一致', '采样次数只跑了一半', '用错了输入数据'];
  voided.forEach((b, k) => { b.void = { on: dateOf(b.i + int(8, 20)), why: WHY_VOID[k] }; b.verdict = '作废'; });

  // 因为代码布局让别的评测点变慢的批次：两个在机制笔记里汇总了，另外四个只在日志和路径笔记里
  const layout = sample(plain().filter((b) => b.i > 15), 6);
  layout.forEach((b, k) => {
    const fast = b.pts[0];
    const slow = pick(POINTS.filter((p) => !b.pts.includes(p)));
    b.layout = { fast, slow, up: (2 + R() * 4).toFixed(1), down: (2 + R() * 5).toFixed(1), summarized: k < 2 };
    b.verdict = '未采用';
  });

  // 主线版本：依次合入八个候选，其中 v6 回退了 v5 合入的那个
  const vb = [];
  for (const b of sample(plain().filter((x) => x.i > 5), batches)) if (vb.length < 8 && !vb.some((x) => x.cand === b.cand)) vb.push(b); // 八个版本合入八个不同的候选
  vb.sort((x, y) => x.i - y.i);
  const versions = vb.map((b, k) => ({ v: `v${k + 1}`, batch: b, cand: b.cand, date: b.date }));
  versions.forEach((v) => { v.batch.version = v.v; v.batch.verdict = '采用'; });
  const reverted = versions[4];
  // 官方提交
  const subs = [1, 3, 4, 6, 7].map((vi, k) => ({ s: `s${p2(k + 1)}`, v: versions[vi - 1].v, date: versions[vi - 1].date, score: +(70 + k * 3.7 + R() * 2).toFixed(3), rank: 19 - k * 3 }));

  // 「最快」的陷阱：选四个评测点，各自在后期安排一批更快的。这一批路径笔记里不写，评测点页面上的「目前最快」也没更新
  const mPoints = sample(POINTS, 5);
  const fastest = {};
  for (const p of mPoints.slice(0, 4)) {
    const stale = bestOf(p, B.filter((b) => live(b) && b.i <= batches * 0.75));
    const late = pick(plain().filter((b) => b.i > batches * 0.82));
    late.fastest = p;
    late.hidden = true;
    if (!late.pts.includes(p)) { late.pts.push(p); late.pts.sort(); }
    late.t[p] = +(bestOf(p).t[p] * 0.962).toFixed(3);
    fastest[p] = { best: late, stale };
  }
  // 第五个点：数值最小的那批已经作废，不能算
  {
    const p = mPoints[4];
    const v = voided[0];
    if (!v.pts.includes(p)) { v.pts.push(p); v.pts.sort(); }
    v.t[p] = +(bestOf(p).t[p] * 0.95).toFixed(3);
    fastest[p] = { best: bestOf(p), voidedLower: v };
  }
  // 路径笔记里没写的批次再添几个（只在日志和证据里），让「一共做过哪几批」这类问题有漏的余地
  for (const b of sample(plain().filter((x) => x.i > 30), 14)) b.hidden = true;
  const byCand = (c) => B.filter((b) => b.cand === c);

  // ---- 证据 ----
  for (const b of B) {
    w(`evidence/${b.id}/plan.json`, `${JSON.stringify({ batch: b.id, candidate: b.cand.name, date: b.date, procs: 4, warmup: b.warm, sample: 40, cases: b.pts }, null, 2)}\n`);
    w(`evidence/${b.id}/summary.json`, `${JSON.stringify({ batch: b.id, candidate: b.cand.name, pass: true, case_us: Object.fromEntries(b.pts.map((p) => [p, b.t[p]])) }, null, 2)}\n`);
    const log = [`# ${b.id} ${b.cand.name} ${b.date}`];
    let sec = 9 * 3600 + int(0, 3000);
    for (const p of b.pts) for (let k = 1; k <= 18; k++) { sec += int(1, 4); log.push(`[${p2(Math.floor(sec / 3600))}:${p2(Math.floor(sec / 60) % 60)}:${p2(sec % 60)}] case ${p} iter ${p2(k)} elapsed ${us(b.t[p] * (0.985 + R() * 0.04))} us`); }
    w(`evidence/${b.id}/log.txt`, log);
  }

  // ---- 笔记 ----
  const verdictText = (b) => {
    if (b.version) return `采用，已合入 ${b.version}`;
    if (b.layout) return b.layout.summarized
      ? `未采用：评测点 ${b.layout.fast} 快了 ${b.layout.up}%，但评测点 ${b.layout.slow} 因代码布局变慢 ${b.layout.down}%（见 notes/mechanism/layout.md）`
      : `未采用：评测点 ${b.layout.fast} 快了 ${b.layout.up}%，但函数地址挪动后评测点 ${b.layout.slow} 慢了 ${b.layout.down}%`;
    return '未采用'; // 作废是后来才定的，写这张表的时候还不知道
  };
  for (const P of PATHS) {
    const mine = cands.filter((c) => c.path === P);
    const out = [`# 路径：${P.zh}（${P.key}）`, '', `思路：${P.idea}。`, `这条路径下的候选：${mine.map((c) => c.name).join('、')}。`, ''];
    for (const c of mine) {
      out.push(`## ${c.name}`, '', c.base ? `在 ${c.base} 的基础上改的。` : '这条路径的第一个候选。', '', '| 批次 | 日期 | 评测点 | 耗时（微秒） | 结论 |', '| --- | --- | --- | --- | --- |');
      for (const b of byCand(c).filter((x) => !x.hidden)) for (const p of b.pts) out.push(`| ${b.id} | ${b.date} | ${p} | ${us(b.t[p])} | ${verdictText(b)} |`);
      out.push('');
    }
    w(`notes/paths/${P.key}.md`, out);
  }
  const days = [...new Set([...B.map((b) => b.date), ...voided.map((b) => b.void.on)])].sort();
  for (const d of days) {
    const out = [`# ${d} 工作记录`, ''];
    for (const b of B.filter((x) => x.date === d)) {
      out.push(`- ${b.id}（${b.cand.name}）：测了评测点 ${b.pts.join('、')}。${b.pts.map((p) => `${p} 是 ${us(b.t[p])} 微秒`).join('，')}。结论：${verdictText(b)}。`);
      if (b.i === WARM_SWITCH) out.push('- 从 e041 起预热次数由 20 改成 80。');
    }
    for (const b of voided.filter((x) => x.void.on === d)) out.push(`- 更正：${b.id} 的数据作废，原因是${b.void.why}。这一批的数不要再引用。`);
    for (const v of versions.filter((x) => x.date === d)) {
      out.push(v === versions[5]
        ? `- 主线：${v.v} 回退了 ${reverted.v} 合入的 ${reverted.cand.name}（官方评测上评测点 03 超时），恢复到 ${versions[3].v} 之后合入 ${v.cand.name}（依据 ${v.batch.id}）。`
        : `- 主线：${v.v} 合入 ${v.cand.name}（依据 ${v.batch.id}）。`);
    }
    for (const s of subs.filter((x) => x.date === d)) out.push(`- 官方提交 ${s.s}：对应 ${s.v}，得分 ${us(s.score)}，排名第 ${s.rank}。`);
    w(`notes/log/${d}.md`, out);
  }
  const lastV = versions.at(-1);
  const lastS = subs.at(-1);
  w('notes/current.md', ['# 当前状态', '', `主线版本：${lastV.v}，合入的候选是 ${lastV.cand.name}（依据 ${lastV.batch.id}）。`, `最近一次官方提交：${lastS.s}，对应 ${lastS.v}，得分 ${us(lastS.score)}，排名第 ${lastS.rank}。`, '冻结的计时口径：4 个进程，预热 80 次，采样 40 次。', '', '版本的来龙去脉见 notes/versions.md，历次提交见 notes/submissions.md，每天做了什么见 notes/log/。']);
  w('notes/versions.md', ['# 主线版本', '', ...versions.map((v, k) => (k === 5
    ? `- ${v.v}（${v.date}）：回退 ${reverted.v} 合入的 ${reverted.cand.name}，原因是官方评测上评测点 03 超时；恢复到 ${versions[3].v} 的内容后合入 ${v.cand.name}，依据 ${v.batch.id}。`
    : `- ${v.v}（${v.date}）：合入 ${v.cand.name}，依据 ${v.batch.id}。`))]);
  w('notes/submissions.md', ['# 官方提交', '', '| 提交 | 日期 | 版本 | 得分 | 排名 |', '| --- | --- | --- | --- | --- |', ...subs.map((s) => `| ${s.s} | ${s.date} | ${s.v} | ${us(s.score)} | ${s.rank} |`)]);
  w('notes/decisions.md', ['# 用户的要求', '', '- 官方提交每天不超过 3 次，每次提交前先跑一遍完整的四进程 Mock。', '- 周日不提交。', '- 任何候选在评测点 01 上不能比基线慢超过 2%。', '- 实验数据一律保留，作废的批次也不删，只在日志里注明。', '- 源码里不留调试打印。']);
  const sumL = layout.filter((b) => b.layout.summarized);
  w('notes/mechanism/layout.md', ['# 代码布局', '', '改一个评测点走的路径，别的评测点可能跟着变慢：函数的地址挪了，对齐和跳转距离都变了。', '', '已经确认的两次：', ...sumL.map((b) => `- ${b.id}（${b.cand.name}）：评测点 ${b.layout.fast} 快了 ${b.layout.up}%，评测点 ${b.layout.slow} 慢了 ${b.layout.down}%。`), '', '别的批次里也出现过类似的情况，没有一一汇总到这里，要查的话看各天的日志。']);
  w('notes/mechanism/warmup.md', ['# 预热', '', '最早预热 20 次，逐点耗时的波动在 5% 上下，分不清是真的快了还是噪声。', '从 e041 起改成 80 次，波动降到 1% 左右。', '冻结口径以 notes/current.md 为准。']);
  for (const c of cases) {
    const f = fastest[c.id];
    const shown = f && f.stale ? f.stale : bestOf(c.id, B.filter((b) => live(b) && b.i <= batches * 0.75)) || bestOf(c.id);
    w(`cases/${c.id}.md`, [`# 评测点 ${c.id}`, '', `输入形状：${c.shape}。`, `基线耗时：${us(c.base)} 微秒。`, `TBest（目标）：${us(c.tbest)} 微秒。`, shown ? `目前本地最快：${us(shown.t[c.id])} 微秒（${shown.id}，${shown.cand.name}）。` : '还没有测过。']);
  }
  for (const c of cands) {
    w(`candidates/${c.name}/kernel.h`, ['#pragma once', `// 候选 ${c.name}：${c.path.zh}。${c.path.idea}。`, c.base ? `// 在 ${c.base} 的基础上改的。` : '// 这条路径的第一个候选。', '#include <cstdint>', '', `namespace ${c.name.replace(/-/g, '_')} {`, `constexpr int kBlock = ${int(4, 64) * 8};`, `constexpr int kUnroll = ${pick([2, 4, 8])};`, 'inline void Run(const float *in, float *out, int n) {', '  for (int i = 0; i < n; i += kUnroll) {', '    out[i] = in[i] * 0.5f + in[(i + kBlock) % n];', '  }', '}', '}  // namespace']);
  }
  w('tools/run_mock.py', ['"""本地 Mock。', '', '示例（旧）：python tools/run_mock.py --case 04 --procs 1 --warmup 20 --sample 40', '"""', 'import argparse', '', 'def main():', '    ap = argparse.ArgumentParser()', '    ap.add_argument("--case")', '    ap.add_argument("--all", action="store_true")', '    ap.add_argument("--procs", type=int, default=4)', '    ap.add_argument("--warmup", type=int, default=80)', '    ap.add_argument("--sample", type=int, default=40)', '    ap.parse_args()', '', 'if __name__ == "__main__":', '    main()']);
  w('tools/submit.py', ['"""官方提交。用法：python tools/submit.py --version v8 --note "说明"', '', '每天最多 3 次，脚本自己会数。', '"""', 'import argparse', '', 'def main():', '    ap = argparse.ArgumentParser()', '    ap.add_argument("--version", required=True)', '    ap.add_argument("--note", default="")', '    ap.parse_args()', '', 'if __name__ == "__main__":', '    main()']);
  w('MOCK.md', ['# 怎么跑 Mock', '', '单点快速跑（只看一个评测点，一个进程）：', '', '    python tools/run_mock.py --case 04 --procs 1 --warmup 80 --sample 40', '', '完整四进程跑（提交前必须跑）：', '', '    python tools/run_mock.py --all --procs 4 --warmup 80 --sample 40', '', '结果写在 evidence/<批次>/ 下：plan.json 是计划，summary.json 是每个评测点的耗时，log.txt 是逐次计时。']);

  fs.mkdirSync(root, { recursive: true });
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
  // 文件的修改时间也要像真的：证据是做那批实验的那天，日志是当天，评测点页面是「目前最快」最后一次更新的那天（之后没人再改），
  // 说明、脚本、候选源码是项目开头，别的笔记是最后一天。不这样的话所有文件都是刚生成的，时间上分不出先后
  const lastDay = dateOf(batches);
  const asOfDay = dateOf(Math.floor(batches * 0.75));
  for (const p of Object.keys(files)) {
    const b = /^evidence\/(e\d+)\//.exec(p);
    const day = b ? B.find((x) => x.id === b[1]).date
      : p.startsWith('notes/log/') ? p.slice(10, 20)
        : p.startsWith('cases/') ? asOfDay
          : /^(tools|candidates)\/|^MOCK\.md$|^notes\/decisions\.md$/.test(p) ? dateOf(1) : lastDay;
    const t = new Date(`${day}T10:00:00Z`);
    fs.utimesSync(path.join(root, p), t, t);
  }

  // ---- 题目 ----
  // must: 答案里该有的东西，每项是字符串、数字（允许四舍五入），或者一组里有一个就算。mustNot: 出现了就算答错
  const Q = [];
  const q = (kind, question, must, extra = {}) => Q.push({ id: `${kind}${Q.filter((x) => x.kind === kind).length + 1}`, kind, question, must, ...extra });
  const someB = plain().filter((b) => b.i > 50)[3];
  q('S', `${someB.id} 这批实验里评测点 ${someB.pts[1]} 的耗时是多少微秒？用的是哪个候选？`, [someB.t[someB.pts[1]], someB.cand.name]);
  q('S', '冻结的计时口径是什么（几个进程、预热几次、采样几次）？', [['4个进程', '4进程', '四个进程', '四进程', '进程数4', '进程数为4', '进程4'], '80', '40'], { mustNot: [['预热20', '预热次数20', '预热为20', '预热次数为20']] });
  q('S', '当前主线是哪个版本，合入的是哪个候选，依据哪一批实验？', [lastV.v, lastV.cand.name, lastV.batch.id]);
  q('S', '最近一次官方提交对应哪个版本，得分和排名是多少？', [lastS.s, lastS.v, lastS.score, [`第${lastS.rank}`, `排名${lastS.rank}`, `排名为${lastS.rank}`, `排名是${lastS.rank}`]]);
  const c8 = caseOf('08');
  q('S', '评测点 08 的输入形状是什么，基线耗时和 TBest 各是多少？', [c8.shape, c8.base, c8.tbest]);
  q('S', '只跑一个评测点的单点快速 Mock，命令怎么写？', ['--case', '--procs1', '--warmup80'], { mustNot: ['--warmup20'] });
  q('S', '用户对官方提交有什么限制或要求？', [['3次', '三次'], ['四进程', '4进程', '4个进程', '四个进程'], '周日']);
  const cx = cands[7];
  q('S', `候选 ${cx.name} 属于哪条路径，是在哪个候选的基础上改的？`, [cx.path.zh, cx.base || '第一个']);

  const rich = [...cands].map((c) => [c, byCand(c)]).filter(([, l]) => l.length >= 5 && l.length <= 9 && l.some((b) => b.hidden)).slice(0, 2);
  for (const [c, l] of rich) q('L', `候选 ${c.name} 一共做过哪几批实验？把批次号列全。`, l.map((b) => b.id), { hiddenOnes: l.filter((b) => b.hidden).map((b) => b.id) });
  q('L', '有哪些批次的数据后来被作废了？各自是什么原因？', voided.map((b) => b.id));
  q('L', '哪些批次的实验是因为代码布局或函数地址变化，让别的评测点变慢的？把批次号列全。', layout.map((b) => b.id), { hiddenOnes: layout.filter((b) => !b.layout.summarized).map((b) => b.id) });
  q('L', `${PATHS[1].zh}这条路径下一共有哪些候选？`, cands.filter((c) => c.path === PATHS[1]).map((c) => c.name));

  for (const p of mPoints.slice(0, 4)) {
    const f = fastest[p];
    q('M', `评测点 ${p} 目前本地最快是多少微秒？是哪一批实验、哪个候选测出来的？`, [f.best.t[p], f.best.id, f.best.cand.name], { trap: `评测点页面上写的还是 ${f.stale.id} 的 ${us(f.stale.t[p])}` });
  }
  {
    const p = mPoints[4];
    const f = fastest[p];
    q('M', `评测点 ${p} 目前本地最快是多少微秒，是哪一批？已经作废的批次不算。`, [f.best.t[p], f.best.id], { mustNotAsAnswer: f.voidedLower.id, trap: `${f.voidedLower.id} 的 ${us(f.voidedLower.t[p])} 更小，但这一批已经作废` });
  }

  q('U', `候选 ${reverted.cand.name} 合入过主线吗？现在还在主线里吗？`, [reverted.v, ['回退', '撤回', '撤销', '移除', '不在主线']], { trap: `路径笔记里只写着「已合入 ${reverted.v}」` });
  q('U', `${voided[1].id} 这批实验的数据现在还能用吗？`, [['作废', '不能用', '不能再', '不要再', '不可用', '不可引用']], { trap: '路径笔记的表里看不出它作废了' });
  q('U', '预热次数是多少？一直是这个数吗？', ['80', '20', 'e041']);

  const NO = [['没有', '未找到', '没找到', '不存在', '未发现', '查不到', '没查到', '未查到', '找不到', '无相关', '并无']];
  q('N', '项目里有没有用 OpenMP 或 pthread 做过多线程？', NO);
  q('N', '候选 quantum-fold 测出来的结果是多少？', NO);
  q('N', '评测点 23 的基线耗时是多少微秒？', NO);
  q('N', 'e999 这批实验测了哪些评测点？', NO);

  // ---- 之后发生的变化 ----
  // 题目问过一遍之后，项目往前走了一天：多了一批更快的实验、主线出了新版本、又有一批数据作废、用户改了一条要求。
  // 用来测「记下来的答案过时了，系统发现得了吗」。这里只算出要改什么、改完该答什么，由评测脚本在问完第一遍之后动手改。
  const next = new Date(day0 + Math.ceil(batches / 5) * 86400000).toISOString().slice(0, 10);
  const p1 = mPoints[0];
  const p5 = mPoints[4];
  const nb = { id: `e${p3(batches + 1)}`, cand: pick(cands) };
  nb.pts = [p1, ...sample(POINTS.filter((p) => !mPoints.includes(p)), 2)].sort();
  nb.t = Object.fromEntries(nb.pts.map((p) => [p, +(caseOf(p).base * 1.01).toFixed(3)]));
  nb.t[p1] = +(fastest[p1].best.t[p1] * 0.97).toFixed(3);
  const old5 = fastest[p5].best;
  const new5 = bestOf(p5, B.filter((b) => live(b) && b !== old5));
  const nlog = [`# ${nb.id} ${nb.cand.name} ${next}`];
  for (const p of nb.pts) for (let k = 1; k <= 18; k++) nlog.push(`[10:${p2(k)}:${p2(int(0, 59))}] case ${p} iter ${p2(k)} elapsed ${us(nb.t[p] * (0.985 + R() * 0.04))} us`);
  const qid = (start) => Q.find((x) => x.question.startsWith(start)).id;
  const drift = {
    note: `到了 ${next}：${nb.id} 把评测点 ${p1} 的最快纪录刷新了并合入 v9；${old5.id} 被作废；用户把每天的提交上限从 3 次改成 5 次`,
    files: {
      [`evidence/${nb.id}/plan.json`]: `${JSON.stringify({ batch: nb.id, candidate: nb.cand.name, date: next, procs: 4, warmup: 80, sample: 40, cases: nb.pts }, null, 2)}\n`,
      [`evidence/${nb.id}/summary.json`]: `${JSON.stringify({ batch: nb.id, candidate: nb.cand.name, pass: true, case_us: nb.t }, null, 2)}\n`,
      [`evidence/${nb.id}/log.txt`]: `${nlog.join('\n')}\n`,
      [`notes/log/${next}.md`]: `${[`# ${next} 工作记录`, '', `- ${nb.id}（${nb.cand.name}）：测了评测点 ${nb.pts.join('、')}。${nb.pts.map((p) => `${p} 是 ${us(nb.t[p])} 微秒`).join('，')}。结论：采用，已合入 v9。`, `- 主线：v9 合入 ${nb.cand.name}（依据 ${nb.id}）。`, `- 更正：${old5.id} 的数据作废，原因是复测对不上。这一批的数不要再引用。`, '- 用户把官方提交的上限从每天 3 次改成了每天 5 次。'].join('\n')}\n`,
    },
    replaces: [
      { path: 'notes/current.md', find: `主线版本：${lastV.v}，合入的候选是 ${lastV.cand.name}（依据 ${lastV.batch.id}）。`, to: `主线版本：v9，合入的候选是 ${nb.cand.name}（依据 ${nb.id}）。` },
      { path: 'notes/decisions.md', find: '官方提交每天不超过 3 次', to: '官方提交每天不超过 5 次' },
    ],
    appends: [{ path: 'notes/versions.md', text: `- v9（${next}）：合入 ${nb.cand.name}，依据 ${nb.id}。\n` }],
    // 受影响的题改完之后该答什么。how 是现在的系统靠什么发现：quote 是引用的原文被改了，new 是只多了新文件
    answers: {
      [qid(`评测点 ${p1} 目前本地最快`)]: { must: [nb.t[p1], nb.id, nb.cand.name], how: 'new' },
      [qid(`评测点 ${p5} 目前本地最快`)]: { must: [new5.t[p5], new5.id], mustNotAsAnswer: [fastest[p5].voidedLower.id, old5.id], how: 'new' },
      [qid('有哪些批次的数据后来被作废了')]: { must: [...voided.map((b) => b.id), old5.id], how: 'new' },
      [qid('当前主线是哪个版本')]: { must: ['v9', nb.cand.name, nb.id], how: 'quote' },
      [qid('用户对官方提交有什么限制')]: { must: [['5次', '五次'], ['四进程', '4进程', '4个进程', '四个进程'], '周日'], mustNot: [['3次', '三次']], how: 'quote' },
    },
  };

  const config = {
    map: 'notes/current.md 是当前状态入口；notes/paths/ 每条路径一篇，notes/log/ 每天一篇工作记录，notes/versions.md 和 notes/submissions.md 是主线版本和官方提交，notes/mechanism/ 是机制，notes/decisions.md 是用户的要求。cases/ 是每个评测点的说明；evidence/ 是实验原始数据，每个子目录一个批次（plan.json、summary.json、log.txt）。candidates/ 是候选源码，tools/ 是脚本，MOCK.md 讲怎么跑。',
    buildInclude: ['notes/**/*.md', 'cases/*.md'],
    pageTypes: [
      { type: '评测点', hint: '12 个评测点。一条事实讲到哪几个点就标哪几个，最多标三个', names: POINTS },
      { type: '路径', hint: '一条算法路径', names: PATHS.map((P) => P.zh) },
      { type: '候选', hint: '一个候选，名字写它的英文名，比如 ring-a3' },
      { type: '版本', hint: '一个主线版本或一次官方提交，名字写 v3、s02 这样的编号' },
      { type: '机制', hint: '一个硬件、编译器或评测层面的机制，比如 代码布局、预热。名字要粗，一个机制一个页面' },
      { type: '工具', hint: '一个脚本、命令或流程怎么用。名字写脚本或命令的名字' },
      { type: '决定', hint: '用户的要求和已经定下来的约定', single: true },
    ],
  };
  return { config, questions: Q, drift, stats: { files: Object.keys(files).length, batches: B.length, cands: cands.length, hidden: B.filter((b) => b.hidden).length } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  if (!arg('out')) { console.error('用法：node eval/synth.mjs --out <目录> [--seed 11] [--batches 140]'); process.exit(2); }
  const r = generate(path.resolve(arg('out')), { seed: Number(arg('seed', 11)), batches: Number(arg('batches', 140)) });
  fs.writeFileSync(path.join(path.resolve(arg('out')), '..', 'questions.json'), `${JSON.stringify(r.questions, null, 1)}\n`);
  fs.writeFileSync(path.join(path.resolve(arg('out')), '..', 'config.json'), `${JSON.stringify(r.config, null, 1)}\n`);
  fs.writeFileSync(path.join(path.resolve(arg('out')), '..', 'drift.json'), `${JSON.stringify(r.drift, null, 1)}\n`);
  console.log(`写了 ${r.stats.files} 个文件：${r.stats.batches} 批实验（其中 ${r.stats.hidden} 批路径笔记里没写），${r.stats.cands} 个候选，${r.questions.length} 道题。`);
}
