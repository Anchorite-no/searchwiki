// 时间和巡检的测试。
// 时间：一条事实讲的事是哪天的，从原文里机械地取；「目前最快」这类说法标明是哪天的说法。
// 巡检：手动跑的只读清单，把值得回头看一眼的东西列出来，不调用模型，不改任何东西。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dateIn, whenOf, statusLike, dateLabel, live } from '../lib/facts.mjs';
import { fmtPage, fmtPatrol, fmtSearch, fmtUsage } from '../lib/format.mjs';
import { fixture, engine, scripted, use, submit, claim, factsMsg, fact, writeTree } from '../test-support/helpers.mjs';

const SW = fileURLToPath(new URL('../bin/sw.mjs', import.meta.url));
const OLD = '评测点 02 目前最快是 12.5 微秒';
const NEW = 'e9 把评测点 02 跑到了 11.8 微秒';
const PLAIN = '采样次数定为 40 次不再改';
const PAGE = '对象/评测点 02';
const NOTES = {
  'notes/log/2026-09-01.md': `# 2026-09-01 工作记录\n\n${OLD}，来自 e3。\n`,
  'notes/log/2026-09-05.md': `# 2026-09-05 工作记录\n\n${NEW}。\n`,
  'notes/plain.md': `# 说明\n\n${PLAIN}。\n`,
};
const TABLE = {
  'notes/log/2026-09-01.md': [fact(3, OLD, '评测点 02 目前最快 12.5 微秒，来自 e3', [PAGE])],
  'notes/log/2026-09-05.md': [fact(3, NEW, NEW, [PAGE])],
  'notes/plain.md': [fact(3, PLAIN, '采样次数定为 40 次', [PAGE])],
};
const stamp = (root, rel, day) => { const t = new Date(`${day}T10:00:00Z`); fs.utimesSync(path.join(root, rel), t, t); };
// 文件的修改时间故意和事情发生的先后反着来：先发生的那篇后改过
function project(extra = {}, table = TABLE) {
  const root = fixture({ ...NOTES, ...extra });
  stamp(root, 'notes/log/2026-09-01.md', '2026-09-20');
  stamp(root, 'notes/log/2026-09-05.md', '2026-09-06');
  stamp(root, 'notes/plain.md', '2026-09-03');
  const x = engine(root, [], { cfg: { buildInclude: ['notes/log/*.md', 'notes/plain.md', ...Object.keys(extra)] }, build: (req, file) => factsMsg(table[file] || []) });
  return { root, ...x };
}

test('日期：认常见的几种写法，不是真日期的、写在将来的不算', () => {
  assert.equal(dateIn('2026-09-12 做了 e056'), '2026-09-12');
  assert.equal(dateIn('时间是 2026年9月3日 下午'), '2026-09-03');
  assert.equal(dateIn('日期 2026/9/3，'), '2026-09-03');
  assert.equal(dateIn('batch-20260912-a'), '2026-09-12');
  for (const s of ['没有日期', '耗时 2026.5 微秒', '编号 20261345', '版本 2026.13.40', '第 120260912 号', '412.375', '']) assert.equal(dateIn(s), null, s);
  assert.equal(dateIn('计划 2026-12-01 之前做完，今天 2026-09-12', '2026-09-13'), '2026-09-12', '将来的日期是计划，不是事情发生的时间');
  assert.equal(dateIn('计划 2026-12-01 之前做完', '2026-09-13'), null);
});

test('事情是哪天的：先看引用的那几行，再看所在小节和上层小节的标题，最后看文件名', () => {
  const lines = ['# 记录', '', '## 2026-09-10 上午', '', '预热改成 80。', '', '## 没写日期的小节', '结果 3.2。', '2026-09-11 复测是 3.1。'];
  const mt = Date.parse('2026-09-20T00:00:00Z');
  assert.equal(whenOf('notes/a.md', lines, 5, 5, mt), '2026-09-10', '所在小节的标题');
  assert.equal(whenOf('notes/a.md', lines, 9, 9, mt), '2026-09-11', '自己那一行里有就用自己的');
  assert.equal(whenOf('notes/a.md', lines, 8, 8, mt), null, '平级的别的小节的日期不算');
  assert.equal(whenOf('notes/log/2026-09-12.md', lines, 8, 8, mt), '2026-09-12', '都没有就看文件名');
  assert.equal(whenOf('notes/log/2026-09-12.md', ['x'], 1, 1, Date.parse('2026-09-05T00:00:00Z')), null, '比文件的修改时间还晚的日期不可信');
});

test('收进来的事实带上发生的日期；页面按事情的先后排，不按文件什么时候改的', async () => {
  const { eng } = project();
  await eng.build();
  const page = eng.page(PAGE);
  assert.deepEqual(page.facts.map((f) => [f.text.slice(0, 6), f.when]), [['e9 把评测', '2026-09-05'], ['采样次数定为', undefined], ['评测点 02', '2026-09-01']], '09-05 的事排在最前，虽然它的文件改得最早');
  const [late, plain, old] = page.facts;
  assert.deepEqual([statusLike(old), statusLike(late), statusLike(plain)], [true, false, false]);
  assert.deepEqual([dateLabel(old), dateLabel(late), dateLabel(plain)], ['截至 2026-09-01 的说法', '2026-09-05', '记于 2026-09-03']);
  // 给强模型看的页面：日期用事情发生的那天，状态性的说法标出来，并在开头说明
  const text = fmtPage(page);
  assert.ok(text.includes('\n标着〔当时的说法〕的讲的是那一天的状况，之后可能已经变了，要用先到原始数据里确认。\n'), text);
  assert.ok(text.includes(`\n- 09-05 ${NEW}（notes/log/2026-09-05.md:3，`));
  assert.ok(text.includes('\n- 09-01 〔当时的说法〕评测点 02 目前最快 12.5 微秒，来自 e3（notes/log/2026-09-01.md:3，'));
  assert.ok(fs.readFileSync(eng.facts.pageFile(PAGE), 'utf8').includes('- 2026-09-01 〔当时的说法〕评测点 02 目前最快'), 'Markdown 版也一样');
  // 没有状态性说法的页面不加那句说明
  const calm = project({}, { 'notes/plain.md': TABLE['notes/plain.md'] });
  await calm.eng.build();
  assert.ok(!fmtPage(calm.eng.page(PAGE)).includes('当时的说法'));
});

test('交给弱模型的事实带着时间，并告诉它「截至某天的说法」不能当成现在的', async () => {
  const good = submit('评测点 02 跑到了 11.8 微秒。', [claim('notes/log/2026-09-05.md', 3, NEW, 'e9 跑到 11.8 微秒')]);
  const { eng, chat } = project();
  chat.calls.length = 0;
  const x = engine(eng.root, [good], { cfg: eng.cfg, build: (req, file) => factsMsg(TABLE[file] || []) });
  await x.eng.build();
  const w = x.eng.wikiFor('评测点 02 怎么样了');
  assert.ok(w.text.includes('notes/log/2026-09-01.md:3 （截至 2026-09-01 的说法）评测点 02 目前最快 12.5 微秒'), w.text);
  assert.ok(w.text.includes(`notes/log/2026-09-05.md:3 （2026-09-05）${NEW}`));
  assert.ok(w.text.includes('notes/plain.md:3 （记于 2026-09-03）采样次数定为 40 次'));
  await x.eng.search('评测点 02 怎么样了');
  const sys = x.chat.calls.find((c) => c.purpose === 'research').messages[0].content;
  assert.match(sys, /标着「截至某天的说法」的讲的是那一天的状况（当时最快、当时在用），之后可能变了：问的是现在怎样时，不能只凭它回答/);
});

test('巡检：「当时的说法」之后页面上又有了更新的事实，列出来给人看；标掉之后不再列', async () => {
  const { eng, chat, root } = project();
  await eng.build();
  const calls = chat.calls.length;
  const r = await eng.patrol();
  assert.equal(chat.calls.length, calls, '不调用模型');
  assert.deepEqual([r.facts.total, r.facts.live, r.facts.dated.length], [3, 3, 1]);
  const d = r.facts.dated[0];
  assert.equal(d.fact.text, '评测点 02 目前最快 12.5 微秒，来自 e3');
  assert.equal(d.count, 2);
  assert.equal(d.newer[0].text, NEW, '最近的排在前面');
  const text = fmtPatrol(r);
  assert.match(text, /^巡检结果。只是列出来，什么都没改。\n/);
  assert.ok(text.includes('其中 1 条是「当时的说法」，同一个页面上之后又收进了更新的事实。'), text);
  assert.ok(text.includes(`  ${d.fact.id} 截至 2026-09-01：评测点 02 目前最快 12.5 微秒，来自 e3（notes/log/2026-09-01.md:3）\n      之后同一页面（${PAGE}）上又有 2 条，最近的：\n      2026-09-05 ${NEW}（notes/log/2026-09-05.md:3）`));
  assert.equal(r.unbuilt, 0);
  // 只读：事实、记号都没动
  assert.deepEqual(fs.readdirSync(path.join(root, '.searchwiki', 'marks')), []);
  // 看过之后确认已经不对，标掉：下次巡检不再列
  eng.flag(d.fact.id, '已经被 e9 的 11.8 超过');
  const after = await eng.patrol();
  assert.deepEqual([after.facts.live, after.facts.dated.length], [2, 0]);
  assert.ok(fmtPatrol(after).includes('没有需要回头看的「当时的说法」。'));
  // 只有它自己、后面没有更新的事实时，也不列：没有迹象表明它变了
  const alone = project({}, { 'notes/log/2026-09-05.md': [fact(3, NEW, 'e9 目前最快，11.8 微秒', [PAGE])], 'notes/plain.md': [], 'notes/log/2026-09-01.md': TABLE['notes/log/2026-09-01.md'] });
  await alone.eng.build();
  const lone = await alone.eng.patrol();
  assert.deepEqual(lone.facts.dated.map((x) => x.fact.when), ['2026-09-01'], '09-05 那条后面没有更新的');
  assert.equal(lone.facts.confirmed, 0, '后面没有更新事实的不列，但也不算「核对过」');
});

test('巡检：词条里引用对不上的、结论过时的、被标记的各列一栏；碎的页面和没收的文件也提一句', async () => {
  const RUNS = { 'runs/r1/summary.json': '{\n  "cost": 7.5\n}\n', 'runs/r2/summary.json': '{\n  "cost": 3.2\n}\n' };
  const SORTED = { pattern: '"cost": ([0-9.]+)', path: 'runs', sort: 'asc' };
  const table = { 'notes/plain.md': [fact(3, PLAIN, '采样次数定为 40 次', ['主题/预热次数'])], 'notes/log/2026-09-05.md': [fact(3, NEW, NEW, ['主题/预热次数设置', '主题/采样'])] };
  const { eng, root } = project(RUNS, table);
  await eng.build();
  // 三条词条：一条排第一的会换，一条引用会对不上，一条被标记
  const steps = [use(['grep', SORTED]), submit('垫底的是 r2，耗时 3.2。', [claim('runs/r2/summary.json', 2, '"cost": 3.2', 'r2 耗时 3.2')]),
    submit('采样 40 次。', [claim('notes/plain.md', 3, PLAIN, '采样次数定为 40 次')]),
    submit('预热 80。', [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')])];
  const s = engine(root, steps, { cfg: eng.cfg });
  const a = await s.eng.search('耗时垫底的是谁？');
  const b = await s.eng.search('采样次数是多少？');
  const c = await s.eng.search('预热次数是多少？');
  s.eng.flag(c.entry.id, '问的不是这个');
  let r = await s.eng.patrol();
  assert.deepEqual([r.entries.total, r.entries.outdated.length, r.entries.broken.length, r.entries.flagged.map((x) => x.id)], [3, 0, 0, [c.entry.id]]);
  writeTree(root, { 'runs/r3/summary.json': '{\n  "cost": 1.1\n}\n' });
  fs.writeFileSync(path.join(root, 'notes/plain.md'), '# 说明\n\n采样次数改成 64 次了。\n');
  const n = s.chat.calls.length;
  r = await s.eng.patrol();
  assert.equal(s.chat.calls.length, n, '不调用模型');
  assert.deepEqual(r.entries.outdated, [{ id: a.entry.id, question: '耗时垫底的是谁？', why: '排序排在最前的那一处换了' }]);
  assert.deepEqual(r.entries.broken, [{ id: b.entry.id, question: '采样次数是多少？', why: '1 条引用对不上了' }]);
  assert.equal(s.eng.open(a.entry.id).revision, 1, '词条没有被动过，重查要等有人问到');
  assert.equal(r.unbuilt, 1, 'plain.md 改过了还没收');
  assert.deepEqual(r.pages.lonely, ['主题/采样', '主题/预热次数', '主题/预热次数设置']);
  assert.deepEqual(r.pages.alike, [['主题/预热次数', '主题/预热次数设置']]);
  const text = fmtPatrol(r);
  assert.ok(text.includes('词条 3 条：引用对不上的 1 条，结论多半过时的 1 条，被标记有误的 1 条。这些下次有人问到会自动重查，不用处理。'), text);
  assert.ok(text.includes(`  [${a.entry.id}] 耗时垫底的是谁？（排序排在最前的那一处换了）`));
  assert.ok(text.includes('只有一条事实的 3 个：主题/采样、主题/预热次数、主题/预热次数设置。'));
  assert.ok(text.includes('名字很像、可能是同一个东西的 1 对：主题/预热次数 ≈ 主题/预热次数设置。'));
  assert.ok(text.endsWith('还有 1 个文件的新内容没收进 Wiki，先让 searchwiki 子代理执行 build。'));
  // 条数多的时候默认只列前几条，--all 列全
  const many = { entries: { total: 0, broken: [], outdated: Array.from({ length: 20 }, (_, i) => ({ id: `w-${i}`, question: `问题 ${i}`, why: 'x' })), flagged: [] }, facts: { total: 0, live: 0, dated: [] }, pages: { total: 0, lonely: [], alike: [] }, unbuilt: 0 };
  assert.ok(fmtPatrol(many).includes('… 另有 12 条，加 --all 列全') && !fmtPatrol(many).includes('问题 19'));
  assert.ok(fmtPatrol(many, { all: true }).includes('问题 19'));
});

test('巡检只能手动跑：命令行里有，MCP 里没有', async () => {
  const { eng, root } = project();
  await eng.build();
  const r = spawnSync(process.execPath, [SW, 'patrol', '--root', root], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^巡检结果。只是列出来，什么都没改。\n\n词条 0 条/);
  assert.ok(r.stdout.includes('其中 1 条是「当时的说法」'));
  // Agent 能自己调用的工具里没有它：它是给人（或者人让 Agent）在想查的时候跑的
  const mcp = fs.readFileSync(fileURLToPath(new URL('../mcp.mjs', import.meta.url)), 'utf8');
  assert.ok(!/name: 'patrol'/.test(mcp) && !mcp.includes('eng.patrol'));
});

test('search 返回的每条出处带着记录的时间：讲的是哪天的事，取不到就给文件最后改动的日期', async () => {
  const { root } = project();
  const steps = [submit('评测点 02 跑到了 11.8 微秒，采样 40 次。', [claim('notes/log/2026-09-05.md', 3, NEW, 'e9 跑到 11.8 微秒'), claim('notes/plain.md', 3, PLAIN, '采样次数定为 40 次')])];
  const { eng } = engine(root, steps);
  const Q = '评测点 02 怎么样了，采样几次';
  const r = await eng.search(Q);
  assert.deepEqual(r.entry.claims.map((c) => [c.when, c.at.slice(0, 10)]), [['2026-09-05', '2026-09-06'], [undefined, '2026-09-03']]);
  const text = fmtSearch(r);
  assert.ok(text.includes('  1. notes/log/2026-09-05.md:3 e9 跑到 11.8 微秒〔09-05 的记录〕'), text);
  assert.ok(text.includes('  2. notes/plain.md:3 采样次数定为 40 次〔文件改于 09-03〕'), '原文里取不到日期的，给文件最后改动的那天');
  // 文件之后又改过，引用的那句没动：再用这条词条时时间跟着更新
  fs.appendFileSync(path.join(root, 'notes/plain.md'), '\n\n\n\n\n\n\n\n\n\n另外补充一句无关的话。\n');
  stamp(root, 'notes/plain.md', '2026-09-15');
  const again = await eng.search(Q);
  assert.equal(again.source, 'hit');
  assert.ok(fmtSearch(again).includes('采样次数定为 40 次〔文件改于 09-15〕'));
  // 目录型的出处没有时间
  const dir = engine(root, [submit('有两篇日志。', [{ text: '日志有两篇', path: 'notes/log', start: 0, end: 0, quote: '2026-09-01.md 2026-09-05.md' }])], { home: path.join(root, '..', `${path.basename(root)}-dir`) });
  const d = await dir.eng.search('日志目录下有什么');
  assert.ok(fmtSearch(d).includes('  1. notes/log/ 日志有两篇\n'), fmtSearch(d));
});

test('巡检：核对过仍然成立的记一下，下次不再列；之后又写下了新事实才重新列', async () => {
  const p2 = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const ymd = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
  const { eng, root } = project();
  await eng.build();
  let r = await eng.patrol();
  const id = r.facts.dated[0].fact.id;
  const done = eng.confirm([id], '还是 12.5，e9 的 11.8 是另一种口径');
  assert.deepEqual(done.map((f) => f.id), [id]);
  r = await eng.patrol();
  assert.deepEqual([r.facts.dated.length, r.facts.confirmed], [0, 1]);
  assert.ok(fmtPatrol(r).includes('没有需要回头看的「当时的说法」。\n另有 1 条核对过仍然成立，那之后页面上没有新写下的事实，没有列出。'), fmtPatrol(r));
  // 事实本身没动，照样作数；给人和给模型看的时候都写明哪天核对过
  const f = eng.facts.get(id);
  assert.equal(live(f), true);
  assert.equal(f.checked.note, '还是 12.5，e9 的 11.8 是另一种口径');
  assert.equal(dateLabel(f), `截至 2026-09-01 的说法，${ymd} 核对过仍然成立`);
  assert.ok(fmtPage(eng.page(PAGE)).includes(`〔当时的说法，${ymd.slice(5)} 核对过〕评测点 02 目前最快 12.5 微秒`), fmtPage(eng.page(PAGE)));
  assert.ok(fs.readFileSync(eng.facts.pageFile(PAGE), 'utf8').includes(`〔当时的说法，${ymd.slice(5)} 核对过〕`), 'Markdown 版也更新了');
  // 核对之后又写下了一条更新的事实：重新列出来，而且只带核对之后的那一条
  writeTree(root, { 'notes/log/2026-09-08.md': '# 2026-09-08 工作记录\n\ne12 把评测点 02 跑到了 10.9 微秒。\n' });
  const E12 = 'e12 把评测点 02 跑到了 10.9 微秒';
  const more = engine(root, [], { cfg: eng.cfg, build: (req, file) => factsMsg(file === 'notes/log/2026-09-08.md' ? [fact(3, E12, E12, [PAGE])] : []) });
  await more.eng.build();
  r = await more.eng.patrol();
  assert.deepEqual([r.facts.dated.length, r.facts.confirmed], [1, 0]);
  assert.equal(r.facts.dated[0].count, 1, '核对之前就有的那两条不再算');
  assert.equal(r.facts.dated[0].newer[0].text, E12);
  assert.ok(fmtPatrol(r).includes(`      ${ymd} 核对过，那之后同一页面（${PAGE}）上又有 1 条，最近的：\n      2026-09-08 ${E12}`), fmtPatrol(r));
  // 再核对一次，又不列了
  more.eng.confirm([id]);
  assert.deepEqual((await more.eng.patrol()).facts.dated, []);
});

test('confirm：不存在的、已经不作数的不能确认，有一条不对就一条都不记；记号坏了当没核对过', async () => {
  const { eng, root } = project();
  await eng.build();
  const [late, plain, old] = eng.page(PAGE).facts;
  assert.throws(() => eng.confirm([]), /要确认哪几条事实/);
  assert.throws(() => eng.confirm(['f-0000000000']), /没有 f-0000000000 这条事实/);
  assert.throws(() => eng.confirm(['../../x']), /没有 .* 这条事实/);
  eng.flag(late.id, '写错了');
  assert.throws(() => eng.confirm([old.id, late.id]), /已经不作数了（被标记有误），不能再确认/);
  assert.equal(eng.facts.get(old.id).checked, undefined, '同一批里好的那条也没有被记上');
  // 一次确认几条
  assert.deepEqual(eng.confirm([old.id, plain.id, old.id]).map((f) => f.id), [old.id, plain.id]);
  assert.ok(eng.facts.get(old.id).checked && eng.facts.get(plain.id).checked);
  // 记号文件被人改坏：当没核对过，巡检照常列
  fs.writeFileSync(path.join(root, '.searchwiki', 'marks', `${old.id}.json`), '{"checked": {"time": "not a date"}}');
  assert.equal(eng.facts.get(old.id).checked, undefined);
  fs.writeFileSync(path.join(root, '.searchwiki', 'marks', `${old.id}.json`), '{"checked": "yes"}');
  assert.equal(eng.facts.get(old.id).checked, undefined);
  // 命令行：前面连着的编号都是要确认的，后面是说明；Agent 能自己调用的工具里没有它
  const env = { ...process.env };
  const ok = spawnSync(process.execPath, [SW, 'confirm', old.id, plain.id, '两条都看过了', '--root', root], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), `已记下 2 条核对过仍然成立：${old.id}、${plain.id}。`);
  assert.equal(eng.facts.get(old.id).checked.note, '两条都看过了');
  const bad = spawnSync(process.execPath, [SW, 'confirm', '看过了', '--root', root], { encoding: 'utf8', env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /要确认哪几条事实/);
  assert.ok(!fs.readFileSync(fileURLToPath(new URL('../mcp.mjs', import.meta.url)), 'utf8').includes('confirm'));
});

test('usage：从操作日志里算最近花了多少，普通调研、详查、build 分开算；没记用量的老日志拿词条里的数顶上', async () => {
  const { eng, root } = project();
  await eng.build(); // 三篇笔记各问一次模型
  const good = submit('采样 40 次。', [claim('notes/plain.md', 3, PLAIN, '采样次数定为 40 次')]);
  const s = engine(root, [use(['grep', { pattern: '采样' }]), good], { cfg: eng.cfg });
  const a = await s.eng.search('采样次数是多少？'); // 两次模型调用
  await s.eng.search('采样次数是多少？'); // 直接用词条
  const b = await s.eng.search('采样次数定下来了吗？', { thorough: true }); // 一次模型调用
  assert.deepEqual([a.source, b.source, b.entry.stat.workers], ['new', 'new', 1]);
  const u = s.eng.usage();
  assert.deepEqual([u.plain.n, u.plain.prompt, u.plain.completion], [1, 20, 10]);
  assert.deepEqual([u.thorough.n, u.thorough.prompt, u.thorough.completion], [1, 10, 5]);
  assert.deepEqual([u.build.calls, u.build.prompt, u.build.completion], [3, 30, 15]);
  assert.deepEqual([u.hits, u.errors, u.guessed], [1, 0, 0]);
  assert.deepEqual(u.top.map((t) => [t.id, t.prompt, t.thorough]), [[a.entry.id, 20, false], [b.entry.id, 10, true]], '读入多的排前面');
  const text = fmtUsage(u);
  assert.match(text, /^最近 24 小时的用量，从操作日志里算的：\n普通调研 1 次：读入 20 token（其中 0 命中缓存），写出 10，平均每次读入 20\n详查 1 次：读入 10 token（其中 0 命中缓存），写出 5，平均每次读入 10\nbuild 调用模型 3 次：读入 30 token，写出 15\n直接用词条 1 次，没有调用模型\n合计读入 60 token，写出 30\n读入最多的几次调研：\n/);
  assert.ok(text.includes(`[${b.entry.id}]`) && text.includes('10（详查）'));
  assert.ok(fmtUsage({ ...u, plain: { n: 2, prompt: 471680, cached: 205310, completion: 3720 } }).includes('普通调研 2 次：读入 47.2 万 token（其中 20.5 万 命中缓存），写出 3720，平均每次读入 23.6 万'), '大数按万写');
  // 只看最近一小段时间：之前的不算
  assert.deepEqual([s.eng.usage({ hours: 1e-9 }).plain.n, s.eng.usage({ hours: 1e-9 }).build.calls], [0, 0]);
  // 开始记用量之前的老日志：拿词条里存的最近一次的数顶上，并说明是估的；坏行不出错
  const log = path.join(root, '.searchwiki', 'log.jsonl');
  fs.appendFileSync(log, `${JSON.stringify({ time: new Date().toISOString(), event: 'new', id: a.entry.id, ms: 5 })}\n{半截\n\n[]\n${JSON.stringify({ time: new Date().toISOString(), event: 'new', id: 'w-0000000000' })}\n`);
  const old = s.eng.usage();
  assert.deepEqual([old.plain.n, old.plain.prompt, old.guessed], [3, 40, 2], '词条还在的用词条里的 20，词条不在的只算次数');
  assert.ok(fmtUsage(old).includes('其中 2 次调研发生在开始记用量之前'));
  // 命令行
  const env = { ...process.env };
  const ok = spawnSync(process.execPath, [SW, 'usage', '--hours', '2', '--root', root], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^最近 2 小时的用量，从操作日志里算的：\n普通调研 3 次/);
  assert.equal(spawnSync(process.execPath, [SW, 'usage', '--hours', 'abc', '--root', root], { encoding: 'utf8', env }).status, 1);
});

test('日志和用量：判断相近问法花的、页面和词条全文被看了几次都记下来；什么都没做的 build 不记', async () => {
  const { eng, root } = project();
  const logFile = path.join(root, '.searchwiki', 'log.jsonl');
  const events = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  assert.equal((await eng.build()).files, 3);
  assert.equal((await eng.build()).files, 0);
  // 每次提问都会在后台顺手收一批。真实项目头一个小时，日志里 66 条 build 有 32 条是这样空的
  assert.deepEqual(events().map((e) => e.event), ['build'], '没有新内容的那一次没有记');

  const good = submit('采样 40 次。', [claim('notes/plain.md', 3, PLAIN, '采样次数定为 40 次')]);
  let pick = null;
  const base = scripted([use(['grep', { pattern: '采样' }]), good], { match: () => pick });
  const chat = async (req) => { const r = await base(req); return req.purpose === 'match' ? { ...r, usage: { prompt: 7, cached: 2, completion: 3 } } : r; };
  const s = engine(root, chat, { cfg: eng.cfg });
  const a = await s.eng.search('采样次数是多少？');
  const b = await s.eng.search('采样次数是多少次？'); // 问法相近：先让模型判断是不是同一个问题，它说不是，照常调研
  assert.deepEqual([a.source, b.source], ['new', 'new']);
  pick = a.entry.id;
  const c = await s.eng.search('采样次数到底是多少？'); // 这次它说是同一个问题
  assert.equal(c.source, 'near');
  const matches = events().filter((e) => e.event === 'match');
  assert.deepEqual(matches.map((e) => [e.hit, e.prompt, e.cached, e.completion]), [[null, 7, 2, 3], [a.entry.id, 7, 2, 3]]);

  // 页面和词条全文被看了几次：建库花了额度，有没有人看要查得到
  assert.equal(s.eng.page('评测点 02').name, PAGE);
  s.eng.pages();
  s.eng.open(a.entry.id);
  assert.throws(() => s.eng.page('没有这个页面'), /没有叫/);
  assert.throws(() => s.eng.open('w-0000000000'), /没有 w-0000000000/);
  assert.deepEqual(events().filter((e) => ['page', 'pages', 'open'].includes(e.event)).map((e) => [e.event, e.page || e.id || e.n]), [['page', PAGE], ['pages', 1], ['open', a.entry.id]], '没找到的不记');

  const u = s.eng.usage();
  assert.deepEqual([u.match.n, u.match.prompt, u.match.cached, u.match.completion], [2, 14, 4, 6]);
  assert.deepEqual([u.pages, u.opens, u.hits], [2, 1, 1]);
  const text = fmtUsage(u);
  assert.ok(text.includes('\n判断相近问法 2 次：读入 14 token，写出 6\n直接用词条 1 次，没有调用模型\n看页面 2 次，看词条全文 1 次\n'), text);
  // 两次普通调研读入 20 + 10，build 读入 30，判断相近问法 14
  assert.ok(text.includes('\n合计读入 74 token，写出 36\n'), text);
});