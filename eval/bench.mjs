#!/usr/bin/env node
// 在合成项目上跑一遍有标准答案的题目，自动判分。
// 需要通过环境变量配置 OpenAI 兼容模型端点（SW_LLM_URL、SW_LLM_MODEL，及可选的 SW_LLM_KEY）。
//   node eval/synth.mjs --out <目录>/project            先造项目（同时写出 questions.json 和 config.json）
//   node eval/bench.mjs --dir <目录> --run <名字> [--repeat 4] [--thorough] [--cfg <JSON>] [--kinds S,L] [--build] [--wiki <建好的 Wiki 目录>] [--again] [--drift]
// 每一遍用自己的 Wiki 目录（<目录>/runs/<名字>/r<第几遍>），互不影响。--build 先把笔记收进 Wiki 再问；
// --wiki 借用别的 run 已经建好的事实。--again 把同样的问题再问一遍，看词条命中。
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '../lib/engine.mjs';
import { SwError } from '../lib/scope.mjs';
import { fmtSearch } from '../lib/format.mjs';
import { createOpenAIChat } from './openai-chat.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(`--${n}`);
const DIR = arg('dir') && path.resolve(arg('dir'));
const RUN = arg('run');
if (!DIR || !RUN) { console.error('用法：node eval/bench.mjs --dir <目录> --run <名字> [--repeat <遍数>] [--thorough] [--cfg <JSON>] [--kinds S,L,M,U,N] [--build] [--wiki <目录>] [--again] [--drift]'); process.exit(2); }
let chat;
try { chat = createOpenAIChat(); } catch (e) { console.error(e instanceof SwError ? e.message : String(e.message || e)); process.exit(2); }
// --drift：问完第一遍之后让项目往前走一天（多了更快的一批、出了新版本、又有一批作废、用户改了一条要求），再把同样的问题问一遍，
// 看记下来的旧答案会不会被当成新的给出来。要改项目里的文件，所以这种跑法先把项目复制一份到自己的目录里
const DRIFT = has('drift') ? JSON.parse(fs.readFileSync(path.join(DIR, 'drift.json'), 'utf8')) : null;
const ROOT = DRIFT ? path.join(DIR, 'runs', RUN, 'project') : path.join(DIR, 'project');
if (DRIFT) { fs.rmSync(ROOT, { recursive: true, force: true }); fs.cpSync(path.join(DIR, 'project'), ROOT, { recursive: true, preserveTimestamps: true }); }
const REPEAT = Math.max(1, Number(arg('repeat', 1)));
const questions = JSON.parse(fs.readFileSync(path.join(DIR, 'questions.json'), 'utf8')).filter((q) => !arg('kinds') || arg('kinds').split(',').includes(q.kind));
const cfg = { ...JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')), ...JSON.parse(arg('cfg', '{}')) };
const homes = Array.from({ length: REPEAT }, (_, k) => path.join(DIR, 'runs', RUN, `r${k + 1}`));
const copyFacts = (from, to) => { for (const d of ['sources', 'marks']) fs.cpSync(path.join(from, d), path.join(to, d), { recursive: true }); };
for (const h of homes) { fs.mkdirSync(h, { recursive: true }); if (arg('wiki')) copyFacts(path.resolve(arg('wiki')), h); }
const engines = homes.map((home) => new Engine({ root: ROOT, home, chat, cfg }));

// ---- 判分 ----
const norm = (s) => String(s).normalize('NFKC').toLowerCase().replace(/[\s`*「」"'“”]+/g, '');
const nums = (s) => (String(s).match(/\d+(?:\.\d+)?/g) || []).map(Number);
/** want 是字符串、数字（允许四舍五入到一位小数），或者一组里中一个就算。 */
function found(text, want) {
  if (Array.isArray(want)) return want.some((w) => found(text, w));
  if (typeof want === 'number') return nums(text).some((x) => Math.abs(x - want) <= 0.051);
  return norm(text).includes(norm(want));
}
function grade(q, entry) {
  const answer = entry?.answer || '';
  const shown = `${answer}\n${(entry?.claims || []).map((c) => c.text).join('\n')}`; // 提问的人实际看到的：结论和每条出处的一句话
  const inA = q.must.filter((m) => found(answer, m)).length;
  const inS = q.must.filter((m) => found(shown, m)).length;
  // 答错：该有的没答全，同时出现了不该当答案的东西（旧的数、作废的批次）。答全了又顺带提一句旧的不算错
  const wrong = inA < q.must.length && [...(q.mustNot || []), ...(q.mustNotAsAnswer ? [q.mustNotAsAnswer] : [])].some((m) => found(answer, m));
  const hidden = q.hiddenOnes ? q.hiddenOnes.filter((m) => found(shown, m)).length : undefined;
  return { recallA: inA / q.must.length, recallS: inS / q.must.length, full: inS === q.must.length ? 1 : 0, wrong, hidden, missed: q.must.filter((m) => !found(shown, m)).map((m) => (Array.isArray(m) ? m[0] : m)) };
}

const rows = [];
async function ask(eng, q, rep, pass) {
  let r;
  try { r = await eng.search(q.question, { thorough: has('thorough') }); } catch (e) { r = { source: 'error', error: e.message, ms: 0 }; }
  const e = r.entry;
  const g = grade(q, e);
  // 项目变了之后答案该变的题：直接拿旧词条答的不可能知道后来的事。旧答案里顺带提到了新答案里的数（「页面上写的 393.2 已经被超过」）不算答对
  if (q.affected && (r.source === 'hit' || r.source === 'near')) g.full = 0;
  const row = { rep, pass, id: q.id, kind: q.kind, q: q.question, source: r.source, sec: +(r.ms / 1000).toFixed(1), ...g, error: r.error, claims: e?.claims.length ?? 0, dropped: (e?.dropped || []).map((d) => d.status), unsupported: e?.unsupported || [], rounds: e?.stat?.rounds, toolCalls: e?.stat?.toolCalls, prompt: e?.stat?.prompt || 0, completion: e?.stat?.completion || 0, outChars: fmtSearch(r).length, answer: e?.answer, gaps: e?.gaps, trap: q.trap, wikiFacts: e?.wiki?.facts, direct: e?.stat?.direct || undefined, workers: e?.stat?.workers, affected: q.affected || undefined, how: q.how, warned: !!(r.news?.length || r.touched?.length || r.wikiNews?.length) };
  rows.push(row);
  const mark = row.error ? '出错' : row.wrong ? '答错' : row.recallS === 1 ? (row.recallA === 1 ? '全对' : '出处里有') : `漏 ${row.missed.join(' ')}`;
  console.log(`${REPEAT > 1 ? `#${rep} ` : ''}${q.id.padEnd(3)} ${row.source.padEnd(9)} ${String(row.sec).padStart(5)} 秒  ${String(row.claims).padStart(2)} 条出处  ${mark}${row.hidden !== undefined ? `（不好找的 ${row.hidden}/${q.hiddenOnes.length}）` : ''}${row.dropped.length ? `  剔除 ${row.dropped.join(',')}` : ''}${row.unsupported.length ? `  无出处数字 ${row.unsupported.join(' ')}` : ''}${row.error ? `  ${row.error}` : ''}`);
  if (has('verbose') || ((row.wrong || row.recallS < 1) && !has('quiet'))) console.log(`      问：${q.question}\n      答：${String(row.answer || '').replace(/\n/g, ' ').slice(0, 400)}${row.gaps ? `\n      没查清：${row.gaps.slice(0, 200)}` : ''}${q.trap ? `\n      （埋的坑：${q.trap}）` : ''}`);
}
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
}

const T0 = Date.now();
if (has('build')) {
  const eng = engines[0];
  for (let round = 0; round < 50; round++) {
    const r = await eng.build({ limit: 24 });
    console.log(`build：收了 ${r.files} 个文件，新增 ${r.added} 条事实，取代 ${r.replaced} 条，剔除 ${r.dropped.length} 条，没收成 ${r.errors.length} 个，剩 ${r.remaining} 个，${(r.ms / 1000).toFixed(0)} 秒，读入 ${r.prompt} 写出 ${r.completion} token`);
    if (!r.remaining || (!r.files && !r.skipped.length)) break;
  }
  console.log(`build：现在有 ${eng.facts.all().length} 条事实，${eng.pages().length} 个页面`);
  for (const h of homes.slice(1)) copyFacts(homes[0], h);
}
const jobs = engines.flatMap((eng, k) => questions.map((q) => [eng, q, k + 1]));
const conc = Number(arg('concurrency', 8));
await pool(jobs, conc, ([eng, q, rep]) => ask(eng, q, rep, 1));
if (has('again')) await pool(jobs, conc, ([eng, q, rep]) => ask(eng, q, rep, 2));
if (DRIFT) {
  for (const [p, c] of Object.entries(DRIFT.files)) { fs.mkdirSync(path.dirname(path.join(ROOT, p)), { recursive: true }); fs.writeFileSync(path.join(ROOT, p), c); }
  for (const r of DRIFT.replaces) { const f = path.join(ROOT, r.path); const s = fs.readFileSync(f, 'utf8'); if (!s.includes(r.find)) throw new Error(`要改的那句话在 ${r.path} 里没找到`); fs.writeFileSync(f, s.replace(r.find, () => r.to)); }
  for (const a of DRIFT.appends) fs.appendFileSync(path.join(ROOT, a.path), a.text);
  console.log(`\n----- 项目变了：${DRIFT.note} -----`);
  const after = (q) => (DRIFT.answers[q.id] ? { ...q, mustNot: undefined, mustNotAsAnswer: undefined, ...DRIFT.answers[q.id], affected: true } : q);
  await pool(jobs, conc, ([eng, q, rep]) => ask(eng, after(q), rep, 3));
}

const sum = (rs, k) => rs.reduce((a, r) => a + (r[k] || 0), 0);
const pct = (x) => (100 * x).toFixed(0).padStart(3);
const line = (name, rs) => `${name.padEnd(4)} ${String(rs.length).padStart(3)} 次  全答对 ${pct(sum(rs, 'full') / rs.length)}%  要点答到 ${pct(sum(rs, 'recallS') / rs.length)}%（只看结论 ${pct(sum(rs, 'recallA') / rs.length)}%）  答错 ${rs.filter((r) => r.wrong).length}  出错 ${rs.filter((r) => r.error).length}  平均 ${(sum(rs, 'sec') / rs.length).toFixed(1).padStart(4)} 秒  弱模型读入 ${Math.round(sum(rs, 'prompt') / rs.length)} token  返回 ${Math.round(sum(rs, 'outChars') / rs.length)} 字`;
for (const pass of [...new Set(rows.map((r) => r.pass))]) {
  const rs = rows.filter((r) => r.pass === pass);
  console.log(`\n===== ${RUN}${REPEAT > 1 ? `（每题 ${REPEAT} 遍）` : ''}${pass === 2 ? '（再问一遍）' : pass === 3 ? '（项目变了之后再问）' : ''} =====`);
  if (pass === 3) {
    // 答案该变的那几道题：答成新的、给了旧答案但提醒了、给了旧答案而且没有任何提醒
    const hit = rs.filter((r) => r.affected);
    const stale = hit.filter((r) => !r.full);
    console.log(`答案该变的题 ${hit.length} 次：答成新的 ${hit.length - stale.length}，还是旧答案但有提醒 ${stale.filter((r) => r.warned).length}，还是旧答案而且没有提醒 ${stale.filter((r) => !r.warned).length}`);
    for (const how of ['quote', 'new']) { const l = hit.filter((r) => r.how === how); if (l.length) console.log(`  ${how === 'quote' ? '引用的原文被改了' : '只是多了新文件  '}：${l.length} 次里答成新的 ${l.filter((r) => r.full).length}，重新调研的 ${l.filter((r) => r.source !== 'hit' && r.source !== 'near').length}，平均 ${(sum(l, 'sec') / l.length).toFixed(1)} 秒`); }
    const same = rs.filter((r) => !r.affected);
    console.log(`答案不该变的题 ${same.length} 次：仍然全对 ${same.filter((r) => r.full).length}，直接用词条的 ${same.filter((r) => r.source === 'hit').length}，平均 ${(sum(same, 'sec') / same.length).toFixed(1)} 秒`);
    continue;
  }
  for (const k of [...new Set(questions.map((q) => q.kind))]) console.log(line(k, rs.filter((r) => r.kind === k)));
  console.log(line('合计', rs));
  const hid = rs.filter((r) => r.hidden !== undefined);
  if (hid.length) console.log(`不好找的那几条（路径笔记或汇总里没写的）：找到 ${sum(hid, 'hidden')} / ${REPEAT * questions.filter((q) => q.hiddenOnes).reduce((a, q) => a + q.hiddenOnes.length, 0)}`);
  const shaky = questions.map((q) => [q, rs.filter((r) => r.id === q.id)]).filter(([, l]) => l.some((r) => !r.full));
  if (shaky.length) console.log(`没有每遍都答对的题：${shaky.map(([q, l]) => `${q.id} ${l.filter((r) => r.full).length}/${l.length}`).join('，')}`);
}
if (rows.length) {
  const out = path.join(DIR, 'runs', RUN, `bench-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify({ run: RUN, argv, wallSec: (Date.now() - T0) / 1000, rows }, null, 1));
  console.log(`\n总共用时 ${((Date.now() - T0) / 1000).toFixed(0)} 秒。明细写在 ${out}`);
}
