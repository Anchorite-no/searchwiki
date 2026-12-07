// 结构上的漏洞。每一条都是先想到「这样会不会出事」，写成测试，再看程序怎么表现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '../lib/engine.mjs';
import { Scope, SwError } from '../lib/scope.mjs';
import { idOf, normQ } from '../lib/wiki.mjs';
import { verifyClaim, MAX_QUOTE } from '../lib/verify.mjs';
import { fmtSearch } from '../lib/format.mjs';
import { fixture, engine, use, submit, claim, tmpRoot, gitInit, writeTree } from '../test-support/helpers.mjs';

const Q = '预热次数是多少？';
const C1 = () => claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80');
const good = () => [submit('预热次数冻结为 80。', [C1()])];
const edit = (root, rel, fn) => fs.writeFileSync(path.join(root, rel), fn(fs.readFileSync(path.join(root, rel), 'utf8')));

test('漏洞：相近问法被模型误判成同一个问题后，加 fresh 能纠正过来', async () => {
  const root = fixture();
  const e1 = (await engine(root, good()).eng.search('评测点 02 本地最快是多少')).entry;
  // 模型把「04」误判成和「02」是同一个问题
  const wrong = engine(root, [submit('04 的记录没有找到。', [], '只查到 02 的')], { match: () => e1.id });
  const near = await wrong.eng.search('评测点 04 本地最快是多少');
  assert.equal(near.source, 'near');
  assert.equal(near.entry.id, e1.id, '拿到的是 02 的词条');
  assert.ok(fmtSearch(near).includes('原问题是「评测点 02 本地最快是多少」'), '返回里写明了原问题，提问的人看得出不对题');
  // 提问的人发现不对题，加 fresh
  const fixed = await wrong.eng.search('评测点 04 本地最快是多少', { fresh: true });
  assert.equal(fixed.source, 'new');
  assert.equal(fixed.entry.id, idOf('评测点 04 本地最快是多少'), '成为独立的词条');
  assert.equal(fixed.entry.question, '评测点 04 本地最快是多少', '查的是现在问的这个问题，不是原来那个');
  assert.deepEqual(wrong.eng.open(e1.id).aliases, [], '02 的词条不再认领这种问法');
  assert.equal(wrong.eng.open(e1.id).revision, 1, '02 的词条本身没被动');
  const again = await wrong.eng.search('评测点 04 本地最快是多少');
  assert.equal(again.entry.id, fixed.entry.id, '以后问 04 得到的是 04 的词条');
});

test('漏洞：进程开着的时候 .gitignore 改了，新排除的文件马上就读不到', async () => {
  const root = fixture({ '.gitignore': '# empty\n', 'private/plan.md': '预热次数的私下计划 private-marker\n' });
  gitInit(root);
  // 两次调研都要真的去读那个文件。（这条测试第一版只在第一次调研里读了，第二次直接提交，
  // 结果把「重新读忽略规则」那行代码删掉它也照样通过。是故意改坏代码的检查发现的。）
  const round = () => [use(['read', { path: 'private/plan.md' }], ['grep', { pattern: 'private-marker' }]), submit('预热次数冻结为 80。', [C1()])];
  const a = engine(root, [...round(), ...round()]);
  await a.eng.search('第一个问题：预热是多少');
  assert.ok(a.chat.seen().includes('private-marker'), '排除之前读得到');
  fs.writeFileSync(path.join(root, '.gitignore'), '/private/\n');
  const before = a.chat.calls.length;
  await a.eng.search('第二个问题：采样是多少'); // 同一个引擎对象，相当于同一个长驻进程
  const later = a.chat.calls.slice(before);
  const tools = later.flatMap((c) => c.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)));
  assert.ok(tools.includes('出错：该文件不在可查范围内'), '第二次调研确实又去读了那个文件，而且被拒绝了');
  assert.ok(!later.flatMap((c) => c.messages.map((m) => String(m.content))).join('\n').includes('private-marker'), '排除之后同一个进程里也读不到');
});

test('漏洞：模型交上来超长的结论和几百条断言，词条有上限', async () => {
  const many = Array.from({ length: 300 }, () => C1());
  const distinct = Array.from({ length: 30 }, (_, i) => claim(`d/f${i}.txt`, 1, `unique-marker-line-${i}`, `第 ${i} 条`));
  const files = Object.fromEntries(distinct.map((c, i) => [`d/f${i}.txt`, `unique-marker-line-${i}\n`]));
  const { eng } = engine(fixture(files), [submit('长'.repeat(50000), [...distinct, ...many], '缺'.repeat(50000))]);
  const r = await eng.search(Q);
  assert.equal(r.entry.answer.length, 1200);
  assert.equal(r.entry.gaps.length, 600);
  assert.equal(r.entry.claims.length, 12);
  assert.ok(fmtSearch(r).length < 4000, `返回给提问的人的文字有 ${fmtSearch(r).length} 个字符`);
  assert.ok(fs.statSync(path.join(eng.home, 'entries', `${r.entry.id}.json`)).size < 20000);
});

test('漏洞：拿一大段原文当引用来搬运内容，不收', () => {
  const root = fixture({ 'big.md': `${'很长的一行内容。'.repeat(300)}\n` });
  const scope = new Scope(root);
  const c = verifyClaim(scope, claim('big.md', 1, '很长的一行内容。'.repeat(200), '搬运'));
  assert.equal(c.status, 'too_long');
  assert.ok(c.quote.length <= MAX_QUOTE);
  const long = verifyClaim(scope, { text: '字'.repeat(5000), path: 'big.md', start: 1, end: 1, quote: '很长的一行内容。很长的一行内容。' });
  assert.equal(long.status, 'ok');
  assert.equal(long.text.length, 200);
});

test('漏洞：问题不是一句话（对象、数组、布尔值）时拒绝，而不是拿「[object Object]」去调研', async () => {
  const { eng, chat } = engine(fixture(), good());
  for (const q of [{}, { question: 'x' }, ['a'], true, false, () => 1, Symbol('s')]) await assert.rejects(eng.search(q), SwError);
  assert.equal(chat.calls.length, 0);
});

test('漏洞：配置写错时说清楚错在哪，而不是抛出内部错误', () => {
  const root = fixture();
  const mk = (cfg, home) => new Engine({ root, home, cfg, chat: async () => ({}) });
  assert.throws(() => mk({ deny: ['(unclosed'] }), /排除规则不是合法的正则：\(unclosed/);
  assert.throws(() => mk({ deny: 'chat' }), /deny 必须是一组字符串/);
  assert.throws(() => mk({ deny: [1, 2] }), /deny 必须是一组字符串/);
  assert.throws(() => mk({}, root), /Wiki 的目录不能是项目目录本身或它的上级目录/);
  assert.throws(() => mk({}, path.dirname(root)), /Wiki 的目录不能是项目目录本身或它的上级目录/);
  assert.ok(mk({}, path.join(root, 'wikihome')));
});

test('漏洞：引用还在不等于结论还对。出处附近的内容改过时要提醒，离得远的改动不打扰', async () => {
  const body = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行的普通内容`);
  body[29] = '预热次数冻结为 80，采样 40 次。';
  const root = fixture({ 'notes/long.md': `${body.join('\n')}\n` });
  const { eng, chat } = engine(root, [submit('预热次数冻结为 80。', [claim('notes/long.md', 30, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')])]);
  await eng.search(Q);
  assert.deepEqual((await eng.search(Q)).touched, []);
  // 离引用很远的地方改了：不提醒
  edit(root, 'notes/long.md', (s) => s.replace('第 1 行的普通内容', '第 1 行改过了').replace('第 58 行的普通内容', '第 58 行也改过了'));
  assert.deepEqual((await eng.search(Q)).touched, []);
  // 在引用上面很远处加了几行，引用整体下移：不提醒，行号更新
  edit(root, 'notes/long.md', (s) => `新加一行\n新加两行\n${s}`);
  const moved = await eng.search(Q);
  assert.deepEqual(moved.touched, []);
  assert.equal(moved.entry.claims[0].start, 32);
  // 紧挨着引用加了一句更正：引用还在，但结论其实已经变了
  edit(root, 'notes/long.md', (s) => s.replace('预热次数冻结为 80，采样 40 次。', '预热次数冻结为 80，采样 40 次。\n更正：上面这条已作废，预热改成 120 了。'));
  const r = await eng.search(Q);
  assert.equal(r.source, 'hit');
  assert.deepEqual(r.touched, ['notes/long.md:32']);
  assert.match(fmtSearch(r), /注意：这些出处附近的内容在词条之后改过，结论可能已经变了：notes\/long\.md:32/);
  assert.deepEqual((await eng.search(Q)).touched, ['notes/long.md:32'], '提醒一直给，直到有人重新调研');
  const n = chat.count();
  const fresh = await eng.search(Q, { fresh: true });
  assert.ok(chat.count() > n);
  assert.deepEqual((await eng.search(Q)).touched, [], '重新调研之后不再提醒');
  assert.equal(fresh.entry.revision, 2);
});

test('漏洞：路径大小写写得不一样，词条里统一成磁盘上的写法', async (t) => {
  const root = fixture();
  if (!fs.existsSync(path.join(root, 'NOTES', 'CURRENT.MD'))) return t.skip('这个文件系统区分大小写');
  const { eng } = engine(root, [submit('预热次数冻结为 80。', [claim('Notes/CURRENT.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80'), claim('NOTES/current.MD', 3, '预热次数冻结为 80，采样 40 次。', '重复的一条')])]);
  const r = await eng.search(Q);
  assert.deepEqual(r.entry.claims.map((c) => c.path), ['notes/current.md'], '规范成同一个路径，重复的那条也合并掉');
});

test('漏洞：两个问题的编号万一撞了，不把别的问题的词条当成这个问题的', async () => {
  const root = fixture();
  const { eng, chat } = engine(root, good());
  // 伪造：在「预热次数是多少」的编号下面放一条别的问题的词条
  const other = { id: idOf(Q), question: '完全无关的另一个问题', aliases: [], answer: '无关的结论。', claims: [{ text: '无关', path: 'notes/timing.md', start: 4, end: 4, quote: '实验 t02 试过 40，波动 3.2%，未采用。' }], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {}, created: new Date().toISOString(), updated: new Date().toISOString(), revision: 7, flag: null };
  fs.writeFileSync(path.join(eng.home, 'entries', `${other.id}.json`), JSON.stringify(other));
  const r = await eng.search(Q);
  assert.equal(r.source, 'new', '不算命中');
  assert.equal(r.entry.question, Q);
  assert.equal(r.entry.answer, '预热次数冻结为 80。');
  assert.equal(r.entry.revision, 1, '也不拿那条无关词条当旧版本');
  assert.ok(!chat.calls[0].messages[1].content.includes('无关的结论'), '无关词条的内容不会被当成线索交给模型');
});

test('漏洞：占位的一方卡死了，等的一方到点就自己去查，不会一直挂着也不报错', async () => {
  const root = fixture();
  const { eng } = engine(root, good(), { cfg: { lockWaitSec: 0.4, timeoutSec: 30 } });
  // 一个活着的进程（就用本进程）占着位，而且占得不算久，所以不会被当成陈旧的清掉
  fs.writeFileSync(path.join(eng.home, 'pending', `${idOf(Q)}.lock`), JSON.stringify({ pid: process.pid, time: Date.now() }));
  const t0 = Date.now();
  const r = await eng.search(Q);
  assert.equal(r.source, 'new');
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(fs.existsSync(path.join(eng.home, 'pending', `${idOf(Q)}.lock`)), '别人的占位留着');
});

test('漏洞：旧词条的内容会作为线索交给模型，但新词条的出处仍然要重新核对', async () => {
  const root = fixture();
  const { eng } = engine(root, good());
  const first = await eng.search(Q);
  edit(root, 'notes/current.md', (s) => s.replace('冻结为 80', '冻结为 120'));
  // 模型偷懒：不重新读，直接把线索里的旧引用原样抄回来
  const lazy = engine(root, [submit('预热次数冻结为 80。', [C1()])]);
  const r = await lazy.eng.search(Q);
  assert.equal(r.source, 'refreshed');
  assert.equal(r.entry.claims.length, 0, '抄回来的旧引用在现在的原文里已经对不上，被剔除');
  assert.equal(r.entry.dropped.length, 1);
  assert.ok(fmtSearch(r).includes('没有任何核对通过的出处'));
  assert.equal(first.entry.id, r.entry.id);
});

test('漏洞：Wiki 目录放在项目里的别处时，调研一样读不到它', async () => {
  const root = fixture();
  const home = path.join(root, 'docs', 'wiki-store');
  const a = engine(root, good(), { home });
  const first = await a.eng.search(Q);
  const b = engine(root, [use(['grep', { pattern: '调研于|预热冻结' }], ['glob', { pattern: 'docs/**' }], ['ls', { path: 'docs' }], ['ls', { path: 'docs/wiki-store' }], ['read', { path: `docs/wiki-store/wiki/${first.entry.id}.md` }], ['read', { path: `docs/wiki-store/entries/${first.entry.id}.json` }]), submit('没有。', [])], { home });
  await b.eng.search('另一个问题：Wiki 里有什么');
  const seen = b.chat.seen();
  for (const leak of ['调研于', '预热冻结为 80"', 'wiki-store/wiki', 'entries/w-', 'index.md']) assert.ok(!seen.includes(leak), `调研时看到了 Wiki 里的 ${leak}`);
});

test('漏洞：别名登记有上限，问法再多词条也不会无限变大', async () => {
  const root = fixture();
  const e1 = (await engine(root, good()).eng.search(Q)).entry;
  const { eng } = engine(root, good(), { match: () => e1.id });
  for (let i = 0; i < 40; i++) await eng.search(`预热次数是多少，第 ${i} 种问法`);
  const e = eng.open(e1.id);
  assert.equal(e.aliases.length, 20);
  assert.ok(e.aliases.includes(normQ('预热次数是多少，第 39 种问法')), '留下的是最近的');
});

test('漏洞：项目文件在调研过程中被删掉或改掉，核对以提交那一刻的磁盘内容为准', async () => {
  const root = fixture();
  const steps = [use(['read', { path: 'notes/current.md' }]), async () => { edit(root, 'notes/current.md', (s) => s.replace('冻结为 80', '冻结为 96')); writeTree(root, { 'notes/timing.md': '全部重写了\n' }); return submit('预热次数冻结为 80。', [C1(), claim('notes/timing.md', 3, '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '改为 80')]); }];
  const { eng } = engine(root, steps);
  const r = await eng.search(Q);
  assert.equal(r.entry.claims.length, 0, '模型读的时候是对的，但提交时原文已经变了：不能把过时的内容存成词条');
  assert.equal(r.entry.dropped.length, 2);
});
