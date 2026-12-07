// 压力测试：几个进程同时折腾同一个 Wiki 目录，最后东西不能坏、不能丢、不能留垃圾。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wiki, idOf } from '../lib/wiki.mjs';
import { tmpRoot } from '../test-support/helpers.mjs';

const WORKER = fileURLToPath(new URL('../test-support/stress-worker.mjs', import.meta.url));

function worker(home, seed, n) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [WORKER, home, String(seed), String(n)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`进程 ${seed} 退出码 ${code}：${err}`))));
  });
}

test('压力：8 个进程同时写同一个 Wiki，词条不坏不丢，占位期间的计数一次不少', { timeout: 180000 }, async () => {
  const home = tmpRoot('sw-stress-');
  const w = new Wiki(home);
  const now = new Date().toISOString();
  w.put({ id: idOf('计数器'), question: '计数器', aliases: [], answer: '', claims: [], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: { count: 0 }, created: now, updated: now, revision: 1, flag: null });
  const P = 8;
  const N = 60;
  const stats = await Promise.all(Array.from({ length: P }, (_, i) => worker(home, i + 1, N)));

  const files = fs.readdirSync(path.join(home, 'entries'));
  assert.deepEqual(files.filter((f) => !f.endsWith('.json')), [], '不留临时文件');
  const all = w.all();
  assert.equal(all.length, files.length, '每个词条文件都读得出来，没有写坏的');
  assert.deepEqual(fs.readdirSync(path.join(home, 'pending')), [], '占位都放开了');
  assert.deepEqual(fs.readdirSync(path.join(home, 'wiki')).filter((f) => f.endsWith('.tmp')), []);

  stats.forEach((s, i) => {
    const mine = all.filter((e) => e.question.startsWith(`进程 ${i + 1} 的问题 `)).length;
    assert.equal(mine, s.own, `进程 ${i + 1} 写了 ${s.own} 条自己的词条，磁盘上有 ${mine} 条`);
    assert.equal(s.lost, 0, `进程 ${i + 1} 有 ${s.lost} 次在占位之后读不到计数器`);
  });
  const shared = all.filter((e) => e.question.startsWith('共享问题 '));
  assert.ok(shared.length >= 1 && shared.length <= 4);
  for (const e of shared) assert.match(e.answer, /^进程 \d+：(填充){2000}$/, '抢着写的词条是某一个进程写的完整内容，不是几个进程的内容掺在一起');

  const total = stats.reduce((a, s) => a + s.locked, 0);
  assert.ok(total > 20, '确实有不少次占位');
  assert.equal(w.get(idOf('计数器')).stat.count, total, '占位期间的读改写一次都没被别人冲掉');

  w.reindex();
  const index = fs.readFileSync(path.join(home, 'wiki', 'index.md'), 'utf8');
  assert.match(index, new RegExp(`共 ${all.length} 条`));
});

test('压力：进程正把一条词条写到一半时被杀掉，原来的词条还在，不会变成半截文件', { timeout: 120000 }, async () => {
  // 这一条是专门守「先写临时文件再改名」的。之前只靠下面那条随机杀进程的测试，
  // 把写入改成直接覆盖也有一半机会通过（故意改坏代码的检查第二遍没发现它）。
  const home = tmpRoot('sw-stress-');
  const w = new Wiki(home);
  const id = idOf('大词条');
  const file = path.join(home, 'entries', `${id}.json`);
  const now = new Date().toISOString();
  const small = { id, question: '大词条', aliases: [], answer: '原来的内容', claims: [], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {}, created: now, updated: now, revision: 1, flag: null };
  let caughtMidWrite = 0;
  for (let round = 0; round < 6; round++) {
    w.put(small);
    const before = fs.statSync(file).size;
    const c = spawn(process.execPath, [WORKER, home, '1', '1', 'big'], { stdio: 'ignore' });
    const exited = new Promise((r) => c.on('exit', r));
    // 盯着词条目录：一旦看到写入开始了（出现临时文件，或者词条文件的大小变了），马上杀进程
    const t0 = Date.now();
    let started = false;
    while (Date.now() - t0 < 20000 && !started) {
      const names = fs.readdirSync(path.join(home, 'entries'));
      let size = before;
      try { size = fs.statSync(file).size; } catch { size = -1; }
      started = names.some((n) => n.endsWith('.tmp')) || size !== before;
      if (!started) await new Promise((r) => setImmediate(r));
    }
    c.kill();
    await exited;
    assert.ok(started, '20 秒内没有看到写入开始');
    const e = w.get(id);
    assert.ok(e, `第 ${round + 1} 轮：进程在写入中途被杀之后，这条词条读不出来了（文件 ${fs.existsSync(file) ? fs.statSync(file).size : '不存在'} 字节）`);
    assert.ok(e.answer === '原来的内容' || (e.answer.startsWith('新内容') && e.answer.length === 30_000_003), '读到的要么是完整的旧内容，要么是完整的新内容');
    if (e.answer === '原来的内容') caughtMidWrite++;
    for (const n of fs.readdirSync(path.join(home, 'entries'))) if (n.endsWith('.tmp')) fs.rmSync(path.join(home, 'entries', n));
  }
  assert.ok(caughtMidWrite >= 1, '至少有一轮确实是在写到一半时杀的');
});

test('压力：进程在写词条的中途被杀掉，留下的东西不影响别人继续用', { timeout: 60000 }, async () => {
  const home = tmpRoot('sw-stress-');
  const w = new Wiki(home);
  // 一轮一轮地起进程、很快杀掉，看有没有哪一次把 Wiki 弄成读不出来的状态
  for (let round = 0; round < 12; round++) {
    const c = spawn(process.execPath, [WORKER, home, String(100 + round), '100000'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 60 + round * 15));
    c.kill();
    await new Promise((r) => c.on('exit', r));
  }
  const files = fs.readdirSync(path.join(home, 'entries')).filter((f) => f.endsWith('.json'));
  const all = w.all();
  assert.equal(all.length, files.length, '被杀的进程没有留下写了一半的词条');
  // 被杀进程留下的占位和临时文件，后来的人能接手
  const lock = await w.lock(idOf('计数器'), { waitMs: 5000 });
  lock.release();
  const again = new Wiki(home);
  const now = new Date().toISOString();
  again.put({ id: idOf('事后的问题'), question: '事后的问题', aliases: [], answer: '照常能写', claims: [], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {}, created: now, updated: now, revision: 1, flag: null });
  assert.equal(again.get(idOf('事后的问题')).answer, '照常能写');
});
