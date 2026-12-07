// 「项目里成批出现的文件长什么样」的测试：程序自己找出成批的记录，各给一个样例的开头，调研开始时交给模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Scope } from '../lib/scope.mjs';
import { dataShapes } from '../lib/shapes.mjs';
import { research } from '../lib/research.mjs';
import { fixture, engine, scripted, submit, claim, writeTree, gitInit, PRIVATE } from '../test-support/helpers.mjs';

const pad = (n) => String(n).padStart(2, '0');
// 12 批实验，每批一个 result.json 和一个 setup.json；10 天的日志；外加两三个零散文件
function batches(extra = {}) {
  const files = {};
  for (let i = 1; i <= 12; i++) {
    files[`runs/e${pad(i)}/result.json`] = `{\n  "batch": "e${pad(i)}",\n  "case_us": {\n    "02": ${400 + i}.5\n  }\n}\n`;
    files[`runs/e${pad(i)}/setup.json`] = `{ "batch": "e${pad(i)}", "warmup": 80 }\n`;
  }
  for (let d = 1; d <= 10; d++) files[`notes/log/2026-09-${pad(d)}.md`] = `# 2026-09-${pad(d)} 工作记录\n\n- e${pad(d)}：02 是 ${400 + d}.5 微秒。\n`;
  return fixture({ ...files, ...extra });
}

test('样例：许多子目录里都有的同名文件归成一组，一个目录下同类的许多文件算一批，各给名字排在最后的那个的开头', async () => {
  const text = await dataShapes(new Scope(batches()));
  assert.match(text, /^项目里成批出现的文件，各给一个的开头（搜这些文件之前先看清里面的写法）：\n/);
  // 每批实验一个子目录，里面都有 result.json 和 setup.json：归成一组，先说常有哪些文件，再各给一个样例，名字像结果的在前
  assert.ok(text.includes('runs/*/ 下的各个子目录里常有这些文件：result.json（12 个）、setup.json（12 个）\n    例如 runs/e12/result.json：\n      {\n        "batch": "e12",\n        "case_us": {\n          "02": 412.5\n        }\n      }\n    例如 runs/e12/setup.json：\n      { "batch": "e12", "warmup": 80 }'), text);
  assert.ok(text.includes('notes/log/*.md（10 个）\n    例如 notes/log/2026-09-10.md：\n      # 2026-09-10 工作记录'));
  assert.ok(!text.includes('notes/current.md') && !text.includes('tools/run.py'), '零散的文件不算一批');
  assert.ok(text.indexOf('（12 个）') < text.indexOf('（10 个）'), '文件多的排在前面');
  // 没有成批的文件：什么都不给
  assert.equal(await dataShapes(new Scope(fixture())), '');
});

test('样例：行数、行宽、批数都有上限；二进制的不算；散在各处的同名文件不算一批', async () => {
  const files = {};
  for (let i = 1; i <= 9; i++) {
    files[`a/r${i}/long.txt`] = `${Array.from({ length: 40 }, (_, k) => `row ${k + 1} ${'x'.repeat(k === 1 ? 500 : 2)}`).join('\n')}\n`;
    files[`bin/b${i}.dat`] = Buffer.from([1, 0, 2, 0, 3]);
    files[`deep/${'d/'.repeat(i)}same.cfg`] = `depth = ${i}\n`;
    for (const g of 'pqrstuvw') files[`many/${g}/f${i}.${g}`] = `${g}${i}\n`;
  }
  const text = await dataShapes(new Scope(fixture(files)));
  assert.ok(text.includes('a/*/long.txt（9 个）\n    例如 a/r9/long.txt 的前 8 行：\n      row 1 xx\n'), text);
  assert.ok(!text.includes('row 9 xx'), '只给前 8 行');
  assert.ok(text.includes(`      row 2 ${'x'.repeat(160 - 6)} …\n`), '长行截断');
  assert.ok(!text.includes('.dat'), '二进制文件不给');
  // 真实项目上吃过亏：只按名字相同来分，排在最前面的全是埋得很深、各处都有的产物。所以要求它们在同一层目录的各个子目录里
  assert.ok(!text.includes('same.cfg'), '散在不同层的同名文件不算一批');
  assert.equal((text.match(/（9 个）/g) || []).length, 5, '最多给五批');
  assert.ok(text.length <= 4500);
});

test('样例：只从看得到的文件里找，内容发出去之前打码', async () => {
  const files = { ...PRIVATE };
  for (let i = 1; i <= 9; i++) {
    files[`runs/r${i}/meta.json`] = `{ "id": ${i}, "api_key": "sk-cccccccccccccccccccccccccccc" }\n`;
    files[`.state/s${i}/lab.json`] = '{"token":"sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n';
    files[`mine/m${i}/own.txt`] = 'OWN-PRIVATE-LINE\n';
  }
  const text = await dataShapes(new Scope(fixture(files), { deny: ['^mine/'] }));
  assert.ok(text.includes('runs/*/meta.json（9 个）'));
  assert.ok(!text.includes('sk-cccc') && text.includes('已打码'), text);
  assert.ok(!text.includes('lab.json') && !text.includes('sk-aaaa'), '通用黑名单里的目录不看');
  assert.ok(!text.includes('OWN-PRIVATE-LINE') && !text.includes('own.txt'), '项目自己排除的也不看');
  // 被 .gitignore 排除的也不看。列文件时为了快没有拿 git 逐个复核（大项目上那要几十秒），靠的是 rg 自己按 .gitignore 过滤，
  // 加上要把内容交出去的那一个文件单独再核一遍
  const root = batches({ '.gitignore': 'runs/\n' });
  gitInit(root);
  const ignored = await dataShapes(new Scope(root));
  assert.ok(!ignored.includes('runs/') && ignored.includes('notes/log/*.md（10 个）'), ignored);
  const partly = batches({ '.gitignore': 'runs/e12/\nruns/e11/result.json\n' });
  gitInit(partly);
  const p = await dataShapes(new Scope(partly));
  assert.ok(p.includes('例如 runs/e10/result.json：') && !p.includes('runs/e12') && !p.includes('runs/e11/result.json'), p);
});

test('调研开始时把样例交给模型；关掉 dataShapes 就不给', async () => {
  const root = batches();
  const good = submit('预热次数冻结为 80。', [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')]);
  const { eng, chat } = engine(root, [good]);
  await eng.search('预热次数是多少？');
  const user = chat.calls.find((c) => c.purpose === 'research').messages[1].content;
  assert.ok(user.includes('项目里成批出现的文件') && user.includes('runs/*/ 下的各个子目录里常有这些文件：result.json（12 个）'), user.slice(0, 600));
  assert.ok(user.indexOf('项目根目录：') < user.indexOf('项目里成批出现的文件') && user.indexOf('项目里成批出现的文件') < user.indexOf('问题：'), '放在目录之后、问题之前');
  const off = engine(root, [good], { cfg: { dataShapes: false }, home: path.join(root, '..', `${path.basename(root)}-off`) });
  await off.eng.search('预热次数是多少？');
  assert.ok(!off.chat.calls.find((c) => c.purpose === 'research').messages[1].content.includes('成批出现的文件'));
  // research 自己不找样例，给什么用什么
  const bare = scripted([good]);
  await research({ question: '预热次数是多少？', scope: new Scope(root), chat: bare, cfg: {} });
  assert.ok(!bare.calls[0].messages[1].content.includes('成批出现的文件'));
});

test('样例找一次要把文件列一遍，所以记着：进程里一份，Wiki 目录里一份给别的 session 用，过期再找', async () => {
  const root = batches();
  const { eng } = engine(root, []);
  const first = await eng.shapes();
  assert.ok(first.includes('runs/*/ 下的各个子目录里常有这些文件：result.json（12 个）'));
  const saved = JSON.parse(fs.readFileSync(path.join(root, '.searchwiki', 'shapes.json'), 'utf8'));
  assert.equal(saved.text, first);
  // 又多了一批文件：还没过期，用记着的
  const more = {};
  for (let i = 1; i <= 20; i++) more[`reports/w${pad(i)}.txt`] = `week ${i}\n`;
  writeTree(root, more);
  assert.equal(await eng.shapes(), first);
  // 别的 session（另一个进程）直接用存下来的那份，不用自己再找
  const other = engine(root, []).eng;
  assert.equal(await other.shapes(), first);
  // 过期了：这一次先用旧的，不让提问的人等；新的在后台找，找完下一次就用上了
  const expired = engine(root, [], { cfg: { shapesTtlSec: 0 } }).eng;
  assert.equal(await expired.shapes(), first, '过期的那份先顶着');
  await expired._shaping;
  assert.ok((await expired.shapes()).includes('reports/*.txt（20 个）'));
  // 存下来的那份坏了：当没有，重新找
  fs.writeFileSync(path.join(root, '.searchwiki', 'shapes.json'), '{"at": "x", 半截');
  assert.ok((await engine(root, []).eng.shapes()).includes('reports/*.txt（20 个）'));
  assert.equal(await engine(root, [], { cfg: { dataShapes: false } }).eng.shapes(), '');
  // 存下来的那份在 Wiki 自己的目录里，调研读不到它
  assert.throws(() => new Scope(root, { home: path.join(root, '.searchwiki') }).file('.searchwiki/shapes.json'));
});
