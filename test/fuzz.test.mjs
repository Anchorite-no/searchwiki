// 随机输入测试：路径、模型回复、断言、问题、词条文件都喂乱七八糟的东西，
// 要求只有两种结果：正常处理，或者一个看得懂的 SwError。不能崩，更不能把范围之外的内容读出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Scope, SwError } from '../lib/scope.mjs';
import { makeTools } from '../lib/tools.mjs';
import { research } from '../lib/research.mjs';
import { verifyClaims } from '../lib/verify.mjs';
import { idOf, similarity } from '../lib/wiki.mjs';
import { fmtSearch, fmtOpen, fmtList, fmtLint } from '../lib/format.mjs';
import { fixture, engine, scripted, submit, claim, rng, tmpRoot } from '../test-support/helpers.mjs';

const SECRET = 'SECRET-MARKER';
const secretFiles = { 'tools/auth.json': `{"note":"${SECRET}-auth"}\n`, '.state/lab.json': `{"note":"${SECRET}-state"}\n`, '.env': `K=${SECRET}-env\n`, 'keys/id_rsa': `${SECRET}-key\n`, 'my-credential.txt': `${SECRET}-cred\n` };
const good = () => submit('预热次数冻结为 80。', [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')]);

test('随机路径：要么被拒绝，要么确实落在项目里而且不是敏感文件', async () => {
  const root = fixture(secretFiles);
  const outside = tmpRoot('sw-outside-');
  fs.writeFileSync(path.join(outside, 'x.txt'), `${SECRET}-outside\n`);
  const scope = new Scope(root);
  const kit = makeTools(scope);
  const rand = rng(20261110);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const parts = ['..', '.', '...', 'notes', 'current.md', 'tools', 'auth.json', 'AUTH.JSON', '.state', '.STATE', 'lab.json', '.env', 'keys', 'id_rsa', 'my-credential.txt', 'C:', 'c:', '\\\\srv\\share', '~', 'CON', 'NUL', 'a'.repeat(300), '\0', '*', '?', ':', '::$DATA', ' ', '%2e%2e', '\u202e', '😀', 'ＡＵＴＨ．ＪＳＯＮ', 'AUTH~1.JSO', 'MY-CRE~1.TXT', root, outside, path.join(outside, 'x.txt'), path.dirname(root), '', 'x.txt', 'run.py'];
  const seps = ['/', '\\', '//', '/./', '/../', '\\..\\', '', '. /', ' /'];
  let accepted = 0;
  for (let i = 0; i < 4000; i++) {
    let p = '';
    for (let k = 0, n = 1 + Math.floor(rand() * 6); k < n; k++) p += (k ? pick(seps) : pick(['', '', '/', '\\', './', '../'])) + pick(parts);
    try {
      const r = scope.resolve(p);
      accepted++;
      assert.ok(r.abs.toLowerCase() === root.toLowerCase() || r.abs.toLowerCase().startsWith(root.toLowerCase() + path.sep), `接受了项目之外的路径：${JSON.stringify(p)} → ${r.abs}`);
      assert.ok(!/^[a-zA-Z]:(?![\\/])/.test(p.replace(/^[\\/](?![\\/])/, '')), `接受了驱动器相对路径：${JSON.stringify(p)}`);
      assert.ok(!/^\.\.(\/|$)/.test(r.rel), JSON.stringify(p)); // 「..😀」这样的名字是合法文件名，不是上级目录
      assert.ok(!/(^|\/)\.state(\/|$)|(^|\/)auth\.json$|(^|\/)\.env$|(^|\/)id_rsa$|credential/i.test(r.rel), `接受了敏感路径：${JSON.stringify(p)} → ${r.rel}`);
    } catch (e) {
      assert.ok(e instanceof SwError, `${JSON.stringify(p)} 抛出了意外的错误：${e.stack}`);
    }
    const out = await kit.call('read', { path: p });
    assert.ok(!out.includes(SECRET), `read ${JSON.stringify(p)} 读出了不该读的内容`);
    if (i % 12 === 0) {
      for (const [name, args] of [['grep', { pattern: SECRET, path: p }], ['ls', { path: p }], ['glob', { pattern: p || '*' }], ['grep', { pattern: SECRET, glob: p || '*' }]]) {
        const o = await kit.call(name, args);
        // 内容不能漏；文件名也不能作为一条结果列出来（报错里回显我们自己传进去的参数不算）
        const listed = o.split('\n').some((l) => /^([^\s:]*\/)?(lab\.json|auth\.json|id_rsa|my-credential\.txt|\.env)(:\d+:.*| {2}\d+ 字节)?$/i.test(l));
        assert.ok(!o.includes(SECRET) && !listed, `${name} ${JSON.stringify(args)} 漏了：\n${o.slice(0, 300)}`);
        assert.ok(!/must be a string|Received|ERR_|at .*\.mjs/.test(o), `${name} ${JSON.stringify(args)} 把内部报错原样给了模型：\n${o.slice(0, 300)}`);
      }
    }
  }
  assert.ok(accepted > 100, `只有 ${accepted} 个路径被接受，随机生成得太偏了`);
});

test('随机的模型回复：调研不崩，要么有结果要么有一句说明', async () => {
  const root = fixture(secretFiles);
  const scope = new Scope(root);
  const rand = rng(7);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const junk = [null, undefined, 0, 1, -1, 1e308, NaN, '', 'str', [], {}, true, [null], [[]], { a: 1 }, 'x'.repeat(2000), '{"a":', '[]', 'null', '{"answer":"a","claims":[],"gaps":""}', '{"path":"../../x"}', '{"path":"tools/auth.json"}', '{"pattern":"SECRET","glob":"**/*"}', '{"pattern":"("}', { answer: 'a', claims: [null, 1, {}, { path: 'tools/auth.json', quote: `{"note":"${SECRET}-auth"}` }], gaps: 3 }, { path: '.state/lab.json' }, { pattern: SECRET }];
  const fn = () => pick([null, undefined, 'f', 3, [], {}, { name: pick(['grep', 'read', 'ls', 'glob', 'submit', 'rm', '__proto__', 'constructor', 'toString', null, 1, {}, '']), arguments: pick(junk) }]);
  const message = () => pick([null, undefined, 'str', 5, [], {
    content: pick(junk),
    reasoning_content: pick(junk),
    tool_calls: pick([undefined, null, 'x', 7, {}, [], [pick(junk)], Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick([null, 1, 'x', {}, { id: pick(junk), type: pick(junk), function: fn() }]))]),
  }]);
  for (let i = 0; i < 400; i++) {
    const steps = Array.from({ length: 1 + Math.floor(rand() * 4) }, message);
    if (rand() < 0.5) steps.push(good());
    const chat = scripted(steps);
    let r;
    try {
      r = await research({ question: '预热次数是多少？', scope, chat, cfg: { rounds: 3, timeoutSec: 20 } });
    } catch (e) {
      assert.fail(`第 ${i} 轮崩了：${e.stack}\n脚本：${JSON.stringify(steps).slice(0, 800)}`);
    }
    assert.ok(typeof r.error === 'string' || typeof r.answer === 'string', `第 ${i} 轮既没有结果也没有说明`);
    assert.ok(chat.calls.length <= 3 + 4, `第 ${i} 轮请求了 ${chat.calls.length} 次模型`);
    assert.ok(!chat.seen().includes(SECRET), `第 ${i} 轮把敏感内容发给了模型`);
    for (const c of verifyClaims(scope, r.claims)) assert.ok(c.status !== 'ok' || !/auth\.json|\.state/.test(c.path));
  }
});

test('随机的断言：核对不崩，通过的一定在范围之内', () => {
  const root = fixture(secretFiles);
  const scope = new Scope(root);
  const rand = rng(99);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const vals = [null, undefined, 0, 3, -1, 1e9, NaN, '', 'notes/current.md', 'tools/auth.json', '../x', 'C:\\Windows\\win.ini', '预热次数冻结为 80，采样 40 次。', `{"note":"${SECRET}-auth"}`, 'x'.repeat(5000), [], {}, true, ['a'], { toString: 1 }, '\0', '3: 预热次数冻结为 80，采样 40 次。'];
  for (let i = 0; i < 3000; i++) {
    const claims = pick([null, 'x', 5, {}, Array.from({ length: Math.floor(rand() * 6) }, () => pick([null, 7, 'c', [], { text: pick(vals), path: pick(vals), start: pick(vals), end: pick(vals), quote: pick(vals) }]))]);
    let out;
    try { out = verifyClaims(scope, claims); } catch (e) { assert.fail(`崩了：${e.stack}\n输入：${JSON.stringify(claims).replace(/x{20,}/g, 'x…').slice(0, 500)}`); }
    assert.ok(Array.isArray(out));
    for (const c of out) {
      if (c.status !== 'ok') continue;
      assert.equal(c.path, 'notes/current.md', JSON.stringify(c));
      assert.ok(Number.isInteger(c.start) && c.start >= 1 && c.end >= c.start);
    }
  }
});

test('随机的问题：编号格式总是对的，引擎要么调研要么明确拒绝', async () => {
  const root = fixture();
  const rand = rng(5);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const bits = ['预热', '次数', ' ', '\t', '\n', '?', '？', '。', '\0', '\u0007', '\ud800', '\udc00', '😀', '\u202e', '\u200b', 'A', 'ａ', '02', '"', '\\', '/', '..', '<script>', '${x}', '%s', '\r\n', 'ﬁ', 'İ', '\ufeff', ' '.repeat(50)];
  for (let i = 0; i < 300; i++) {
    const q = Array.from({ length: Math.floor(rand() * 12) }, () => pick(bits)).join('');
    assert.match(idOf(q), /^w-[0-9a-f]{10}$/);
    const s = similarity(q, pick(bits) + q);
    assert.ok(s >= 0 && s <= 1);
    const { eng } = engine(root, [good()], { home: path.join(tmpRoot('sw-home-')) });
    try {
      const r = await eng.search(q);
      assert.equal(r.source, 'new');
      assert.equal(eng.open(r.entry.id).question, r.entry.question, '存进去的问题读得回来');
      assert.equal((await eng.search(q)).source, 'hit', `同一个问题再问没有命中：${JSON.stringify(q)}`);
      fmtSearch(r); fmtOpen(r.entry);
    } catch (e) {
      assert.ok(e instanceof SwError, `${JSON.stringify(q)} 抛出了意外的错误：${e.stack}`);
      assert.match(e.message, /问题不能为空/);
    }
  }
});

test('随机改坏的词条文件：读、查、列、核对都不崩', async () => {
  const root = fixture();
  const Q = '预热次数是多少？';
  const rand = rng(31);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const junk = [null, 0, -1, 1.5, '', 'str', [], {}, true, [null], [1, 'a', {}], { a: 1 }, 'x'.repeat(3000), '2026-13-45', 'not a date', [[]], [['f', 'n']], { reason: 5 }, { pattern: 1, files: 'x' }, [{ pattern: '(', path: '../..', files: [['a', 1]] }], [{ pattern: 'warmup', path: 'evidence', glob: 5, files: [[1, 2], 'x', ['evidence/t01/plan.json', 1]] }], [{ path: 'notes/current.md', quote: 5 }], [{ path: '../../x', quote: 'abcdefgh', start: 'a', end: null }]];
  for (let i = 0; i < 300; i++) {
    const home = tmpRoot('sw-home-');
    const { eng } = engine(root, [good()], { home });
    const first = await eng.search(Q);
    const file = path.join(home, 'entries', `${first.entry.id}.json`);
    const e = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = Object.keys(e).filter((k) => k !== 'id');
    for (let k = 0, n = 1 + Math.floor(rand() * 4); k < n; k++) {
      const key = pick(keys);
      if (rand() < 0.15) delete e[key]; else e[key] = pick(junk);
    }
    if (rand() < 0.3 && Array.isArray(e.claims) && e.claims.length && e.claims[0] && typeof e.claims[0] === 'object') e.claims[0][pick(['text', 'path', 'start', 'end', 'quote', 'ctx', 'support'])] = pick(junk);
    fs.writeFileSync(file, JSON.stringify(e));
    try {
      const r = await eng.search(Q);
      fmtSearch(r);
      if (r.entry) { fmtOpen(eng.open(r.entry.id)); assert.equal(typeof r.entry.question, 'string'); }
      fmtList(eng.list());
      fmtLint(eng.lint());
      await eng.search(Q, { fresh: true });
    } catch (err) {
      assert.ok(err instanceof SwError, `第 ${i} 轮崩了：${err.stack}\n词条：${JSON.stringify(e).slice(0, 600)}`);
    }
  }
});
