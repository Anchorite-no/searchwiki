// 命令行入口的测试：真的起进程跑 sw，检查输出和退出码。
// 命令行里没有模型，只能看和核对。词条和事实是子代理查出来、抽出来的，这里先在进程里用假模型存好，再用命令行去看。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, tmpRoot, engine, use, submit, claim, factsMsg, fact } from '../test-support/helpers.mjs';

const SW = fileURLToPath(new URL('../bin/sw.mjs', import.meta.url));
const STEPS = [use(['read', { path: 'notes/current.md' }]), submit('预热次数冻结为 80。', [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')])];

function sw(cwd, args, env = {}) {
  const base = { ...process.env };
  for (const k of ['SW_ROOT', 'SW_HOME']) delete base[k];
  const r = spawnSync(process.execPath, [SW, ...args], { cwd, encoding: 'utf8', env: { ...base, ...env } });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

test('命令行：帮助、空的 Wiki、不认识的命令', () => {
  const root = fixture();
  for (const args of [[], ['help'], ['--help'], ['-h']]) {
    const r = sw(root, args);
    assert.equal(r.code, 0);
    assert.match(r.out, /^用法：sw <命令> \[参数\]/);
    assert.match(r.out, /查新问题要在客户端里派 searchwiki 子代理/);
  }
  assert.equal(sw(root, ['list']).out, 'Wiki 里还没有词条。');
  assert.equal(sw(root, ['lint']).out, 'Wiki 里还没有词条。');
  const bad = sw(root, ['frobnicate']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /没有 frobnicate 这个命令/);
  const noq = sw(root, ['search']);
  assert.equal(noq.code, 1);
  assert.match(noq.err, /要问什么/);
  // 没有现成的词条：照实说，退出码不是 0，也不留下什么
  const miss = sw(root, ['search', '预热次数是多少？']);
  assert.equal(miss.code, 1);
  assert.equal(miss.out, '没有现成能用的词条。查新问题要在客户端里派 searchwiki 子代理。');
  assert.equal(miss.err, '');
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'entries')).length, 0);
  assert.equal(sw(root, ['list']).out, 'Wiki 里还没有词条。');
});

test('命令行：看现成的词条、看全文、标记、重新核对，一整套', async () => {
  const root = fixture();
  const made = await engine(root, STEPS).eng.search('预热次数是多少？');
  const id = made.entry.id;
  const a = sw(root, ['search', '预热次数是多少']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, new RegExp(`^\\[${id}\\] 已有词条`));
  assert.ok(a.out.includes('1. notes/current.md:3 预热冻结为 80'));
  assert.equal(sw(root, ['search', '预热次数', '是多少']).code, 1, '几个词分开写时拼成一句，和上一句不是同一个问题');
  assert.match(sw(root, ['open', id]).out, /> 预热次数冻结为 80，采样 40 次。/);
  assert.match(sw(root, ['list']).out, /^共 1 条：/);
  assert.equal(sw(root, ['lint']).code, 0);
  assert.equal(sw(root, ['flag', id, '想', '再确认']).out, `已标记 ${id}。`);
  assert.match(sw(root, ['lint']).out, /被标记有误/);
  assert.equal(sw(root, ['search', '预热次数是多少']).code, 1, '被标记有误的词条不再当现成的答案');

  // 原文改了之后，lint 用退出码报告有词条的引用对不上了
  const cur = path.join(root, 'notes', 'current.md');
  fs.writeFileSync(cur, fs.readFileSync(cur, 'utf8').replace('冻结为 80', '冻结为 96'));
  const lint = sw(root, ['lint']);
  assert.equal(lint.code, 1);
  assert.match(lint.out, /1 条引用已经对不上/);

  const missing = sw(root, ['open', 'w-0000000000']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /没有 w-0000000000 这条词条/);
  assert.equal(sw(root, ['flag', id]).code, 1, '标记要写原因');
});

test('命令行：build 只报还有多少没收，page 看页面', async () => {
  const root = fixture();
  assert.equal(sw(root, ['page']).out, 'Wiki 里还没有页面。先让 searchwiki 子代理执行 build，把笔记和证据收进来。');
  const before = sw(root, ['build']);
  assert.equal(before.code, 0, before.err);
  assert.equal(before.out, '有 3 个文件的新内容还没收进 Wiki。收录要在客户端里派 searchwiki 子代理执行 build。');
  assert.equal(sw(root, ['page']).out.startsWith('Wiki 里还没有页面'), true, '命令行的 build 不收');
  const { eng } = engine(root, [], { build: (req, file) => (file === 'notes/current.md' ? factsMsg([fact(3, '预热次数冻结为 80，采样 40 次。', '预热次数冻结为 80')]) : factsMsg([])) });
  await eng.build();
  assert.equal(sw(root, ['build']).out, '没有新写的内容要收。');
  assert.match(sw(root, ['page']).out, /^共 1 个页面（括号里是现在作数的事实条数）：\n主题\/预热（1）$/);
  const p = sw(root, ['page', '预热']);
  assert.match(p.out, /^【主题\/预热】1 条事实。/);
  assert.equal(p.out.split('\n').filter((l) => l.startsWith('- ')).length, 1);
  const none = sw(root, ['page', '不存在']);
  assert.equal(none.code, 1);
  assert.match(none.err, /没有叫「不存在」的页面/);
  fs.appendFileSync(path.join(root, 'notes', 'timing.md'), '预热次数冻结为 120，是 11 月改的。\n');
  assert.match(sw(root, ['build']).out, /^有 1 个文件的新内容还没收进 Wiki。/);
});

test('命令行：用量里，子代理做的那些只写次数，不写一串 0', async () => {
  const root = fixture();
  await engine(root, STEPS).eng.search('预热次数是多少？'); // 假模型报了 token 的：照原样写
  const u = sw(root, ['usage']);
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /^最近 24 小时的用量，从操作日志里算的：\n普通调研 1 次：读入 20 token/);
  assert.ok(!u.out.includes('记在客户端那边'));
  // 子代理来查的：日志里的 token 是 0
  const log = path.join(root, '.searchwiki', 'log.jsonl');
  fs.writeFileSync(log, `${JSON.stringify({ time: new Date().toISOString(), event: 'new', id: 'w-0123456789', prompt: 0, cached: 0, completion: 0 })}\n${JSON.stringify({ time: new Date().toISOString(), event: 'build', files: 2, calls: 3, prompt: 0, completion: 0 })}\n`);
  const v = sw(root, ['usage']);
  assert.equal(v.out, ['最近 24 小时的用量，从操作日志里算的：', '普通调研 1 次', '详查 0 次：读入 0 token（其中 0 命中缓存），写出 0', '收录时抽事实 3 段', '直接用词条 0 次，没有调用模型', '只写了次数的那几项是子代理做的，它用了多少 token 记在客户端那边，这里没有数。'].join('\n'));
  assert.equal(sw(root, ['usage', '--hours', 'abc']).code, 1);
});

test('命令行：项目目录和 Wiki 目录可以用选项或环境变量指定', async () => {
  const root = fixture();
  const home = tmpRoot('sw-home-');
  const elsewhere = tmpRoot('sw-cwd-');
  await engine(root, STEPS, { home }).eng.search('预热次数是多少？');
  const a = sw(elsewhere, ['search', '预热次数是多少？', '--root', root, '--home', home]);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /已有词条/);
  assert.ok(!fs.existsSync(path.join(root, '.searchwiki')) && !fs.existsSync(path.join(elsewhere, '.searchwiki')));
  assert.match(sw(elsewhere, ['list'], { SW_ROOT: root, SW_HOME: home }).out, /^共 1 条：/);
  const nodir = sw(elsewhere, ['list', '--root', path.join(elsewhere, 'nope')]);
  assert.equal(nodir.code, 1);
  assert.match(nodir.err, /项目目录不存在/);
  assert.ok(!nodir.err.includes('内部出错'));
});
