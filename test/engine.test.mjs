// 引擎的测试：问题进来之后，什么时候用旧词条，什么时候重新调研，结果怎么存。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '../lib/engine.mjs';
import { SwError } from '../lib/scope.mjs';
import { idOf } from '../lib/wiki.mjs';
import { fmtSearch, fmtOpen, fmtList, fmtLint } from '../lib/format.mjs';
import { fixture, engine, scripted, use, submit, claim, tmpRoot, writeTree } from '../test-support/helpers.mjs';

const Q = '预热次数是多少？';
const C1 = () => claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80');
const C2 = () => claim('notes/timing.md', 3, '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '从 20 改为 80 后波动降到 1.5%');
const good = () => [use(['grep', { pattern: 'warmup', path: 'evidence' }], ['read', { path: 'notes/current.md' }]), submit('预热次数冻结为 80。', [C1(), C2()])];
const edit = (root, rel, fn) => fs.writeFileSync(path.join(root, rel), fn(fs.readFileSync(path.join(root, rel), 'utf8')));

test('第一次问：调研、核对、存成词条', async () => {
  const root = fixture();
  const { eng, chat } = engine(root, good());
  const r = await eng.search(Q);
  assert.equal(r.source, 'new');
  assert.equal(r.entry.id, idOf(Q));
  assert.equal(r.entry.revision, 1);
  assert.deepEqual(r.entry.claims.map((c) => [c.path, c.start]), [['notes/current.md', 3], ['notes/timing.md', 3]]);
  assert.equal(chat.count(), 2);
  assert.ok(fs.existsSync(path.join(root, '.searchwiki', 'entries', `${r.entry.id}.json`)));
  const text = fmtSearch(r);
  assert.match(text, /^\[w-[0-9a-f]{10}\] 新调研，用时 /);
  assert.ok(text.includes('答：预热次数冻结为 80。'));
  assert.ok(text.includes('1. notes/current.md:3 预热冻结为 80'));
  assert.ok(!text.includes('逐点耗时的波动'), '默认输出不带逐字引用，要看再 open');
  const full = fmtOpen(eng.open(r.entry.id));
  assert.ok(full.includes('> 预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。'));
  assert.ok(full.includes('"warmup" 在 evidence：2 处，2 个文件'));
  assert.ok(full.includes('读过的文件（1 个）：notes/current.md'));
});

test('再问一遍：直接用词条，不再调用模型；问法只差标点空白也算同一个问题', async () => {
  const { eng, chat } = engine(fixture(), good());
  await eng.search(Q);
  const n = chat.calls.length;
  for (const q of [Q, '预热次数是多少', '  预热次数是多少 ？ ', '预热次数是多少?']) {
    const r = await eng.search(q);
    assert.equal(r.source, 'hit', q);
    // 只防卡死。命中时不调用模型由下面的计数保证；全部测试一起跑、机器又忙时，命中也可能要两三秒
    assert.ok(r.ms < 10000);
  }
  assert.equal(chat.calls.length, n, '命中时一次模型都没调');
  assert.match(fmtSearch(await eng.search(Q)), /已有词条，调研于 .*引用刚重新核对过/);
});

test('原文挪了位置：词条照用，行号跟着更新', async () => {
  const root = fixture();
  const { eng, chat } = engine(root, good());
  await eng.search(Q);
  edit(root, 'notes/current.md', (s) => `新加的一行\n再加一行\n${s}`);
  const n = chat.calls.length;
  const r = await eng.search(Q);
  assert.equal(r.source, 'hit');
  assert.equal(chat.calls.length, n);
  assert.equal(r.entry.claims[0].start, 5);
  assert.equal(eng.open(r.entry.id).claims[0].start, 5, '新行号已经存下来');
  assert.equal(eng.open(r.entry.id).revision, 1, '只是行号变了，不算新的一版');
});

test('原文被改掉或删掉：词条作废，带着旧结论当线索重新调研', async () => {
  const root = fixture();
  const steps = [...good(), use(['read', { path: 'notes/current.md' }]), submit('预热次数现在是 120。', [claim('notes/current.md', 3, '预热次数冻结为 120，采样 40 次。', '预热冻结为 120')])];
  const { eng, chat } = engine(root, steps);
  const first = await eng.search(Q);
  edit(root, 'notes/current.md', (s) => s.replace('冻结为 80', '冻结为 120'));
  const r = await eng.search(Q);
  assert.equal(r.source, 'refreshed');
  assert.equal(r.entry.id, first.entry.id);
  assert.equal(r.entry.revision, 2);
  assert.equal(r.entry.answer, '预热次数现在是 120。');
  const hintMsg = chat.calls.find((c, i) => i >= 2 && c.purpose === 'research').messages[1].content;
  assert.match(hintMsg, /已有的相关记录（可能已经过时/);
  assert.ok(hintMsg.includes('之前的结论：预热次数冻结为 80。'));
  assert.match(fmtSearch(r), /原来的词条已经过时，重新调研/);

  fs.rmSync(path.join(root, 'notes/current.md'));
  const { eng: eng2 } = engine(root, [submit('记录已经不在了。', [], '原来的文件被删了')]);
  const r2 = await eng2.search(Q);
  assert.equal(r2.source, 'refreshed');
  assert.equal(r2.entry.revision, 3);
});

test('fresh：明确要求重新调研时不用旧词条', async () => {
  const { eng, chat } = engine(fixture(), good());
  await eng.search(Q);
  const n = chat.count();
  const r = await eng.search(Q, { fresh: true });
  assert.equal(r.source, 'refreshed');
  assert.ok(chat.count() > n);
  assert.equal(r.entry.revision, 2);
});

test('flag：被标记有误的词条下次重新调研，原因交给模型，查完标记清掉', async () => {
  const { eng, chat } = engine(fixture(), good());
  const first = await eng.search(Q);
  assert.throws(() => eng.flag(first.entry.id, '  '), /请写明哪里不对/);
  assert.throws(() => eng.flag('w-0000000000', 'x'), /没有 w-0000000000/);
  eng.flag(first.entry.id, '80 是旧值，现在应该是 120');
  assert.ok(fmtOpen(eng.open(first.entry.id)).includes('这条词条被标记有误：80 是旧值'));
  const n = chat.calls.length;
  const r = await eng.search(Q);
  assert.equal(r.source, 'refreshed');
  assert.ok(chat.calls[n].messages[1].content.includes('有人指出这条记录有问题：80 是旧值，现在应该是 120'));
  assert.equal(r.entry.flag, null);
  assert.equal((await eng.search(Q)).source, 'hit');
});

test('换一种问法：由模型判断能不能用已有词条；能用就记下这种问法', async () => {
  const root = fixture();
  const first = engine(root, good());
  const e1 = (await first.eng.search(Q)).entry;
  const { eng, chat } = engine(root, good(), { match: () => e1.id });
  const r = await eng.search('预热的次数现在是多少');
  assert.equal(r.source, 'near');
  assert.equal(r.entry.id, e1.id);
  assert.equal(chat.count('match'), 1);
  assert.equal(chat.count('research'), 0);
  assert.match(fmtSearch(r), /注意：这是之前对另一种问法的调研，原问题是「预热次数是多少？」/);
  const again = await eng.search('预热的次数现在是多少？');
  assert.equal(again.source, 'hit', '第二次用这种问法，直接命中');
  assert.equal(chat.count('match'), 1, '不用再让模型判断');
  const sent = chat.calls.find((c) => c.purpose === 'match').messages;
  assert.match(sent[0].content, /对象不同.*都不算/);
  assert.ok(sent[1].content.includes(`${e1.id}｜问题：预热次数是多少？`));
});

test('换一种问法：模型说不是同一个问题、说不清、乱答，都按新问题处理', async () => {
  for (const match of [() => null, () => 'w-ffffffffff', () => 'yes', () => { throw new Error('boom'); }, () => ({ nested: 1 })]) {
    const root = fixture();
    await engine(root, good()).eng.search(Q);
    const { eng, chat } = engine(root, good(), { match });
    const r = await eng.search('预热的次数现在是多少');
    assert.equal(r.source, 'new', String(match));
    assert.notEqual(r.entry.id, idOf(Q));
    assert.equal(chat.count('research'), 2);
  }
});

test('换一种问法：字面上不像的问题根本不去打扰模型；关掉这个功能后一律当新问题', async () => {
  const root = fixture();
  await engine(root, good()).eng.search(Q);
  const a = engine(root, good(), { match: () => idOf(Q) });
  assert.equal((await a.eng.search('当前正式源码是哪个候选')).source, 'new');
  assert.equal(a.chat.count('match'), 0);
  const b = engine(root, good(), { match: () => idOf(Q), cfg: { nearMatch: false } });
  assert.equal((await b.eng.search('预热的次数现在是多少')).source, 'new');
  assert.equal(b.chat.count('match'), 0);
});

test('Wiki 是弱模型的记忆：调研新问题时，以前查过的相近问题的出处会当线索交给它', async () => {
  const root = fixture();
  const first = (await engine(root, good()).eng.search(Q)).entry;
  // 模型判断「不是同一个问题」，所以要新调研；但字面相近，旧词条的出处值得当线索
  const a = engine(root, good(), { match: () => null });
  const r = await a.eng.search('预热次数是什么时候改的？');
  assert.equal(r.source, 'new');
  const u = a.chat.calls.find((c) => c.purpose === 'research').messages[1].content;
  assert.ok(u.includes('已有的相关记录（可能已经过时，只当线索；要用就自己重新读原文确认）'));
  assert.ok(u.includes('以前查过的相近问题「预热次数是多少？」'));
  assert.ok(u.includes('- notes/current.md:3 预热冻结为 80'));
  assert.equal(r.entry.revision, 1, '是一条新词条，不是旧词条的新版本');
  assert.notEqual(r.entry.id, first.id);
  // 线索只是线索：新词条的出处照样要自己过核对，旧词条本身也没被动
  assert.equal(a.eng.open(first.id).revision, 1);
  // 被标记有误的词条不拿来当线索；关掉这个功能也不给；字面不像的也不给
  a.eng.flag(first.id, '有疑问');
  a.eng.flag(r.entry.id, '有疑问');
  const b = engine(root, good(), { match: () => null });
  await b.eng.search('预热次数为什么要改？');
  assert.ok(!b.chat.calls.find((c) => c.purpose === 'research').messages[1].content.includes('已有的相关记录'));
  const root2 = fixture();
  await engine(root2, good()).eng.search(Q);
  const c = engine(root2, good(), { match: () => null, cfg: { relatedHints: false } });
  await c.eng.search('预热次数是什么时候改的？');
  assert.ok(!c.chat.calls.find((x) => x.purpose === 'research').messages[1].content.includes('已有的相关记录'));
  const d = engine(root2, good());
  await d.eng.search('当前正式源码是哪个候选');
  assert.ok(!d.chat.calls.find((x) => x.purpose === 'research').messages[1].content.includes('已有的相关记录'));
});

test('核对不过的断言不进词条，并在返回里说明', async () => {
  const steps = [submit('预热是 80，02 最快 11.875 微秒。', [C1(), claim('notes/current.md', 5, '评测点 02 本地最快 11.875 微秒', '02 最快 11.875'), claim('.state/lab.json', 1, '"token": "whatever-long"', '密钥'), claim('notes/timing.md', 3, '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '波动降到 0.9%')])];
  const { eng } = engine(fixture(), steps);
  const r = await eng.search(Q);
  assert.equal(r.entry.claims.length, 1);
  assert.deepEqual(r.entry.dropped.map((d) => d.status), ['missing', 'bad_path', 'mismatch']);
  assert.deepEqual(r.entry.unsupported, ['11.875']);
  const text = fmtSearch(r);
  assert.ok(text.includes('注意：3 条断言的出处对不上，已剔除。'));
  assert.ok(text.includes('注意：结论里这些数字在它读过的资料里找不到，可能是它自己算的或者记错了：11.875。'));
  const full = fmtOpen(r.entry);
  assert.ok(full.includes('被剔除的断言：'));
  assert.ok(full.includes('（notes/current.md：原文里没有这段引用）'));
  assert.ok(full.includes('（notes/timing.md：里面的数字在出处里找不到 0.9）'));
});

test('结论里的数字：资料里有但没给出处的只在全文里提一句，资料里根本没有的在返回里警告', async () => {
  const steps = [use(['read', { path: 'notes/timing.md' }]), submit('预热冻结为 80；波动从 6% 降到 1.5%，t02 试过 40 时是 3.2%，折算每次 0.777 微秒。', [C1()])];
  const { eng } = engine(fixture(), steps);
  const r = await eng.search(Q);
  assert.deepEqual(r.entry.uncited, ['1.5', '3.2']);
  assert.deepEqual(r.entry.unsupported, ['0.777']);
  const text = fmtSearch(r);
  assert.ok(text.includes('在它读过的资料里找不到，可能是它自己算的或者记错了：0.777。'));
  assert.ok(!text.includes('1.5、3.2'), '资料里有的数不在默认返回里占地方');
  assert.ok(fmtOpen(r.entry).includes('结论里这些数字资料里有，但没有给出处，要用先核对：1.5、3.2。'));
  assert.deepEqual(eng.open(r.entry.id).uncited, ['1.5', '3.2'], '存进词条了');
});

test('目录型出处：进词条、按目录显示；目录里的东西没了，词条就作废', async () => {
  const root = fixture();
  const dirClaim = { text: '证据有 t01 和 t02 两批', path: 'evidence', start: 0, end: 0, quote: 't01/ t02/' };
  const { eng, chat } = engine(root, [use(['ls', { path: 'evidence' }]), submit('证据分 t01、t02 两批。', [dirClaim, C1()]), submit('现在只有 t01 一批。', [{ ...dirClaim, text: '证据只剩 t01', quote: 't01/' }])]);
  const r = await eng.search('证据有哪几批？');
  assert.deepEqual(r.entry.claims.map((c) => [c.path, c.kind || 'file', c.start]), [['evidence', 'dir', 0], ['notes/current.md', 'file', 3]]);
  const text = fmtSearch(r);
  assert.ok(text.includes('1. evidence/ 证据有 t01 和 t02 两批'));
  assert.ok(fmtOpen(r.entry).includes('目录里有：t01/ t02/'));
  assert.ok(fs.readFileSync(path.join(root, '.searchwiki', 'wiki', `${r.entry.id}.md`), 'utf8').includes('1. `evidence/` 证据有 t01 和 t02 两批\n   > 目录里有：t01/ t02/'));
  assert.equal((await eng.search('证据有哪几批？')).source, 'hit');
  assert.equal(eng.open(r.entry.id).claims[0].kind, 'dir', '重新读出来还是目录型');
  fs.rmSync(path.join(root, 'evidence', 't02'), { recursive: true });
  const n = chat.count();
  const again = await eng.search('证据有哪几批？');
  assert.equal(again.source, 'refreshed', 't02 没了，旧词条说的不再成立');
  assert.ok(chat.count() > n);
  assert.equal(again.entry.answer, '现在只有 t01 一批。');
});

test('一条出处都没核对过的结论：照样返回，但明说只能当线索，过一阵会重查', async () => {
  const steps = [submit('我猜是 80。', [claim('notes/current.md', 3, '这句话原文里没有的', '预热 80')])];
  const { eng, chat } = engine(fixture(), steps, { cfg: { negativeTtlSec: 600 } });
  const r = await eng.search(Q);
  assert.equal(r.entry.claims.length, 0);
  assert.ok(fmtSearch(r).includes('注意：这条结论没有任何核对通过的出处，只能当线索。'));
  assert.equal((await eng.search(Q)).source, 'hit', '短时间内再问，直接给');
  const n = chat.count();
  const e = eng.open(r.entry.id);
  e.updated = new Date(Date.now() - 3600 * 1000).toISOString();
  eng.wiki.put(e);
  assert.equal((await eng.search(Q)).source, 'refreshed', '过了时限就重查');
  assert.ok(chat.count() > n);
});

test('「没查到」也记下来，但不会永远说没有', async () => {
  const { eng } = engine(fixture(), [use(['grep', { pattern: 'xyz-foo' }]), submit('项目里没有找到 xyz-foo 这个候选。', [], '搜遍了也没有')], { cfg: { negativeTtlSec: 0 } });
  const a = await eng.search('xyz-foo 候选的结果是多少');
  assert.equal(a.source, 'new');
  assert.ok(fmtSearch(a).includes('没查清的：搜遍了也没有'));
  assert.equal((await eng.search('xyz-foo 候选的结果是多少')).source, 'refreshed', '时限为 0 时每次都重查');
});

test('之后才出现的新命中：词条照给，同时提醒结论可能不完整', async () => {
  const root = fixture();
  const { eng, chat } = engine(root, good());
  await eng.search(Q);
  assert.deepEqual((await eng.search(Q)).news, []);
  writeTree(root, { 'evidence/t03/plan.json': '{\n  "warmup": 120\n}\n' });
  edit(root, 'evidence/t01/plan.json', (s) => s.replace('"sample": 40', '"sample": 40,\n  "warmup2": 1'));
  const n = chat.calls.length;
  const r = await eng.search(Q);
  assert.equal(r.source, 'hit');
  assert.deepEqual(r.news.map((x) => x.file).sort(), ['evidence/t01/plan.json', 'evidence/t03/plan.json']);
  assert.equal(chat.calls.length, n, '这一步不调用模型');
  assert.match(fmtSearch(r), /同样的检索式又多了这些命中，结论可能不完整：.*evidence\/t03\/plan\.json/);
  const off = engine(root, good(), { cfg: { checkNewHits: false } });
  assert.deepEqual((await off.eng.search(Q)).news, []);
});

test('调研失败：不存词条，把碰到过的文件交给提问的人', async () => {
  const root = fixture();
  const { eng } = engine(root, [use(['grep', { pattern: 'warmup' }], ['read', { path: 'notes/timing.md' }]), new SwError('模型接口返回 500')]);
  const r = await eng.search(Q);
  assert.equal(r.source, 'error');
  assert.equal(r.error, '模型接口返回 500');
  assert.ok(r.leads.includes('notes/timing.md') && r.leads.includes('tools/run.py'));
  assert.equal(eng.list().length, 0);
  assert.match(fmtSearch(r), /^调研没有完成：模型接口返回 500\n已经碰到的相关文件，可以自己去看：\n {2}notes\/timing\.md/);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0, '失败之后占位要放开');
  const ok = engine(root, good());
  assert.equal((await ok.eng.search(Q)).source, 'new', '下次还能正常调研');
});

test('模型交了一份空的答复：按调研失败处理，不存成词条', async () => {
  for (const blank of [submit('', []), submit('   ', [], '没查到什么'), { content: '' }]) {
    const { eng } = engine(fixture(), [use(['grep', { pattern: 'warmup' }]), blank], { cfg: { rounds: 1 } });
    const r = await eng.search(Q);
    assert.equal(r.source, 'error');
    assert.match(r.error, /空的答复|没有提交结果/);
    assert.ok(r.leads.includes('tools/run.py'), '碰到过的文件照样交给提问的人');
    assert.equal(eng.list().length, 0);
  }
  // 三路里有一路交了空的，不影响另外两路
  let n = 0;
  const chat = async (req) => (req.purpose !== 'research' ? { message: { content: '{"id":null}' }, usage: {}, ms: 1 } : { message: n++ === 1 ? submit('', []) : submit('预热次数冻结为 80。', [C1()]), usage: {}, ms: 1 });
  const eng = new Engine({ root: fixture(), chat, cfg: { workers: 3 } });
  const r = await eng.search(Q);
  assert.equal(r.source, 'new');
  assert.equal(r.entry.answer, '预热次数冻结为 80。');
  assert.equal(r.entry.stat.failed, 1);
});

test('几路并行：取出处最多的一路做主，别的路查到的补进来，并记下几路都查到的', async () => {
  const root = fixture();
  let n = 0;
  const chat = async (req) => {
    if (req.purpose !== 'research') return { message: { content: '{"id":null}' }, usage: {}, ms: 1 };
    const seed = req.messages[1].content;
    n++;
    if (seed.includes('先从原始记录入手')) return { message: submit('从证据看是 80。', [C1(), claim('evidence/t01/plan.json', 2, '"warmup": 80,', 't01 用的是 80')]), usage: {}, ms: 5 };
    if (seed.includes('先用 grep')) throw new SwError('这一路的接口挂了');
    return { message: submit('预热次数冻结为 80。', [C1(), C2(), claim('tools/run.py', 3, 'warm = cfg.get("warmup", 20)', '脚本里缺省是 20')]), usage: {}, ms: 5 };
  };
  const eng = new Engine({ root, chat, cfg: { workers: 3 } });
  const r = await eng.search(Q);
  assert.equal(n, 3);
  assert.equal(r.entry.answer, '预热次数冻结为 80。');
  assert.equal(r.entry.stat.workers, 3);
  assert.equal(r.entry.stat.failed, 1);
  assert.deepEqual(r.entry.claims.map((c) => [c.path, c.support, !!c.extra]), [['notes/current.md', 2, false], ['notes/timing.md', 1, false], ['tools/run.py', 1, false], ['evidence/t01/plan.json', 1, true]]);
  assert.match(fmtSearch(r), /notes\/current\.md:3 预热冻结为 80〔文件改于 \d\d-\d\d〕（2 路都查到）/);
  const allFail = new Engine({ root: fixture(), chat: async () => { throw new SwError('全挂了'); }, cfg: { workers: 3 } });
  assert.equal((await allFail.search(Q)).error, '全挂了');
});

test('详查：多派几路、多查两轮；普通调研的词条不够详查用，详查过的词条普通提问也能用', async () => {
  const seen = [];
  const chat = async (req) => {
    if (req.purpose !== 'research') return { message: { content: '{"id":null}' }, usage: {}, ms: 1 };
    seen.push(req.messages[0].content.match(/最多 (\d+) 轮/)[1]);
    return { message: submit('预热次数冻结为 80。', [C1()]), usage: {}, ms: 1 };
  };
  const eng = new Engine({ root: fixture(), chat, cfg: { rounds: 3 } });
  const a = await eng.search(Q);
  assert.deepEqual(seen, ['3']);
  assert.equal(a.entry.thorough, undefined);
  assert.ok(!fmtSearch(a).includes('详查'));
  const b = await eng.search(Q, { thorough: true });
  assert.equal(b.source, 'refreshed', '已有的词条是普通调研的，要求详查时重新查');
  assert.deepEqual(seen.slice(1), ['5'], '还是一路，多查两轮。默认不多派：真实项目上 3 路的详查一次读入 38 万 token，多出来的两路没有让答案更对');
  assert.equal(b.entry.thorough, true);
  assert.equal(b.entry.stat.workers, 1);
  assert.equal(b.entry.revision, 2);
  assert.match(fmtSearch(b), /重新调研，用时 .*（详查）/);
  // 想要原来的「3 路各多查两轮」，在配置里写 thoroughWorkers
  const eng3 = new Engine({ root: fixture(), chat, cfg: { rounds: 3, thoroughWorkers: 3 } });
  const t3 = await eng3.search(Q, { thorough: true });
  assert.deepEqual(seen.slice(-3), ['5', '5', '5']);
  assert.equal(t3.entry.stat.workers, 3);
  assert.match(fmtSearch(t3), /（详查，3 路）/);
  assert.equal((await new Engine({ root: fixture(), chat, cfg: { thoroughWorkers: 99 } }).search(Q, { thorough: true })).entry.stat.workers, 4, '最多 4 路');
  const n = seen.length;
  assert.equal((await eng.search(Q)).source, 'hit', '详查过的词条，普通提问直接用');
  assert.equal((await eng.search(Q, { thorough: true })).source, 'hit', '再要求详查也不用重查');
  assert.equal(seen.length, n);
  assert.equal(eng.open(b.entry.id).thorough, true, '存进词条了');
  // 配置里本来就派 4 路的，详查不会反而减成 3 路
  const eng4 = new Engine({ root: fixture(), chat, cfg: { workers: 4, rounds: 2 } });
  assert.equal((await eng4.search(Q, { thorough: true })).entry.stat.workers, 4);
  assert.deepEqual(seen.slice(-4), ['4', '4', '4', '4']);
  // 默认轮数
  const d = new Engine({ root: fixture(), chat });
  await d.search(Q);
  assert.equal(seen.at(-1), '3');
});

test('同一个问题同时问两次：只调研一次，另一边等结果', async () => {
  const root = fixture();
  let started = 0;
  const slow = async (req) => {
    if (req.purpose !== 'research') return { message: { content: '{"id":null}' }, usage: {}, ms: 1 };
    started++;
    await new Promise((r) => setTimeout(r, 300));
    return { message: submit('预热次数冻结为 80。', [C1()]), usage: {}, ms: 300 };
  };
  const a = new Engine({ root, chat: slow });
  const b = new Engine({ root, chat: slow });
  const [ra, rb] = await Promise.all([a.search(Q), b.search(Q)]);
  assert.equal(started, 1, '只有一边真的去调研了');
  assert.deepEqual([ra.source, rb.source].sort(), ['hit', 'new']);
  assert.equal(a.list().length, 1);
  const [x, y] = await Promise.all([a.search('问题甲是什么'), b.search('问题乙是什么')]);
  assert.equal(started, 3, '不同的问题互不等待');
  assert.notEqual(x.entry.id, y.entry.id);
});

test('弱模型想拿 Wiki 自己当出处：通不过', async () => {
  const root = fixture();
  const { eng } = engine(root, good());
  const first = await eng.search(Q);
  const self = `.searchwiki/wiki/${first.entry.id}.md`;
  const tricky = engine(root, [use(['read', { path: self }], ['grep', { pattern: '预热', path: '.searchwiki' }], ['glob', { pattern: '.searchwiki/**' }]), submit('Wiki 里说是 80。', [claim(self, 5, '预热次数冻结为 80。', '照抄旧词条')])]);
  const r = await tricky.eng.search('另一个问题：采样用的预热值是多少');
  assert.equal(r.entry.claims.length, 0);
  assert.deepEqual(r.entry.dropped.map((d) => d.status), ['bad_path']);
  assert.ok(!tricky.chat.seen().includes('调研于'), '调研时读不到 Wiki 里的内容');
});

test('词条文件被弄坏或被人改过：不照单全收', async () => {
  const root = fixture();
  const { eng, chat } = engine(root, good());
  const first = await eng.search(Q);
  const file = path.join(root, '.searchwiki', 'entries', `${first.entry.id}.json`);
  fs.writeFileSync(file, '{"id": 半截');
  assert.equal((await eng.search(Q)).source, 'new', '坏文件当没有，重新调研后覆盖');
  // 有人把词条改成指向项目外面的文件
  const e = JSON.parse(fs.readFileSync(file, 'utf8'));
  e.claims = [{ text: '外面的文件', path: '../../../Windows/win.ini', start: 1, end: 1, quote: '; for 16-bit app support' }];
  fs.writeFileSync(file, JSON.stringify(e));
  const n = chat.count();
  const r = await eng.search(Q);
  assert.equal(r.source, 'refreshed', '引用核对不过，重新调研');
  assert.ok(chat.count() > n);
  assert.ok(r.entry.claims.every((c) => !c.path.includes('..')));
});

test('问题为空、太长、不是字符串时直接拒绝；配置文件写坏了说清楚是哪个文件', async () => {
  const root = fixture();
  const { eng } = engine(root, good());
  for (const q of ['', '   ', null, undefined, '\n\t']) await assert.rejects(eng.search(q), /问题不能为空/);
  await assert.rejects(eng.search('长'.repeat(1001)), /问题太长/);
  assert.equal((await eng.search(12345)).source, 'new', '数字当成字符串处理');
  assert.throws(() => eng.open('w-0000000000'), SwError);
  assert.throws(() => eng.open('../../x'), SwError);
  assert.throws(() => eng.open(null), SwError);
  const home = tmpRoot('sw-home-');
  fs.writeFileSync(path.join(home, 'config.json'), '{ rounds: 3 ');
  assert.throws(() => new Engine({ root, home, chat: async () => ({}) }), /配置文件不是合法的 JSON：.*config\.json/);
  assert.throws(() => new Engine({ root: path.join(root, 'nope'), chat: async () => ({}) }), /项目目录不存在/);
});

test('配置：文件里的设置生效，Wiki 可以放在项目外面', async () => {
  const root = fixture({ 'evidence/chat-review/a.md': '预热次数的私下讨论\n' });
  const home = tmpRoot('sw-home-');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ rounds: 1, deny: ['chat'], map: '笔记在 notes。' }));
  const chat = scripted([use(['read', { path: 'evidence/chat-review/a.md' }], ['grep', { pattern: '私下' }]), submit('预热次数冻结为 80。', [C1()])]);
  const eng = new Engine({ root, home, chat });
  const r = await eng.search(Q);
  assert.equal(r.source, 'new');
  assert.ok(!fs.existsSync(path.join(root, '.searchwiki')), '项目目录里不留东西');
  assert.ok(fs.existsSync(path.join(home, 'entries', `${r.entry.id}.json`)));
  assert.match(chat.calls[0].messages[0].content, /最多 1 轮/);
  assert.match(chat.calls[0].messages[1].content, /^项目说明：\n笔记在 notes。/);
  assert.ok(!chat.seen().includes('私下讨论'));
  assert.deepEqual(chat.calls[1].tools, ['submit'], '只给一轮，第二次请求就只让提交');
});

test('list 和 lint：列出词条，找出引用已经对不上的', async () => {
  const root = fixture();
  const { eng } = engine(root, [submit('预热次数冻结为 80。', [C1()]), submit('从 20 改到 80。', [C2()])]);
  assert.equal(fmtList(eng.list()), 'Wiki 里还没有词条。');
  await eng.search(Q);
  await eng.search('预热是怎么改的');
  assert.match(fmtList(eng.list()), /^共 2 条：\n\[w-/);
  assert.match(fmtLint(eng.lint()), /^核对了 2 条词条，0 条有问题。$/);
  edit(root, 'notes/timing.md', (s) => s.replace('1.5%', '2.5%'));
  eng.flag(idOf(Q), '有疑问');
  const out = fmtLint(eng.lint());
  assert.match(out, /^核对了 2 条词条，2 条有问题。/);
  assert.match(out, /预热是怎么改的：1 条引用已经对不上/);
  assert.match(out, /预热次数是多少？：被标记有误/);
});
