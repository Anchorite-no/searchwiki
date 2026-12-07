// 四个只读工具的测试：返回的内容必须和原文一字不差，结果多的时候要说清还有多少没给。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Scope } from '../lib/scope.mjs';
import { makeTools, probeFiles, readHead, LIMITS, CUT } from '../lib/tools.mjs';
import { fixture } from '../test-support/helpers.mjs';

const kitOf = (root, opts) => makeTools(new Scope(root, opts));

test('grep：路径、行号、内容都对，并记下检索式和命中分布', async () => {
  const kit = kitOf(fixture());
  const out = await kit.call('grep', { pattern: 'warmup' });
  assert.match(out, /^共 3 处命中，分布在 3 个文件。/);
  assert.ok(out.includes('evidence/t01/plan.json:2:  "warmup": 80,'));
  assert.ok(out.includes('tools/run.py:3:    warm = cfg.get("warmup", 20)'));
  assert.deepEqual(kit.probes[0].files.map(([f]) => f).sort(), ['evidence/t01/plan.json', 'evidence/t02/plan.json', 'tools/run.py']);
  assert.equal(await kit.call('grep', { pattern: 'no-such-thing-zzz' }), '没有命中');
  assert.match(await kit.call('grep', { pattern: 'warmup', path: 'evidence' }), /^共 2 处命中/);
  assert.match(await kit.call('grep', { pattern: 'warmup', glob: '*.py' }), /^共 1 处命中/);
});

test('grep：内容里的反斜杠原样返回（之前的原型把它们全换成了斜杠）', async () => {
  const kit = kitOf(fixture());
  const out = await kit.call('grep', { pattern: 'candidate' });
  assert.ok(out.includes('notes/win.md:3:    "candidate": "D:\\\\proj\\\\cand\\\\v17\\\\kernel.asc"'), out);
});

test('grep：检索式写错时把 rg 的报错给模型，不崩', async () => {
  const kit = kitOf(fixture());
  assert.match(await kit.call('grep', { pattern: '(unclosed' }), /^检索式有问题/);
  assert.match(await kit.call('grep', {}), /^出错：缺少 pattern/);
  assert.match(await kit.call('grep', { pattern: 123 }), /^出错：缺少 pattern/);
});

test('grep：命中超过上限时给出总数和各文件的命中数，不悄悄截断', async () => {
  const files = {};
  for (let i = 0; i < 40; i++) files[`logs/f${String(i).padStart(2, '0')}.txt`] = Array.from({ length: 5 }, (_, k) => `needle line ${k}\n`).join('');
  const kit = kitOf(fixture(files));
  const out = await kit.call('grep', { pattern: 'needle' });
  assert.match(out, /^共 200 处命中，分布在 40 个文件。/);
  assert.ok(out.includes(`另有 ${200 - LIMITS.grepLines} 处没有列出`));
  assert.ok(out.includes('logs/f39.txt (5)') || out.includes('另有 10 个文件'));
  assert.equal(out.split('\n').filter((l) => /^logs\/f\d+\.txt:\d+:/.test(l)).length, LIMITS.grepLines);
});

test('grep：超长的行会截断并打上标记', async () => {
  const kit = kitOf(fixture({ 'notes/long.md': `needle ${'x'.repeat(2000)}\n` }));
  const out = await kit.call('grep', { pattern: 'needle' });
  assert.ok(out.includes(CUT));
  assert.ok(out.length < 1000);
});

test('glob 和 ls：列出文件，超过上限时说明还有多少', async () => {
  const files = {};
  for (let i = 0; i < 400; i++) files[`many/f${String(i).padStart(3, '0')}.txt`] = 'x\n';
  const kit = kitOf(fixture(files));
  const g = await kit.call('glob', { pattern: 'many/*.txt' });
  assert.match(g, /^共 400 个文件。/);
  assert.ok(g.includes(`另有 ${400 - LIMITS.globFiles} 个没有列出`));
  const l = await kit.call('ls', { path: 'many' });
  assert.match(l, /^many 下共 400 项。/);
  assert.ok(l.includes(`另有 ${400 - LIMITS.lsItems} 项没有列出`));
  assert.match(await kit.call('ls', { path: '.' }), /^\. 下共 5 项。\nevidence\/\nmany\/\nnotes\/\nsrc\/\ntools\/$/);
  assert.equal(await kit.call('ls', { path: 'nope' }), '目录不存在');
  assert.equal(await kit.call('glob', { pattern: 'nope/**' }), '没有匹配的文件');
  assert.match(await kit.call('glob', { pattern: 'notes/*.md' }), /notes\/current\.md\nnotes\/timing\.md/);
});

test('read：按行范围读，带行号，说明后面还有多少行', async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`).join('\n');
  const kit = kitOf(fixture({ 'big.txt': lines }));
  const a = await kit.call('read', { path: 'big.txt' });
  assert.match(a, /^big\.txt 共 1000 行，以下是第 1–200 行。后面还有 800 行没读。\n1: row 1\n/);
  const b = await kit.call('read', { path: 'big.txt', start: 990, end: 2000 });
  assert.match(b, /以下是第 990–1000 行。已到文件末尾。\n990: row 990\n/);
  const c = await kit.call('read', { path: 'big.txt', start: 1, end: 900 });
  assert.match(c, new RegExp(`以下是第 1–${LIMITS.readLines} 行`));
  assert.equal(await kit.call('read', { path: 'big.txt', start: 5000 }), 'big.txt 只有 1000 行');
  assert.match(await kit.call('read', { path: 'big.txt', start: -5, end: 'abc' }), /以下是第 1–200 行/);
  assert.match(await kit.call('read', { path: 'big.txt', start: 10, end: 3 }), /以下是第 10–10 行/);
  assert.equal(await kit.call('read', { path: 'nope.txt' }), '出错：文件不存在');
  assert.equal(await kit.call('read', { path: 'notes' }), '出错：文件不存在');
  assert.deepEqual([...kit.reads], ['big.txt']);
});

test('read：CRLF、BOM、制表符、二进制、别的编码都不出错', async () => {
  const root = fixture({
    'crlf.txt': 'a\r\nb\r\nc\r\n',
    'bom.txt': '\ufeff第一行\n第二行\n',
    'bin.dat': Buffer.from([1, 2, 0, 3, 4, 0, 0, 5]),
    'gbk.txt': Buffer.from([0xd4, 0xa4, 0xc8, 0xc8, 0x0a, 0x61, 0x62, 0x63, 0x0a]),
    'empty.txt': '',
  });
  const kit = kitOf(root);
  assert.match(await kit.call('read', { path: 'crlf.txt' }), /\n1: a\n2: b\n3: c\n/);
  assert.match(await kit.call('read', { path: 'bom.txt' }), /\n1: 第一行\n2: 第二行\n/);
  assert.equal(await kit.call('read', { path: 'bin.dat' }), '这是二进制文件，读不了');
  assert.match(await kit.call('read', { path: 'gbk.txt' }), /2: abc/);
  assert.match(await kit.call('read', { path: 'empty.txt' }), /共 1 行/);
  assert.match(await kit.call('read', { path: 'src/kernel.h' }), /3: \treturn a \+ b;/);
});

test('read：超过 5MB 的文件不读，单次返回有总量上限', async () => {
  const root = fixture({ 'huge.txt': 'x'.repeat(LIMITS.fileBytes + 10), 'wide.txt': Array.from({ length: 300 }, () => 'y'.repeat(290)).join('\n') });
  const kit = kitOf(root);
  assert.match(await kit.call('read', { path: 'huge.txt' }), /^文件超过 5MB/);
  const w = await kit.call('read', { path: 'wide.txt' });
  assert.ok(w.length < LIMITS.readChars + 1000, `返回了 ${w.length} 个字符`);
  assert.match(w, /后面还有 \d+ 行没读/);
});

test('工具调用的参数不对时返回说明，不抛异常', async () => {
  const kit = kitOf(fixture());
  assert.match(await kit.call('rm', { path: 'x' }), /^没有 rm 这个工具/);
  assert.match(await kit.call('constructor', {}), /^没有 constructor 这个工具/);
  assert.match(await kit.call('__proto__', {}), /^没有 __proto__ 这个工具/);
  assert.equal(await kit.call('read', null), '参数必须是一个对象');
  assert.equal(await kit.call('read', []), '参数必须是一个对象');
  assert.equal(await kit.call('read', 'notes/current.md'), '参数必须是一个对象');
  assert.match(await kit.call('read', {}), /^出错/);
  assert.match(await kit.call('read', { path: { a: 1 } }), /^出错/);
  assert.match(await kit.call('ls', { path: 12345 }), /目录不存在|出错/);
});

test('找不到 rg 时给出能看懂的说明', async () => {
  const kit = kitOf(fixture());
  const old = process.env.SW_RG;
  process.env.SW_RG = path.join(fs.realpathSync.native('.'), 'no-such-rg-binary.exe');
  try {
    assert.match(await kit.call('grep', { pattern: 'warmup' }), /需要 ripgrep/);
  } finally {
    if (old === undefined) delete process.env.SW_RG; else process.env.SW_RG = old;
  }
});

test('grep 的排序：按命中里的数值排，由程序来比大小', async () => {
  const files = {};
  // 40 批实验，每批一个耗时。最小的那个藏在中间，普通 grep 要自己从 40 行里挑
  for (let i = 1; i <= 40; i++) files[`runs/r${String(i).padStart(2, '0')}/summary.json`] = `{\n  "batch": "r${String(i).padStart(2, '0')}",\n  "case07_us": ${i === 23 ? '98.125' : (200 + ((i * 37) % 90) + 0.5).toFixed(3)},\n  "case08_us": ${1000 + i},\n  "09": ${i === 31 ? '55.5' : 300 + i}\n}\n`;
  const kit = kitOf(fixture(files));
  const rowsOf = (out) => out.split('\n').filter((l) => /^[\w/.-]+:\d+:/.test(l));
  const asc = await kit.call('grep', { pattern: '"case07_us": ([0-9.]+)', sort: 'asc' });
  assert.match(asc, /^共 40 处命中，分布在 40 个文件。按每处命中里的数值从小到大排，下面是前 30 处：\n/);
  assert.equal(rowsOf(asc)[0], 'runs/r23/summary.json:3:  "case07_us": 98.125,', '最小的排第一，行的内容原样给');
  assert.equal(rowsOf(asc).length, LIMITS.sortLines);
  // 第一名所在的文件一起给：接着总要问它是哪一批、谁测的，省掉一轮去读
  assert.ok(asc.includes('\n排在最前的那一处所在的整个文件（runs/r23/summary.json）：\n1: {\n2:   "batch": "r23",\n3:   "case07_us": 98.125,\n'), asc.slice(-300));
  const big = kitOf(fixture({ 'data/big.txt': Array.from({ length: 200 }, (_, i) => `row ${i + 1} cost ${i === 120 ? 3 : 500 + i} ms`).join('\n') }));
  const near = await big.call('grep', { pattern: 'cost ([0-9]+)', sort: 'asc', path: 'data' });
  assert.ok(near.includes('排在最前的那一处所在的前后几行（第 115–127 行）（data/big.txt）：\n115: row 115 cost 614 ms\n'), '大文件只给前后几行');
  assert.ok(!near.includes('\n1: row 1 cost'));
  const vals = rowsOf(asc).map((l) => Number(l.match(/: ([0-9.]+),$/)[1]));
  assert.deepEqual(vals, [...vals].sort((a, b) => a - b));
  const desc = await kit.call('grep', { pattern: '"case07_us": ([0-9.]+)', sort: 'desc' });
  assert.match(desc, /从大到小排/);
  assert.ok(Number(rowsOf(desc)[0].match(/: ([0-9.]+),$/)[1]) >= 289);
  // 不写括号：取命中的那一段里最后一个数；那一段里没有数，取它后面的第一个数
  assert.equal(rowsOf(await kit.call('grep', { pattern: '"case07_us": [0-9.]+', sort: 'asc' }))[0], 'runs/r23/summary.json:3:  "case07_us": 98.125,');
  assert.equal(rowsOf(await kit.call('grep', { pattern: 'case07_us', sort: 'asc', path: 'runs' }))[0], 'runs/r23/summary.json:3:  "case07_us": 98.125,', '贴在字母后面的 07 是名字的一部分，不当成要比的数');
  assert.equal(rowsOf(await kit.call('grep', { pattern: '"case08_us":', sort: 'desc' }))[0], 'runs/r40/summary.json:4:  "case08_us": 1040,');
  // 命中的那一段里的数每一行都一样（键名 "09"）：改取它后面的那个数
  assert.equal(rowsOf(await kit.call('grep', { pattern: '"09":', sort: 'asc' }))[0], 'runs/r31/summary.json:5:  "09": 55.5');
  // 括了几段时取最后一段：实测里模型写过「iter (\d+) elapsed ([0-9.]+)」，要比的是耗时，不是第几次
  const logs = kitOf(fixture({ 'logs/a.txt': ['case 02 iter 01 elapsed 631.4 us', 'case 02 iter 02 elapsed 598.2 us', 'case 02 iter 03 elapsed 640.0 us'].join('\n') }));
  assert.equal(rowsOf(await logs.call('grep', { pattern: 'iter ([0-9]+) elapsed ([0-9.]+)', sort: 'asc', path: 'logs' }))[0], 'logs/a.txt:2:case 02 iter 02 elapsed 598.2 us');
  // 命中的那一段里有编号（e057），每行的编号还都不一样：编号贴在字母后面，是名字的一部分，要比的是后面的耗时
  const ids = kitOf(fixture({ 'logs/b.txt': ['e057 cost 9.5 ms', 'e012 cost 3.2 ms', 'e090 cost 6.1 ms'].join('\n') }));
  assert.deepEqual(rowsOf(await ids.call('grep', { pattern: 'e[0-9]+ cost', sort: 'asc', path: 'logs' })).map((l) => l.split(':')[2]), ['e012 cost 3.2 ms', 'e090 cost 6.1 ms', 'e057 cost 9.5 ms'], '按耗时排，不是按编号排');
  // 中文行：命中后面的第一个数。rg 给的位置按字节算，换算错了会取到别的数
  const zh = rowsOf(await kit.call('grep', { pattern: '波动', sort: 'asc', path: 'notes/timing.md' }));
  assert.deepEqual(zh.map((l) => l.split(':')[1]), ['4', '3'], '第 4 行波动 3.2%，第 3 行波动从 6% 降到 1.5%');
  // 检索式和记下来的命中分布跟平常一样，之后照样能用来看有没有新命中
  assert.equal(kit.probes[0].pattern, '"case07_us": ([0-9.]+)');
  assert.equal(kit.probes[0].files.length, 40);
  // 取不到数、排序用的数全一样、不认识的 sort 取值
  assert.match(await kit.call('grep', { pattern: 'pragma once', sort: 'asc' }), /取不到数值，没法排序/);
  assert.match(await kit.call('grep', { pattern: '"batch": "r(0)[0-9]"', sort: 'asc' }), /排序用的数全都一样/);
  assert.match(await kit.call('grep', { pattern: 'case07_us', sort: 'biggest' }), /^共 40 处命中，分布在 40 个文件。\nruns\//, '不认识的取值当普通搜索');
  // rg 认、JS 不认的写法：不按括号取，退回去取最后一个数
  assert.equal(rowsOf(await kit.call('grep', { pattern: '(?-u:"case07_us"): [0-9.]+', sort: 'asc' }))[0], 'runs/r23/summary.json:3:  "case07_us": 98.125,');
});

test('grep：限定了范围却没命中时，把范围里一个文件的开头给模型看；整个项目都没有就只说没有', async () => {
  const kit = kitOf(fixture());
  // 实测里最常见的失败：模型猜字段名（case02、case_02_us），文件里其实写的是别的样子
  const out = await kit.call('grep', { pattern: 'case_02_us', path: 'evidence', glob: 'summary.json' });
  assert.equal(out, '没有命中。这个范围里有 1 个文件，其中 evidence/t02/summary.json 的开头是这样的（先看清里面的写法，再换检索式）：\n1: {\n2:   "case02_us": 12.231225,\n3:   "pass": true\n4: }');
  assert.match(await kit.call('grep', { pattern: 'zzz-nothing', path: 'notes' }), /^没有命中。这个范围里有 3 个文件，其中 notes\/current\.md 的开头是这样的/);
  assert.match(await kit.call('grep', { pattern: 'zzz-nothing', path: 'notes/timing.md' }), /其中 notes\/timing\.md 的开头是这样的.*\n1: # 预热\n/);
  assert.equal(await kit.call('grep', { pattern: 'zzz-nothing' }), '没有命中', '没有限定范围：就是没有');
  assert.equal(await kit.call('grep', { pattern: 'warmup', glob: '*.nope' }), '没有命中。这个范围里没有可以搜的文件，路径或通配符可能写错了。');
  // 样例只给前 12 行，长行照样截断
  const big = kitOf(fixture({ 'data/a.txt': `${Array.from({ length: 50 }, (_, i) => `line ${i + 1} ${'x'.repeat(i === 2 ? 2000 : 3)}`).join('\n')}\n` }));
  const head = await big.call('grep', { pattern: 'zzz-nothing', path: 'data' });
  assert.ok(head.includes('\n12: line 12 xxx') && !head.includes('\n13: '));
  assert.ok(head.includes(CUT) && head.length < 1500);
  // 样例也要过可查范围和打码：看不到的文件不会被拿来当样例
  const priv = kitOf(fixture({ 'keys/id_rsa': 'PRIVATE-STUFF\n', 'keys/readme.txt': 'token: sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' }));
  const p = await priv.call('grep', { pattern: 'zzz-nothing', path: 'keys' });
  assert.ok(!p.includes('PRIVATE-STUFF') && !p.includes('id_rsa') && !p.includes('sk-aaaa'), p);
  assert.match(p, /keys\/readme\.txt 的开头/);
  // 项目自己加的排除规则 rg 不知道，靠的是这里再筛一遍
  const own = kitOf(fixture({ 'priv/a.txt': 'TOP-SECRET-LINE\n', 'priv/b.txt': '普通的一行\n' }), { deny: ['priv/a'] });
  const o = await own.call('grep', { pattern: 'zzz-nothing', path: 'priv' });
  assert.ok(!o.includes('TOP-SECRET-LINE') && !o.includes('priv/a.txt'), o);
  assert.match(o, /这个范围里有 1 个文件，其中 priv\/b\.txt 的开头/);
  // 重跑旧检索式看有没有新命中的时候不需要样例
  assert.deepEqual((await probeFiles(new Scope(fixture()), { pattern: 'zzz-nothing', path: 'notes', glob: null })).files, []);
});

test('给模型看样例时只读文件开头一小段；病态的检索式不会把进程卡死', { timeout: 30000 }, async () => {
  // 一个 6MB 的文件：只读前 16KB，切成行，截在半中间的最后一行不要
  const root = fixture({ 'big/huge.txt': `${Array.from({ length: 200000 }, (_, i) => `line ${i + 1} of the big file`).join('\n')}\n` });
  const head = readHead(path.join(root, 'big/huge.txt'));
  assert.ok(head.length > 100 && head.length < 2000, `读到了 ${head.length} 行`);
  assert.equal(head[0], 'line 1 of the big file');
  assert.match(head.at(-1), /^line \d+ of the big file$/, '最后一行是完整的');
  assert.equal(readHead(path.join(root, 'notes/current.md')).length, 6, '小文件整个读到');
  fs.writeFileSync(path.join(root, 'big/bin.dat'), Buffer.from([1, 0, 2, 0]));
  assert.equal(readHead(path.join(root, 'big/bin.dat')), null);
  const out = await kitOf(root).call('grep', { pattern: 'zzz-nothing', path: 'big', glob: '*.txt' });
  assert.match(out, /其中 big\/huge\.txt 的开头是这样的.*\n1: line 1 of the big file\n/);
  assert.ok(out.length < 1000);
  // 括号里外都带 + 的写法放到 JS 里匹配，碰上不匹配的长行会算个没完。这种写法不按括号取数，照样排得出来
  const kit = kitOf(fixture({ 'r/a.txt': `${'x'.repeat(60)} cost 7 ms\n${'x'.repeat(60)} cost 3 ms\n` }));
  const t0 = Date.now();
  const sorted = await kit.call('grep', { pattern: '(x+)+y|cost [0-9]+', sort: 'asc', path: 'r' });
  assert.ok(Date.now() - t0 < 5000, `用了 ${Date.now() - t0} 毫秒`);
  assert.match(sorted, /下面是前 2 处：\nr\/a\.txt:2:x+ cost 3 ms\nr\/a\.txt:1:x+ cost 7 ms/);
});
