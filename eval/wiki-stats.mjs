#!/usr/bin/env node
// 看一个已经 build 好的 Wiki 长什么样：收了多少文件、多少条事实、页面怎么分、碎不碎。不调用模型。
//   node eval/wiki-stats.mjs --home <Wiki 目录> [--files <只统计这些源文件，逗号隔开>] [--page <页面名>] [--sample <源文件>]
import fs from 'node:fs';
import { Facts, live } from '../lib/facts.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const facts = new Facts(arg('home'));
const only = arg('files') ? new Set(arg('files').split(',')) : null;
const sources = facts.sources().filter((r) => r.hash && (!only || only.has(r.path)));
const paths = new Set(sources.map((r) => r.path));
const all = facts.all().filter((f) => paths.has(f.path));
const pages = facts.pages(all);

const kb = sources.reduce((a, r) => a + Math.max(0, r.size), 0) / 1024;
console.log(`源文件 ${sources.length} 个，共 ${kb.toFixed(0)} KB；事实 ${all.length} 条（现在作数的 ${all.filter(live).length} 条），平均每个文件 ${(all.length / Math.max(1, sources.length)).toFixed(1)} 条，每 KB ${(all.length / Math.max(1, kb)).toFixed(1)} 条`);
const byType = {};
let single = 0;
for (const [name, list] of pages) { const t = name.split('/')[0]; byType[t] = (byType[t] || 0) + 1; if (list.length === 1) single++; }
console.log(`页面 ${pages.size} 个，其中只有 1 条事实的 ${single} 个。按类型：${Object.entries(byType).map(([t, n]) => `${t} ${n}`).join('，')}`);
const perFact = all.reduce((a, f) => a + f.pages.length, 0) / Math.max(1, all.length);
console.log(`每条事实平均标了 ${perFact.toFixed(2)} 个页面`);
const ranked = [...pages.entries()].sort((a, b) => b[1].length - a[1].length);
console.log(`\n页面（按事实条数）：\n${ranked.slice(0, Number(arg('top', '60'))).map(([p, l]) => `${p}(${l.length})`).join('  ')}`);
if (ranked.length > 60) console.log(`… 另有 ${ranked.length - 60} 个`);

if (arg('page')) {
  const list = pages.get(arg('page')) || [];
  console.log(`\n【${arg('page')}】${list.length} 条：`);
  for (const f of list) console.log(`  ${f.time.slice(5, 16).replace('T', ' ')} ${f.text}  ← ${f.path}:${f.start}${live(f) ? '' : '  [已过时]'}`);
}
if (arg('sample')) {
  const rec = sources.find((r) => r.path === arg('sample'));
  console.log(`\n${arg('sample')}（${rec ? (rec.size / 1024).toFixed(1) : '?'} KB）抽出的事实：`);
  for (const f of rec ? rec.facts : []) console.log(`  :${f.start} ${f.text}  → ${f.pages.join('、')}`);
}
if (arg('dump')) fs.writeFileSync(arg('dump'), JSON.stringify({ sources: sources.map((r) => ({ path: r.path, size: r.size, facts: r.facts.length })), pages: ranked.map(([p, l]) => [p, l.length]) }, null, 1));
