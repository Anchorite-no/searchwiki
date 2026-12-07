// Wiki 存储的测试：词条读写、目录生成、坏文件、占位锁。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Wiki, normQ, idOf, similarity, renderEntry } from '../lib/wiki.mjs';
import { SwError } from '../lib/scope.mjs';
import { tmpRoot } from '../test-support/helpers.mjs';

const entry = (question, over = {}) => ({
  id: idOf(question), question, aliases: [], answer: '结论。',
  claims: [{ text: '一条事实', path: 'notes/a.md', start: 3, end: 3, quote: '原文的一句话' }],
  gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {},
  created: '2026-11-10T10:00:00.000Z', updated: '2026-11-10T10:00:00.000Z', revision: 1, flag: null, ...over,
});

test('问题的规范化：空白、结尾标点、大小写、全角半角不同算同一个问题', () => {
  const same = ['预热次数是多少？', ' 预热次数是多少 ', '预热次数是多少?', '预热次数是多少。', '预热次数是多少？？', '预热次数是多少\n', '预热次数是多少 ?'];
  assert.equal(new Set(same.map(idOf)).size, 1);
  assert.equal(idOf('Warmup 是多少'), idOf('warmup  是多少'));
  assert.equal(idOf('ＣＡＳＥ０２ 最快多少'), idOf('case02 最快多少'));
  assert.notEqual(idOf('评测点 02 最快多少'), idOf('评测点 04 最快多少'));
  assert.notEqual(idOf('预热次数是多少'), idOf('采样次数是多少'));
  assert.match(idOf(''), /^w-[0-9a-f]{10}$/);
  assert.equal(normQ('  A  b？ '), 'a b');
});

test('字面相近度：同一个问题是 1，无关的接近 0', () => {
  assert.equal(similarity('预热次数是多少', '预热次数是多少？'), 1);
  assert.ok(similarity('评测点 02 本地最快是多少', '评测点 04 本地最快是多少') > 0.5, '只差一个编号，字面很像，所以不能只靠字面');
  assert.ok(similarity('预热次数是多少', '当前正式源码是哪个候选') < 0.1);
  assert.equal(similarity('', '预热'), 0);
  assert.equal(similarity('a', 'a'), 1);
});

test('词条：写进去读出来一样，并生成 Markdown 和目录', () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const e = entry('预热次数是多少');
  w.put(e);
  assert.deepEqual(w.get(e.id), e);
  assert.deepEqual(w.all(), [e]);
  const md = fs.readFileSync(path.join(home, 'wiki', `${e.id}.md`), 'utf8');
  assert.match(md, /^# 预热次数是多少\n/);
  assert.ok(md.includes('1. `notes/a.md:3` 一条事实\n   > 原文的一句话'));
  const index = fs.readFileSync(path.join(home, 'wiki', 'index.md'), 'utf8');
  assert.ok(index.includes(`- [${e.id}](${e.id}.md) 预热次数是多少`));
  assert.equal(w.get('w-0000000000'), null);
  assert.equal(fs.readdirSync(path.join(home, 'entries')).filter((n) => n.endsWith('.tmp')).length, 0, '不留临时文件');
});

test('词条：坏文件、半截文件、别人的文件都当没有，不让整个 Wiki 读不出来', () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const good = entry('问题一');
  w.put(good);
  const dir = path.join(home, 'entries');
  fs.writeFileSync(path.join(dir, 'w-1111111111.json'), '{"id":"w-1111111111","question":"半截');
  fs.writeFileSync(path.join(dir, 'w-2222222222.json'), '[]');
  fs.writeFileSync(path.join(dir, 'w-3333333333.json'), JSON.stringify({ id: 'w-9999999999', question: 'id 和文件名对不上', claims: [] }));
  fs.writeFileSync(path.join(dir, 'w-4444444444.json'), JSON.stringify({ id: 'w-4444444444', question: '缺字段' }));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'w-5555555555.json.123.abcd.tmp'), '{');
  fs.mkdirSync(path.join(dir, 'w-6666666666.json'));
  assert.deepEqual(w.all().map((e) => e.id), [good.id]);
  assert.equal(w.get('w-1111111111'), null);
  w.reindex();
  assert.match(fs.readFileSync(path.join(home, 'wiki', 'index.md'), 'utf8'), /共 1 条/);
});

test('词条：编号格式不对的一律拒绝，不会被当成路径', () => {
  const w = new Wiki(tmpRoot('sw-wiki-'));
  for (const id of ['../../x', 'w-../..', '..\\..\\x', 'w-123', 'w-zzzzzzzzzz', '', null, undefined, 'w-1234567890/../x', 'W-1234567890']) {
    assert.equal(w.get(id), null, String(id));
    assert.throws(() => w.file(id), SwError);
  }
  assert.throws(() => w.flag('../../x', '原因'), SwError);
  assert.throws(() => w.flag('w-0000000000', '原因'), /没有 w-0000000000/);
});

test('词条：Markdown 和目录被删掉后，下次写入会重建', () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  w.put(entry('问题一'));
  fs.rmSync(path.join(home, 'wiki'), { recursive: true });
  const w2 = new Wiki(home);
  w2.put(entry('问题二'));
  const index = fs.readFileSync(path.join(home, 'wiki', 'index.md'), 'utf8');
  assert.match(index, /共 2 条/);
});

test('词条：别的问法登记之后能直接找到', () => {
  const w = new Wiki(tmpRoot('sw-wiki-'));
  const e = entry('预热次数是多少', { aliases: [normQ('warmup 设成了几')] });
  w.put(e);
  assert.equal(w.findExact('Warmup 设成了几？').id, e.id);
  assert.equal(w.findExact('预热次数是多少。').id, e.id);
  assert.equal(w.findExact('采样次数是多少'), null);
  assert.deepEqual(w.candidates('预热的次数是多少').map((c) => c.entry.id), [e.id]);
  assert.deepEqual(w.candidates('当前正式源码是哪个候选'), []);
});

test('词条的 Markdown：多行引用、标记、剔除说明都写得出来', () => {
  const md = renderEntry(entry('问题', { claims: [{ text: '事实', path: 'a.h', start: 2, end: 4, quote: 'line1\nline2' }], gaps: '有一处没查清', dropped: [{ text: 'x', path: 'p', status: 'missing' }], unsupported: ['12.5'], flag: { reason: '结论反了', time: '2026-11-10T11:00:00.000Z' } }));
  assert.ok(md.includes('`a.h:2-4` 事实\n   > line1\n   > line2'));
  assert.ok(md.includes('已被标记有误：结论反了'));
  assert.ok(md.includes('## 没查清的\n\n有一处没查清'));
  assert.ok(md.includes('1 条断言的出处对不上'));
  assert.ok(md.includes('这些数字在它读过的资料里找不到：12.5'));
});

test('占位：同一个问题同时只有一方在调研，另一方等它放开', async () => {
  const w = new Wiki(tmpRoot('sw-wiki-'));
  const id = idOf('问题');
  const a = await w.lock(id);
  assert.equal(a.waited, false);
  let got = false;
  const p = w.lock(id).then((b) => { got = true; return b; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(got, false, '第一方没放开之前，第二方拿不到');
  a.release();
  const b = await p;
  assert.equal(b.waited, true);
  b.release();
  a.release(); // 多放一次不出错
  const c = await w.lock(id);
  assert.equal(c.waited, false);
  c.release();
  const other = await w.lock(idOf('另一个问题'));
  other.release();
});

test('占位：占着的进程已经不在了，别人可以接手', async () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const id = idOf('问题');
  fs.writeFileSync(path.join(home, 'pending', `${id}.lock`), JSON.stringify({ pid: 2 ** 22 + 12345, time: Date.now() }));
  const t0 = Date.now();
  const a = await w.lock(id);
  assert.ok(Date.now() - t0 < 2000);
  a.release();
});

test('占位：占了太久的、内容坏掉的占位文件都不会让人永远等下去', async () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const id = idOf('问题');
  const p = path.join(home, 'pending', `${id}.lock`);
  // 进程还在（就是本进程），但占的时间早就超过上限
  fs.writeFileSync(p, JSON.stringify({ pid: process.pid, time: Date.now() - 10 * 60 * 1000 }));
  (await w.lock(id, { staleMs: 60000 })).release();
  // 内容不是 JSON（写到一半机器断电之类）
  fs.writeFileSync(p, '{"pid":');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(p, old, old);
  (await w.lock(id, { staleMs: 60000, waitMs: 3000 })).release();
  // 内容是合法 JSON 但不是我们写的格式
  fs.writeFileSync(p, '"hello"');
  fs.utimesSync(p, old, old);
  (await w.lock(id, { staleMs: 60000, waitMs: 3000 })).release();
});

test('占位：等到上限还拿不到就不等了，放行让调用的人自己去查，也不动别人的占位', async () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const id = idOf('问题');
  const a = await w.lock(id);
  const t0 = Date.now();
  const b = await w.lock(id, { waitMs: 400 });
  assert.equal(b.timedOut, true);
  assert.ok(Date.now() - t0 < 3000);
  b.release();
  assert.ok(fs.existsSync(path.join(home, 'pending', `${id}.lock`)), '放行的一方不能把真正占着的一方的占位删掉');
  a.release();
  assert.ok(!fs.existsSync(path.join(home, 'pending', `${id}.lock`)));
});

test('标记和日志', () => {
  const home = tmpRoot('sw-wiki-');
  const w = new Wiki(home);
  const e = entry('问题');
  w.put(e);
  const f = w.flag(e.id, '结论反了');
  assert.equal(f.flag.reason, '结论反了');
  assert.equal(w.get(e.id).flag.reason, '结论反了');
  assert.equal(w.flag(e.id, 'x'.repeat(2000)).flag.reason.length, 500);
  const log = fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l) => l.event), ['flag', 'flag']);
});
