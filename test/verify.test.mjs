// 引用核对的测试。这一道决定弱模型写错的东西能不能进词条。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Scope } from '../lib/scope.mjs';
import { verifyClaim, verifyClaims, unsupportedNumbers, answerNumbers, numbersMissing, numbersIn, supported, supportOf, MIN_QUOTE } from '../lib/verify.mjs';
import { CUT } from '../lib/tools.mjs';
import { fixture, claim, PRIVATE } from '../test-support/helpers.mjs';

const st = (scope, c) => verifyClaim(scope, c).status;

test('核对：逐字存在就通过，行号给错会被纠正', () => {
  const scope = new Scope(fixture());
  const a = verifyClaim(scope, claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80'));
  assert.equal(a.status, 'ok');
  assert.equal(a.start, 3);
  assert.ok(!a.moved);
  const b = verifyClaim(scope, claim('notes/current.md', 40, '预热次数冻结为 80', '预热冻结为 80'));
  assert.equal(b.status, 'ok');
  assert.equal(b.start, 3, '行号纠正成实际位置');
  assert.equal(b.moved, true);
  assert.equal(verifyClaim(scope, claim('/notes\\current.md', 3, '预热次数冻结为 80')).path, 'notes/current.md', '路径规范成统一写法');
});

test('核对：同一段话出现多处时，取离模型说的行号最近的一处', () => {
  const scope = new Scope(fixture({ 'rep.txt': ['alpha beta gamma', 'x', 'x', 'x', 'alpha beta gamma', 'x', 'alpha beta gamma', ''].join('\n') }));
  assert.equal(verifyClaim(scope, claim('rep.txt', 6, 'alpha beta gamma')).start, 5);
  assert.equal(verifyClaim(scope, claim('rep.txt', 7, 'alpha beta gamma')).start, 7);
  assert.equal(verifyClaim(scope, claim('rep.txt', 0, 'alpha beta gamma')).start, 1);
});

test('核对：只有空白不一样也算（缩进、制表符、CRLF、多行折成一行）', () => {
  const scope = new Scope(fixture());
  const a = verifyClaim(scope, claim('src/kernel.h', 3, 'return a + b;'));
  assert.equal(a.status, 'ok');
  const b = verifyClaim(scope, claim('src/kernel.h', 2, 'inline int add(int a, int b) {\n\treturn a + b;\n}'));
  assert.equal(b.status, 'ok', 'CRLF 文件里的多行引用');
  assert.deepEqual([b.start, b.end], [2, 4]);
  const c = verifyClaim(scope, claim('src/kernel.h', 2, 'inline int add(int a, int b) { return a + b; }'));
  assert.equal(c.status, 'ok', '被折成一行');
  assert.equal(c.loose, true);
  assert.deepEqual([c.start, c.end], [2, 4]);
  assert.equal(verifyClaim(scope, claim('tools/run.py', 3, 'warm = cfg.get("warmup", 20)')).status, 'ok', '少了缩进');
});

test('核对：模型抄进来的行号前缀和截断标记会被去掉', () => {
  const scope = new Scope(fixture({ 'notes/long.md': `needle ${'x'.repeat(2000)}\n` }));
  assert.equal(verifyClaim(scope, claim('notes/current.md', 3, '3: 预热次数冻结为 80，采样 40 次。')).status, 'ok');
  assert.equal(verifyClaim(scope, claim('notes/timing.md', 3, '3: 预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。\n4: 实验 t02 试过 40，波动 3.2%，未采用。')).status, 'ok');
  assert.equal(verifyClaim(scope, claim('notes/long.md', 1, `needle ${'x'.repeat(40)}${CUT}`)).status, 'ok');
});

test('核对：原文里没有的引用通不过，改一个字也不行', () => {
  const scope = new Scope(fixture());
  for (const q of ['预热次数冻结为 90，采样 40 次。', '预热次数被冻结为 80', '预热次数冻结为80', 'warm = cfg.get("warmup", 200)', 'Warm = cfg.get("warmup", 20)', '这句话根本不存在于任何文件']) {
    assert.equal(st(scope, claim('notes/current.md', 3, q)), 'missing', q);
  }
  assert.equal(st(scope, claim('notes/timing.md', 3, '预热次数冻结为 80，采样 40 次。')), 'missing', '话是真的，但不在这个文件里');
});

test('核对：太短的引用没有分辨力，不收', () => {
  const scope = new Scope(fixture());
  for (const q of ['80', ' 40 ', '', '   ', '预热', 'a + b', '\n\n']) assert.equal(st(scope, claim('notes/current.md', 3, q)), 'too_short', JSON.stringify(q));
  assert.equal('预热次数冻结'.length, MIN_QUOTE);
  assert.equal(st(scope, claim('notes/current.md', 3, '预热次数冻结')), 'ok');
});

test('核对：范围之外、不存在、二进制的文件都通不过', () => {
  const root = fixture({ ...PRIVATE, 'bin.dat': Buffer.from([1, 0, 2, 0, 3, 0, 65, 66, 67, 68, 69, 70, 71]), 'wikihome/entries/x.json': '{"answer":"旧结论旧结论旧结论"}\n' });
  const scope = new Scope(root, { home: path.join(root, 'wikihome') });
  assert.equal(st(scope, claim('.state/lab.json', 1, '"token":"sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa"')), 'bad_path');
  assert.equal(st(scope, claim('../outside.txt', 1, 'whatever text')), 'bad_path');
  assert.equal(st(scope, claim('C:\\Windows\\win.ini', 1, '; for 16-bit app support')), 'bad_path');
  assert.equal(st(scope, claim('notes/nope.md', 1, 'whatever text')), 'bad_path');
  assert.equal(st(scope, claim('notes', 1, 'whatever text')), 'missing', '路径是目录时按目录型出处核对：目录里没有叫这些名字的东西');
  assert.equal(st(scope, claim('bin.dat', 1, 'ABCDEFG')), 'binary');
  assert.equal(st(scope, claim('wikihome/entries/x.json', 1, '旧结论旧结论旧结论')), 'bad_path', '不能拿 Wiki 自己当出处');
});

test('核对：格式不对的断言不会让程序出错', () => {
  const scope = new Scope(fixture());
  for (const c of [null, undefined, 42, 'str', [], {}, { path: 'notes/current.md' }, { quote: 'x' }, { path: 1, quote: 2 }, { path: 'notes/current.md', quote: null }, { path: ['a'], quote: 'abcdefgh' }]) {
    assert.equal(verifyClaim(scope, c).status, 'malformed', JSON.stringify(c));
  }
  assert.deepEqual(verifyClaims(scope, null), []);
  assert.deepEqual(verifyClaims(scope, 'claims'), []);
  assert.deepEqual(verifyClaims(scope, { 0: 'x' }), []);
  const out = verifyClaim(scope, { path: 'notes/current.md', quote: '预热次数冻结为 80', start: 'abc', end: {}, text: 99 });
  assert.equal(out.status, 'ok');
  assert.equal(out.text, '');
});

test('核对：同一处原文被引用两次只留一条', () => {
  const scope = new Scope(fixture());
  const out = verifyClaims(scope, [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。'), claim('notes/current.md', 9, '预热次数冻结为 80，采样 40 次。'), claim('notes/current.md', 3, '不存在的一句话不存在')]);
  assert.deepEqual(out.map((c) => c.status), ['ok', 'missing']);
});

test('核对：断言里的数字必须出现在它自己的引用里', () => {
  const scope = new Scope(fixture());
  // 引用是真的，但断言说的数和引用对不上：这正是弱模型最容易出的错
  const a = verifyClaim(scope, claim('notes/timing.md', 3, '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '预热改为 80 后波动降到 0.5%'));
  assert.equal(a.status, 'mismatch');
  assert.deepEqual(a.missing, ['0.5']);
  assert.equal(st(scope, claim('notes/timing.md', 3, '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '预热改为 80 后波动降到 1.5%')), 'ok');
  assert.equal(st(scope, claim('notes/current.md', 5, '评测点 02 本地最快 12.231225 微秒', '02 最快 12.231225 微秒')), 'ok');
  assert.equal(st(scope, claim('notes/current.md', 5, '评测点 02 本地最快 12.231225 微秒', '02 最快约 12.23 微秒')), 'ok', '少写几位小数可以');
  assert.equal(st(scope, claim('notes/current.md', 5, '评测点 02 本地最快 12.231225 微秒', '02 最快 11.9 微秒')), 'mismatch');
  assert.equal(st(scope, claim('notes/current.md', 5, '评测点 02 本地最快 12.231225 微秒', '第 2 个点、4 核、12 次都不查')), 'ok', '两位以内的整数不查');
  assert.equal(st(scope, claim('evidence/t02/summary.json', 2, '"case02_us": 12.231225,', 't02 这一批里 02 是 12.231225')), 'ok');
});

test('核对：断言里的数字可以在引用的上下几行，也可以在同一个文件别处；文件里根本没有的不行', () => {
  // 真实评测里的情况：模型引用了表头或说明句，数字在紧挨着的表格行里。一开始的规则要求数字必须在引用那一行，误杀了一成断言
  const rows = Array.from({ length: 60 }, (_, i) => `普通的第 ${i + 1} 行`);
  rows[19] = '## v1 矩阵初测';
  rows[21] = '| 02 | 28.63 | 33.66 | -17.56% |';
  rows[22] = '| 15 | 14.20 | 17.58 | -23.76% |';
  rows[54] = '远处的一行：模块共 871968 字节。';
  const scope = new Scope(fixture({ 'notes/table.md': `${rows.join('\n')}\n` }));
  const near = verifyClaim(scope, claim('notes/table.md', 20, '## v1 矩阵初测', 'v1 初测：02 慢 17.56%，15 慢 23.76%'));
  assert.equal(near.status, 'ok');
  assert.ok(!near.far);
  const far = verifyClaim(scope, claim('notes/table.md', 20, '## v1 矩阵初测', 'v1 初测时模块共 871968 字节'));
  assert.equal(far.status, 'ok');
  assert.equal(far.far, true, '数字不在引用附近，但在同一个文件里');
  const none = verifyClaim(scope, claim('notes/table.md', 20, '## v1 矩阵初测', 'v1 初测：02 慢 19.99%'));
  assert.equal(none.status, 'mismatch');
  assert.deepEqual(none.missing, ['19.99']);
});

test('核对：四舍五入、编号和哈希里的数字片段、年份、问题里出现的数字，都不算对不上', () => {
  const scope = new Scope(fixture({ 'notes/r.md': '02/09 为 14.634200/57.222375µs，submissionId 6af313816bd0f9be37cd1921。\n同伴对照用的是 910B3。\n' }));
  const c = (text) => claim('notes/r.md', 1, '02/09 为 14.634200/57.222375µs', text);
  assert.equal(st(scope, c('02/09 为 14.6342/57.2224µs')), 'ok', '四舍五入到四位');
  assert.equal(st(scope, c('09 约 57.22µs，02 约 14.63µs')), 'ok');
  assert.equal(st(scope, c('09 为 57.3µs')), 'mismatch', '57.222375 四舍五入到一位是 57.2，不是 57.3');
  assert.equal(st(scope, c('提交编号 6af313816bd0f9be37cd1921 对应这组数')), 'ok');
  assert.equal(st(scope, c('2026 年 11 月测的，02 为 14.6342')), 'ok');
  const no310 = claim('notes/r.md', 2, '同伴对照用的是 910B3。', '同伴用的是 910B3，不是 310');
  assert.equal(st(scope, no310), 'mismatch', '不知道问题是什么时，310 这个数没有出处');
  assert.equal(verifyClaim(scope, no310, { allow: '有没有针对 Ascend 310 设备的测试记录？' }).status, 'ok', '问题里就有 310，断言里提它是在回应问题');
  assert.deepEqual(numbersIn('v25 #1261041 6af313816bd0f9be37cd1921 d9b2ff1689bda5833424986cb66484c7 2026-11-10 02 12.5 1,234 Ascend910_9362'), ['1261041', '12.5', '1,234']);
  assert.equal(supported('57.2224', supportOf('57.222375')), true);
  assert.equal(supported('57.2225', supportOf('57.222375')), false);
  assert.equal(supported('9.0.0', supportOf('CANN 9.0.1')), false, '版本号只认字面');
  assert.equal(supported('1,234', supportOf('共 1234 个')), true);
});

test('核对：目录型出处，说的是某个目录里有什么', () => {
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`many/f${String(i).padStart(3, '0')}.txt`, 'x\n']));
  const scope = new Scope(fixture({ ...PRIVATE, ...many }));
  const d = (p, quote, text = '目录里有这些') => verifyClaim(scope, { text, path: p, start: 0, end: 0, quote });
  const a = d('evidence', 't01/ t02/', '证据有 t01 和 t02 两批');
  assert.equal(a.status, 'ok');
  assert.equal(a.kind, 'dir');
  assert.deepEqual([a.start, a.end], [0, 0]);
  assert.equal(d('evidence/t02', 'plan.json  30 字节\nsummary.json  42 字节').status, 'ok', '照抄 ls 的输出也认');
  assert.equal(d('evidence', 'T01').status, 'ok', '名字不分大小写');
  assert.equal(d('/evidence/', 't01').path, 'evidence');
  assert.equal(d('evidence', 't01 t09').status, 'missing', '有一个不存在就不算');
  assert.equal(d('evidence', '里面有很多实验').status, 'missing');
  assert.equal(d('evidence', '   ').status, 'too_short');
  assert.equal(d('tools', 'run.py').status, 'ok');
  assert.equal(d('tools', 'auth.json').status, 'missing', '看不到的文件不能当出处');
  assert.equal(d('.', '.state').status, 'missing');
  assert.equal(d('.state', 'lab.json').status, 'bad_path');
  assert.equal(d('many', 'f000.txt', 'many 目录共 120 项').status, 'ok', '说项数时和实际项数对得上');
  const wrong = d('many', 'f000.txt', 'many 目录共 130 项');
  assert.equal(wrong.status, 'mismatch');
  assert.deepEqual(wrong.missing, ['130']);
});

test('结论里的数字：资料里有但没给出处，和资料里根本没有，是两回事', () => {
  const ok = [{ path: 'notes/current.md', quote: '预热次数冻结为 80，采样 40 次。' }];
  const seen = 'notes/timing.md 共 5 行\n3: 预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。\n4: 实验 t02 试过 40，波动 3.2%，未采用。\n5: 02 为 12.231225 微秒';
  const r = answerNumbers('预热 80；波动降到 1.5%，t02 是 3.2%；02 约 12.23 微秒，折算每次 0.777 微秒，共 4096 次。', ok, { seen });
  assert.deepEqual(r.uncited, ['1.5', '3.2', '12.23'], '读过的资料里有（包括四舍五入后相等的）');
  assert.deepEqual(r.unseen, ['0.777', '4096'], '读过的资料里也没有：自己算的或者编的');
  assert.deepEqual(answerNumbers('评测点 310 没有记录。', ok, { seen, allow: '评测点 310 的耗时是多少' }), { uncited: [], unseen: [] }, '问题里的数字不算');
  assert.deepEqual(answerNumbers('', [], {}), { uncited: [], unseen: [] });
});

test('结论里的数字：找不到出处的会被列出来', () => {
  const ok = [{ path: 'evidence/run-20261110/summary.json', quote: '02 为 12.231225 微秒，比 14,583 快 13.32%' }];
  assert.deepEqual(unsupportedNumbers('02 现在是 12.231225 微秒，快了 13.32%。', ok), []);
  assert.deepEqual(unsupportedNumbers('02 现在是 12.23 微秒，原来 14,583。', ok), [], '前缀和千分位写法都算');
  assert.deepEqual(unsupportedNumbers('这是 2026 年 11 月 10 日那一批（20261110）。', ok), [], '路径里的数字也算出处');
  assert.deepEqual(unsupportedNumbers('02 现在是 11.875 微秒，快了 18.6%，共 300 个函数。', ok), ['11.875', '18.6', '300']);
  assert.deepEqual(unsupportedNumbers('没有数字的结论。', ok), []);
  assert.deepEqual(unsupportedNumbers('', []), []);
  assert.deepEqual(unsupportedNumbers(null, []), []);
  assert.equal(unsupportedNumbers(Array.from({ length: 30 }, (_, i) => `${1000 + i}`).join(' '), []).length, 8, '最多列 8 个');
  assert.deepEqual(numbersMissing('版本 3.10 和 3.1', '3.10'), [], '3.1 是 3.10 的前缀，查不出来：已知的宽松之处');
});
