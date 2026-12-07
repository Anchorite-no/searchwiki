// 「记下来的答案过时了」的测试。引用核对只管原文还在不在，管不了之后又有了新的：
// 项目里多了一批更快的实验，旧词条的每条引用都还对得上，结论却已经不对了。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Scope } from '../lib/scope.mjs';
import { makeTools, probeFiles } from '../lib/tools.mjs';
import { fixture, engine, use, submit, claim, writeTree } from '../test-support/helpers.mjs';

const RUNS = { 'runs/r1/summary.json': '{\n  "cost": 7.5\n}\n', 'runs/r2/summary.json': '{\n  "cost": 3.2\n}\n', 'runs/r3/summary.json': '{\n  "cost": 5.1\n}\n' };
const SORTED = { pattern: '"cost": ([0-9.]+)', path: 'runs', sort: 'asc' };
const answer = (run, v) => submit(`垫底的是 ${run}，耗时 ${v}。`, [claim(`runs/${run}/summary.json`, 2, `"cost": ${v}`, `${run} 耗时 ${v}`)]);
const lastAsk = (chat) => chat.calls.filter((c) => c.purpose === 'research').at(-1).messages[1].content;

test('排过序的检索式记下当时排在最前的是谁', async () => {
  const kit = makeTools(new Scope(fixture(RUNS)));
  await kit.call('grep', SORTED);
  assert.deepEqual(kit.probes[0].sort, 'asc');
  assert.deepEqual(kit.probes[0].top, { file: 'runs/r2/summary.json', line: 2, v: 3.2 });
  await kit.call('grep', { pattern: '"cost"', path: 'runs' });
  assert.ok(!('top' in kit.probes[1]) && !('sort' in kit.probes[1]), '没排序的不记');
  // 重跑：给出现在排在最前的
  const root = fixture(RUNS);
  const before = await probeFiles(new Scope(root), { ...SORTED, glob: null });
  assert.equal(before.top.file, 'runs/r2/summary.json');
  writeTree(root, { 'runs/r4/summary.json': '{\n  "cost": 1.5\n}\n' });
  assert.deepEqual((await probeFiles(new Scope(root), { ...SORTED, glob: null })).top, { file: 'runs/r4/summary.json', line: 2, v: 1.5 });
});

test('把分组的括号写成 \\( \\) 而没命中时，带排序的搜索按分组再试一次', async () => {
  const kit = makeTools(new Scope(fixture(RUNS)));
  const out = await kit.call('grep', { pattern: '"cost": \\(([0-9.]+)\\)', path: 'runs', sort: 'asc' });
  assert.match(out, /^检索式里的 \\\( 和 \\\) 按分组用了。共 3 处命中，分布在 3 个文件。按每处命中里的数值从小到大排/);
  assert.ok(out.includes('\nruns/r2/summary.json:2:  "cost": 3.2\nruns/r3/summary.json:2:  "cost": 5.1\n'));
  assert.equal(kit.probes[0].pattern, '"cost": (([0-9.]+))', '记下来的是改过之后的写法，以后重跑用的也是它');
  // 不带排序时不动它：那可能真的是要找字面上的括号
  assert.match(await kit.call('grep', { pattern: '"cost": \\(([0-9.]+)\\)', path: 'runs' }), /^没有命中。这个范围里有 3 个文件/);
  // 文件里真有字面的括号时，本来就能命中，不会多此一举
  const lit = makeTools(new Scope(fixture({ 'p/a.txt': 'f(12) ok\nf(7) ok\n' })));
  assert.match(await lit.call('grep', { pattern: 'f\\(([0-9]+)\\)', path: 'p', sort: 'asc' }), /^共 2 处命中.*\np\/a\.txt:2:f\(7\) ok\n/);
});

test('多了一批更快的：排在最前的换了，旧词条不能接着用，带着「哪里变了」重新调研', async () => {
  const root = fixture(RUNS);
  const { eng, chat } = engine(root, [use(['grep', SORTED]), answer('r2', 3.2), use(['grep', SORTED]), answer('r4', 1.5)]);
  const Q = '耗时垫底的是谁？';
  const first = await eng.search(Q);
  assert.equal(first.source, 'new');
  assert.deepEqual(first.entry.probes[0].top, { file: 'runs/r2/summary.json', line: 2, v: 3.2 }, '第一名存进了词条');
  assert.equal((await eng.search(Q)).source, 'hit');
  assert.equal(chat.count(), 2, '没变的时候直接用词条');
  // 多了一批不是最快的：第一名没换，词条照用，只提醒同样的检索式有了新命中
  writeTree(root, { 'runs/r5/summary.json': '{\n  "cost": 9.9\n}\n' });
  const still = await eng.search(Q);
  assert.equal(still.source, 'hit');
  assert.deepEqual(still.news.map((n) => n.file), ['runs/r5/summary.json']);
  // 多了一批更快的：每条引用都还对得上，但结论已经不对了
  writeTree(root, { 'runs/r4/summary.json': '{\n  "cost": 1.5\n}\n' });
  assert.equal(eng.lint().find((r) => r.id === first.entry.id).broken, 0, '引用核对发现不了这种变化');
  const again = await eng.search(Q);
  assert.equal(again.source, 'refreshed');
  assert.equal(again.entry.answer, '垫底的是 r4，耗时 1.5。');
  assert.equal(again.entry.revision, 2);
  const told = lastAsk(chat);
  assert.ok(told.includes('上次调研之后情况有变，之前的结论多半要改：'), told);
  assert.ok(told.includes('检索式 "\\"cost\\": ([0-9.]+)"'.replace(/\\"/g, '"')) && told.includes('上次排在最前的是 runs/r2/summary.json:2（3.2），现在是 runs/r4/summary.json:2（1.5）。'));
  assert.ok(told.includes('当时管用的检索式：\n- grep "\\"cost\\": ([0-9.]+)"，范围 runs，sort 是 asc'.replace(/\\"/g, '"')), '当时怎么找到的也交给它，不用再摸索');
  assert.equal((await eng.search(Q)).source, 'hit', '重查之后的词条记的是新的第一名');
  // 第一名所在的文件没了，也算变了
  fs.rmSync(path.join(root, 'runs/r4'), { recursive: true });
  fs.rmSync(path.join(root, 'runs/r5'), { recursive: true });
  assert.notEqual((await eng.search(Q)).source, 'hit');
});

test('问的是现状或者要列全：当时的检索式有了新命中就重新调研；别的问题只提醒', async () => {
  const CUR = '预热次数冻结为 80，采样 40 次。';
  const steps = () => [use(['grep', { pattern: 'warmup' }]), submit('预热次数冻结为 80。', [claim('notes/current.md', 3, CUR, '预热冻结为 80')])];
  for (const [q, state] of [['预热次数现在是多少？', true], ['一共有哪些地方设了预热次数？', true], ['预热次数是多少？', false]]) {
    const root = fixture();
    const { eng, chat } = engine(root, steps());
    await eng.search(q);
    assert.equal((await eng.search(q)).source, 'hit', q);
    writeTree(root, { 'notes/extra.md': '# 更正\n\nwarmup 后来改成 120 了。\n' });
    const r = await eng.search(q);
    if (state) {
      assert.equal(r.source, 'refreshed', q);
      assert.ok(lastAsk(chat).includes('这些文件是上次调研之后才有命中的，先看它们：notes/extra.md'), q);
    } else {
      assert.equal(r.source, 'hit', q);
      assert.deepEqual(r.news.map((n) => n.file), ['notes/extra.md']);
      assert.equal(chat.count(), 2, '没有再调研');
    }
  }
});

test('兜底：问现状的词条放久了就重查，别的问题不受影响', async () => {
  const CUR = '预热次数冻结为 80，采样 40 次。';
  const steps = () => [submit('预热次数冻结为 80。', [claim('notes/current.md', 3, CUR, '预热冻结为 80')])];
  const age = (root, id, sec) => { const f = path.join(root, '.searchwiki', 'entries', `${id}.json`); const e = JSON.parse(fs.readFileSync(f, 'utf8')); e.updated = new Date(Date.now() - sec * 1000).toISOString(); fs.writeFileSync(f, JSON.stringify(e)); };
  const root = fixture();
  const { eng, chat } = engine(root, steps(), { cfg: { stateTtlSec: 3600 } });
  const a = await eng.search('预热次数现在是多少？');
  const b = await eng.search('预热次数是多少？');
  age(root, a.entry.id, 1800);
  age(root, b.entry.id, 1800);
  assert.equal((await eng.search('预热次数现在是多少？')).source, 'hit', '还没到时间');
  age(root, a.entry.id, 7200);
  age(root, b.entry.id, 7200);
  assert.equal((await eng.search('预热次数现在是多少？')).source, 'refreshed');
  assert.ok(lastAsk(chat).includes('上次调研已经过去比较久了，问的又是会变的事。'));
  assert.equal((await eng.search('预热次数是多少？')).source, 'hit', '不是问现状的，放多久都照用');
});

test('词条文件里排序的记录被改坏：当成没排过序，不出错', async () => {
  const root = fixture(RUNS);
  const { eng } = engine(root, [use(['grep', SORTED]), answer('r2', 3.2)]);
  const first = await eng.search('耗时垫底的是谁？');
  const f = path.join(root, '.searchwiki', 'entries', `${first.entry.id}.json`);
  for (const top of ['x', null, { file: 5, line: 2, v: 3.2 }, { file: 'runs/r2/summary.json', line: 'a', v: 3.2 }, { file: 'runs/r2/summary.json', line: 2, v: 'NaN' }]) {
    const e = JSON.parse(fs.readFileSync(f, 'utf8'));
    e.probes[0].top = top;
    fs.writeFileSync(f, JSON.stringify(e));
    const r = await eng.search('耗时垫底的是谁？');
    assert.equal(r.source, 'hit', JSON.stringify(top));
    assert.ok(!('top' in r.entry.probes[0]));
  }
});
