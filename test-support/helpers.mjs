// 测试共用的小工具。放在 test 目录之外，免得被测试运行器当成测试文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Engine } from '../lib/engine.mjs';

export function tmpRoot(prefix = 'sw-test-') {
  // realpath：Windows 的临时目录常是 8.3 短路径，展开后测试里比较路径才稳
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function writeTree(root, files) {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
}

export function gitInit(root) {
  const r = spawnSync('git', ['init', '-q', root], { windowsHide: true });
  if (r.status !== 0) throw new Error('git init 失败');
}

// 一个小项目：笔记、证据、脚本、源码，外加几样不该被看到的东西。行号是固定的，测试里直接引用。
export const FIXTURE = {
  'notes/current.md': ['# 当前状态', '', '预热次数冻结为 80，采样 40 次。', '当前正式源码是 candidates/grid/v3/kernel.h。', '评测点 02 本地最快 12.231225 微秒，来自 evidence/t02。', ''].join('\n'),
  'notes/timing.md': ['# 预热', '', '预热次数从 20 改为 80 后，逐点耗时的波动从 6% 降到 1.5%。', '实验 t02 试过 40，波动 3.2%，未采用。', ''].join('\n'),
  'notes/win.md': ['# 路径记录', '', '    "candidate": "D:\\\\proj\\\\cand\\\\v17\\\\kernel.asc"', ''].join('\n'),
  'evidence/t01/plan.json': '{\n  "warmup": 80,\n  "sample": 40\n}\n',
  'evidence/t02/plan.json': '{\n  "warmup": 40,\n  "sample": 40\n}\n',
  'evidence/t02/summary.json': '{\n  "case02_us": 12.231225,\n  "pass": true\n}\n',
  'tools/run.py': ['def load(cfg):', '    # 预热次数，缺省 20', '    warm = cfg.get("warmup", 20)', '    return warm', ''].join('\n'),
  'src/kernel.h': ['#pragma once', 'inline int add(int a, int b) {', '\treturn a + b;', '}', ''].join('\r\n'),
};

export const PRIVATE = {
  '.state/lab.json': '{"token":"sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n',
  'tools/auth.json': '{"access_token":"abcdefabcdefabcdefabcdef"}\n',
  '.env': 'DEEPSEEK_API_KEY=sk-bbbbbbbbbbbbbbbbbbbbbbbbbbbb\n',
  'keys/id_rsa': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n',
  'notes/leak.md': '调试时用过 Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 这个头，warmup 也在这一行。\n',
};

export function fixture(extra = {}) {
  const root = tmpRoot();
  writeTree(root, { ...FIXTURE, ...extra });
  return root;
}

// ---- 脚本化的假模型：按顺序吐出事先写好的回复，并记下每次收到了什么 ----

let seq = 0;
/** 一条带工具调用的模型回复。calls: [[工具名, 参数对象或原始字符串], …] */
export const use = (...calls) => ({ content: '', tool_calls: calls.map(([name, args]) => ({ id: `c${++seq}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })) });
export const submit = (answer, claims = [], gaps = '') => use(['submit', { answer, claims, gaps }]);
export const claim = (p, start, quote, text = '一条事实') => ({ text, path: p, start, end: start, quote });
/** build 时模型的一条回复：提交这些事实。每项 { text, start, quote, pages, replaces? } */
export const factsMsg = (list) => use(['submit_facts', { facts: list.map((f) => ({ end: f.start, ...f })) }]);
export const fact = (start, quote, text, pages = ['主题/预热'], replaces) => ({ text, start, end: start, quote, pages, ...(replaces ? { replaces } : {}) });

/**
 * @param {Array<object|Function|Error>} steps 调研时依次返回的回复；用完了就一直重复最后一个
 * @param {{match?: Function, build?: Function, wiki?: Function}} [opts] match: 相近问题判断时返回词条编号或 null。
 *   build: 收录文件时模型的回复，(请求, 文件路径) → 回复；不写就是「没有值得记的」
 *   wiki: 只看 Wiki 回答那一步的回复；不写就是「不够，要去查」
 */
export function scripted(steps, { match, build, wiki } = {}) {
  const calls = [];
  let i = 0;
  const chat = async (req) => {
    calls.push(JSON.parse(JSON.stringify({ messages: req.messages, tools: (req.tools || []).map((t) => t.name), purpose: req.purpose, effort: req.effort ?? null, forceTool: req.forceTool ?? null, budgetMs: req.budgetMs ?? null })));
    if (req.purpose === 'match') return { message: { content: JSON.stringify({ id: match ? await match(req) : null }) }, usage: {}, ms: 1 };
    if (req.purpose === 'wiki') {
      const out = wiki ? await wiki(req) : use(['need_more', { missing: '' }]);
      if (out instanceof Error) throw out;
      return { message: out, usage: { prompt: 20, cached: 0, completion: 8 }, ms: 1 };
    }
    if (req.purpose === 'build') {
      const file = (String(req.messages[1].content).match(/^文件：(\S+)（/) || [])[1];
      const out = build ? await build(req, file) : factsMsg([]);
      if (out instanceof Error) throw out;
      return { message: out, usage: { prompt: 10, cached: 0, completion: 5 }, ms: 1 };
    }
    const step = steps[Math.min(i, steps.length - 1)];
    i++;
    const out = typeof step === 'function' ? await step(req, i) : step;
    if (out instanceof Error) throw out;
    return { message: out, usage: { prompt: 10, cached: 0, completion: 5 }, ms: 1 };
  };
  chat.calls = calls;
  chat.count = (purpose = 'research') => calls.filter((c) => c.purpose === purpose).length;
  /** 模型一共看到过的全部文字，用来检查不该发出去的东西有没有发出去 */
  chat.seen = () => calls.flatMap((c) => c.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))).join('\n');
  return chat;
}

export function engine(root, steps, opts = {}) {
  const chat = Array.isArray(steps) ? scripted(steps, opts) : steps;
  // 测试里默认不按新内容的长度限制抽几条（夹具文件都很短），要测这个限制的测试自己设
  const eng = new Engine({ root, home: opts.home, chat, cfg: { checkNewHits: true, buildCharsPerFact: 1, buildMaxFacts: 25, ...(opts.cfg || {}) } });
  return { eng, chat };
}

// 可复现的随机数
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
