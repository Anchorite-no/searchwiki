// MCP 入口的测试：真的起进程，在标准输入输出上按协议收发。
// 进程里没有模型：查找和抽事实由客户端里的子代理一步步调工具来做。这里的测试自己扮演那个子代理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, tmpRoot } from '../test-support/helpers.mjs';

const MCP = fileURLToPath(new URL('../mcp.mjs', import.meta.url));
const NAMES = ['search', 'grep', 'glob', 'ls', 'read', 'submit', 'build', 'submit_facts', 'open', 'page', 'flag'];

function start(root, env = {}, args = []) {
  const base = { ...process.env };
  for (const k of ['SW_ROOT', 'SW_HOME', 'SW_IDLE_MS', 'SW_DEBUG_LOG']) delete base[k];
  const child = spawn(process.execPath, [MCP, ...args], { cwd: root, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const loose = []; // 没有编号的回复（比如收到坏 JSON 时的报错）
  let next = 1;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== null && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } else loose.push(msg);
  });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const api = {
    child, loose, exited,
    stderr: () => stderr,
    raw: (line) => child.stdin.write(`${line}\n`),
    request: (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); }),
    tool: async (name, args) => { const r = await api.request('tools/call', { name, arguments: args }); return { text: r.result.content[0].text, isError: r.result.isError }; },
    close: async () => { child.stdin.end(); return exited; },
  };
  return api;
}
const idIn = (text) => text.match(/\[(w-[0-9a-f]{10})\]/)[1];
const ticketIn = (text) => (text.match(/编号是 (t-[0-9a-f]{8})/) || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSWER = (q) => ({ answer: `预热次数冻结为 80。（${q}）`, claims: [{ text: '预热冻结为 80', path: 'notes/current.md', start: 3, end: 3, quote: '预热次数冻结为 80，采样 40 次。' }], gaps: '' });

/** 扮演子代理查一个问题：有现成的词条就直接拿到；没有就读一个文件，再交一份带出处的结论。 */
async function ask(s, question, opts = {}) {
  const a = await s.tool('search', { question, ...opts });
  const ticket = ticketIn(a.text);
  if (!ticket) return a;
  await s.tool('read', { ticket, path: 'notes/current.md' });
  return s.tool('submit', { ticket, ...ANSWER(question) });
}

/** 扮演子代理收一批：新内容里有「预热次数冻结为」那一行就抽一条事实，别的都不抽。 */
async function buildOnce(s) {
  let r = await s.tool('build', {});
  const ticket = ticketIn(r.text);
  const texts = [r.text];
  while (ticket && !r.isError && r.text.includes('内容（+ 开头的是新内容）')) {
    const m = r.text.match(/^\+(\d+): (预热次数冻结为 \d+[^\n]*)$/m);
    const facts = m ? [{ text: m[2].slice(0, 12), start: Number(m[1]), end: Number(m[1]), quote: m[2], pages: ['主题/预热'] }] : [];
    r = await s.tool('submit_facts', { ticket, facts });
    texts.push(r.text);
  }
  return { ...r, texts };
}

test('MCP：握手、工具列表、心跳', async () => {
  const s = start(fixture());
  const init = await s.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test' } });
  assert.equal(init.result.serverInfo.name, 'searchwiki');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.match(init.result.instructions, /不要自己一轮一轮地搜：派 searchwiki 子代理/);
  assert.match(init.result.instructions, /笔记和证据照常写，不用另外往 Wiki 里记/);
  assert.match(init.result.instructions, /派 searchwiki 子代理执行 build/);
  const list = await s.request('tools/list');
  assert.deepEqual(list.result.tools.map((t) => t.name), NAMES);
  const by = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  assert.deepEqual(by.search.inputSchema.required, ['question']);
  // 调研和收录中途的每一步都要带编号
  for (const [name, req] of [['grep', ['ticket', 'pattern']], ['glob', ['ticket', 'pattern']], ['ls', ['ticket', 'path']], ['read', ['ticket', 'path']], ['submit', ['ticket', 'answer', 'claims', 'gaps']], ['submit_facts', ['ticket', 'facts']]]) {
    assert.deepEqual(by[name].inputSchema.required, req, name);
    assert.equal(by[name].inputSchema.properties.ticket.type, 'string');
  }
  assert.ok(by.grep.inputSchema.properties.sort, '按数值排序的选项还在');
  assert.deepEqual((await s.request('ping')).result, {});
  assert.equal(await s.close(), 0);
  assert.equal(s.stderr(), '');
});

test('MCP：问、再问、看全文、标记，一整套', async () => {
  const root = fixture();
  const s = start(root);
  const first = await s.tool('search', { question: '预热次数是多少？' });
  assert.equal(first.isError, false);
  assert.match(first.text, /^没有现成能用的词条，要现查。编号是 t-[0-9a-f]{8}：/);
  // 第一次拿到的是全套材料：规则、项目根目录、问题
  assert.match(first.text, /最多 12 次工具调用，之后必须调用 submit/);
  assert.match(first.text, /用 searchwiki 的 grep、glob、ls、read/);
  assert.match(first.text, /项目根目录：\n\. 下共 \d+ 项。/);
  assert.match(first.text, /问题：预热次数是多少？\n\n这个问题必须用 submit 交（带上 ticket "t-[0-9a-f]{8}"），材料里现成的事实已经够回答时也一样。只有 submit 的返回才是结果，不要直接用文字回答。$/);
  const ticket = ticketIn(first.text);
  const read = await s.tool('read', { ticket, path: 'notes/current.md' });
  assert.match(read.text, /^notes\/current\.md 共 \d+ 行/);
  assert.ok(!read.text.includes('你是一个项目的调研助手'), '规则只给一次');
  const g = await s.tool('grep', { ticket, pattern: '预热次数', path: 'notes' });
  assert.match(g.text, /^共 \d+ 处命中/);
  const a = await s.tool('submit', { ticket, ...ANSWER('预热次数是多少？') });
  assert.equal(a.isError, false);
  assert.match(a.text, /^\[w-[0-9a-f]{10}\] 新调研，用时 /);
  assert.ok(a.text.includes('1. notes/current.md:3 预热冻结为 80'));
  const id = idIn(a.text);
  // 交过之后这个编号就不能再用了
  const again = await s.tool('read', { ticket, path: 'notes/current.md' });
  assert.equal(again.isError, true);
  assert.match(again.text, /没有 t-[0-9a-f]{8} 这个编号/);

  const b = await s.tool('search', { question: '预热次数是多少' });
  assert.match(b.text, /已有词条/);
  assert.equal(ticketIn(b.text), undefined, '有现成的词条时直接给结论，不用再查');
  const o = await s.tool('open', { id });
  assert.ok(o.text.includes('> 预热次数冻结为 80，采样 40 次。'));
  assert.match(o.text, /用过的检索式：\n {2}"预热次数" 在 notes/, '子代理用过的检索式记在词条里，以后靠它判断结论过没过时');
  const f = await s.tool('flag', { id, reason: '想再确认一下' });
  assert.match(f.text, new RegExp(`^已标记 ${id}`));
  const c = await ask(s, '预热次数是多少？');
  assert.match(c.text, /原来的词条已经过时，重新调研/);
  const d = await ask(s, '预热次数是多少？', { fresh: true });
  assert.match(d.text, /重新调研/);
  await s.close();
  assert.ok(fs.existsSync(path.join(root, '.searchwiki', 'entries', `${id}.json`)));
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0);
});

test('MCP：出处对不上的断言被剔除，结果里说明', async () => {
  const s = start(fixture());
  const first = await s.tool('search', { question: '采样次数是多少？' });
  const ticket = ticketIn(first.text);
  const r = await s.tool('submit', {
    ticket, answer: '采样 40 次。', gaps: '',
    claims: [
      { text: '采样 40 次', path: 'notes/current.md', start: 3, end: 3, quote: '预热次数冻结为 80，采样 40 次。' },
      { text: '采样 99 次', path: 'notes/current.md', start: 3, end: 3, quote: '这句话原文里没有。' },
      { text: '密钥在这里', path: '.env', start: 1, end: 1, quote: 'DEEPSEEK_API_KEY' },
    ],
  });
  assert.match(r.text, /新调研/);
  assert.ok(r.text.includes('1. notes/current.md:3 采样 40 次'));
  assert.ok(!r.text.includes('采样 99 次'));
  assert.match(r.text, /注意：2 条断言的出处对不上，已剔除。/);
  await s.close();
});

test('MCP：查找的次数用完之后只能交；这时候再查，直接告诉它现在能做什么', async () => {
  const root = fixture({ '.searchwiki/config.json': '{"rounds": 1}\n' });
  const s = start(root);
  const first = await s.tool('search', { question: '预热次数是多少？' });
  assert.match(first.text, /最多 4 次工具调用/);
  const ticket = ticketIn(first.text);
  for (let i = 0; i < 3; i++) assert.ok(!(await s.tool('ls', { ticket, path: 'notes' })).text.includes('查找到此为止'));
  const last = await s.tool('ls', { ticket, path: 'notes' });
  assert.match(last.text, /^notes 下共 \d+ 项。[\s\S]*查找到此为止。现在调用 submit 提交/);
  const late = await s.tool('grep', { ticket, pattern: '预热' });
  assert.equal(late.isError, false);
  assert.equal(late.text, '现在只能调用 submit。');
  assert.match((await s.tool('submit', { ticket, ...ANSWER('预热次数是多少？') })).text, /新调研/);
  await s.close();
});

test('MCP：同一个编号的几次调用同时到达，一个一个来，结果各归各', async () => {
  const s = start(fixture());
  const ticket = ticketIn((await s.tool('search', { question: '预热次数是多少？' })).text);
  const [a, b, c] = await Promise.all([s.tool('read', { ticket, path: 'notes/current.md' }), s.tool('ls', { ticket, path: 'evidence' }), s.tool('glob', { ticket, pattern: 'notes/*.md' })]);
  assert.match(a.text, /^notes\/current\.md 共 /);
  assert.match(b.text, /^evidence 下共 2 项。/);
  assert.match(c.text, /^共 3 个文件。/);
  assert.match((await s.tool('submit', { ticket, ...ANSWER('预热次数是多少？') })).text, /新调研/);
  await s.close();
});

test('MCP：build 把笔记收进 Wiki，page 看页面，事实可以标记有误', async () => {
  const root = fixture();
  const s = start(root);
  assert.match((await s.tool('page', {})).text, /^Wiki 里还没有页面。先让 searchwiki 子代理执行 build/);
  const b = await buildOnce(s);
  assert.equal(b.isError, false);
  assert.match(b.texts[0], /^有新内容要收。编号是 t-[0-9a-f]{8}：/);
  assert.match(b.texts[0], /你在为一个项目维护一份大家共用的 Wiki/);
  assert.match(b.texts[0], /每一段最多抽几条写在那一段的开头/);
  assert.match(b.texts[0], /\n\n看完这一段调用 submit_facts（带上 ticket "t-[0-9a-f]{8}"），没有值得记的也要交一个空列表。$/);
  assert.equal(b.texts.length, 4, '三个文件各一段，最后一次交回的是结果');
  for (const t of b.texts.slice(0, 3)) { assert.match(t, /文件：notes\/\w+\.md（/); assert.match(t, /这一段最多抽 \d+ 条。/); }
  for (const t of b.texts.slice(1)) assert.ok(!t.includes('你在为一个项目维护'), '规则只给一次，后面各段不重复');
  assert.match(b.text, /^收了 3 个文件，新增 1 条事实，用时 /);
  assert.match(b.text, /涉及的页面：主题\/预热/);
  assert.ok(!b.text.includes('token'), '子代理用了多少 token 这里不知道，不写');
  assert.match((await s.tool('build', {})).text, /^没有新写的内容要收。$/);
  assert.match((await s.tool('page', {})).text, /^共 1 个页面（括号里是现在作数的事实条数）：\n主题\/预热（1）$/);
  const p = await s.tool('page', { name: '预热' });
  assert.match(p.text, /^【主题\/预热】1 条事实。/);
  const fid = p.text.match(/(f-[0-9a-f]{10})/)[1];
  // 项目里新写了一行笔记，再 build 一次就进来了
  fs.appendFileSync(path.join(root, 'notes', 'timing.md'), '预热次数冻结为 120，是 11 月改的。\n');
  assert.match((await buildOnce(s)).text, /^收了 1 个文件，新增 1 条事实/);
  assert.match((await s.tool('page', { name: '主题/预热' })).text, /^【主题\/预热】2 条事实。/);
  const f = await s.tool('flag', { id: fid, reason: '这条已经不对了' });
  assert.equal(f.text, `已标记 ${fid}。这条事实不再用来回答问题。`);
  assert.match((await s.tool('page', { name: '预热' })).text, /^【主题\/预热】1 条事实，另有 1 条已过时。[\s\S]*（被标记有误：这条已经不对了）/);
  for (const [args, re] of [[{ name: '没有这个页面' }, /没有叫「没有这个页面」的页面/], [{ name: { a: 1 } }, /没有叫/], [{ name: 42 }, /没有叫「42」的页面/]]) {
    const r = await s.tool('page', args);
    assert.equal(r.isError, true);
    assert.match(r.text, re);
  }
  assert.equal((await s.tool('flag', { id: 'f-0000000000', reason: 'x' })).isError, true);
  await s.close();
  assert.ok(fs.existsSync(path.join(root, '.searchwiki', 'wiki', 'pages.md')));
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0);
});

test('MCP：收录时抽的事实照样逐条核对；收录的编号上不能做别的', async () => {
  const root = fixture();
  const s = start(root);
  let r = await s.tool('build', {});
  const ticket = ticketIn(r.text);
  assert.equal((await s.tool('grep', { ticket, pattern: '预热' })).text, '现在只能调用 submit_facts。');
  let dropped = 0;
  while (r.text.includes('内容（+ 开头的是新内容）')) {
    const cur = /文件：notes\/current\.md（/.test(r.text);
    // current.md 这一段：一条照抄原文的，一条原文里没有的
    const facts = cur ? [{ text: '预热次数冻结为 80', start: 3, end: 3, quote: '预热次数冻结为 80，采样 40 次。', pages: ['主题/预热'] }, { text: '预热次数冻结为 999', start: 3, end: 3, quote: '预热次数冻结为 999。', pages: ['主题/预热'] }] : [];
    if (cur) dropped++;
    r = await s.tool('submit_facts', { ticket, facts });
  }
  assert.equal(dropped, 1);
  assert.match(r.text, /^收了 3 个文件，新增 1 条事实/);
  assert.match(r.text, /1 条没通过核对，没有收：原文里没有这段引用 1 条。/);
  await s.close();
});

test('MCP：调研结果后面提一句还有多少新内容没收；收完就不提了', async () => {
  const root = fixture();
  const s = start(root);
  const a = await ask(s, '预热次数是多少？');
  assert.match(a.text, /\n另外：有 3 个文件的新内容还没收进 Wiki，可以让 searchwiki 子代理执行一次 build。$/);
  await buildOnce(s);
  const b = await ask(s, '采样次数是多少？');
  assert.match(b.text, /新调研/);
  assert.ok(!b.text.includes('还没收进 Wiki'));
  // 调研的时候不会顺手去收：没有可以在后台自己干活的模型
  const root2 = fixture({ '.searchwiki/config.json': '{"autoBuild": true}\n' });
  const s2 = start(root2);
  await ask(s2, '预热次数是多少？');
  assert.match((await s2.tool('page', {})).text, /^Wiki 里还没有页面/);
  await Promise.all([s.close(), s2.close()]);
});

test('MCP：参数不对时回一条看得懂的错误，进程不退出', async () => {
  const s = start(fixture());
  const bad = [
    ['search', {}, /问题不能为空/], ['search', { question: '' }, /问题不能为空/], ['search', { question: { a: 1 } }, /问题不能为空/], ['search', { question: ['x'] }, /问题不能为空/],
    ['search', { question: '长'.repeat(1001) }, /问题太长/], ['open', {}, /没有 .* 这条词条/], ['open', { id: 'w-0000000000' }, /没有 w-0000000000 这条词条/],
    ['open', { id: '../../etc/passwd' }, /没有 .* 这条词条/], ['flag', { id: 'w-0000000000', reason: 'x' }, /没有 w-0000000000 这条词条/], ['flag', { id: 'w-0000000000' }, /请写明哪里不对/],
    ['rm', { path: '/' }, /没有 rm 这个工具/], [undefined, {}, /没有 undefined 这个工具/],
    ['grep', { pattern: 'x' }, /缺少 ticket。先调用 search 或 build/], ['read', { ticket: 't-00000000', path: 'a' }, /没有 t-00000000 这个编号/], ['submit', { ticket: { a: 1 }, answer: 'x' }, /这个编号/],
    ['submit_facts', { ticket: '../../x', facts: [] }, /这个编号/],
  ];
  for (const [name, args, re] of bad) {
    const r = await s.tool(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(r.text, re);
    assert.ok(!r.text.includes('内部出错'), r.text);
  }
  for (const args of [null, 'str', 42, ['a']]) {
    const r = await s.request('tools/call', { name: 'search', arguments: args });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /问题不能为空/);
  }
  // 调研中途工具的参数不对：回的是说明，这次调研还能接着做
  const ticket = ticketIn((await s.tool('search', { question: '还活着吗：预热是多少' })).text);
  for (const [name, args, re] of [['grep', {}, /出错：缺少 pattern/], ['read', { path: '../outside.txt' }, /出错：/], ['read', { path: '.env' }, /出错：/], ['ls', { path: 'nope' }, /目录不存在/]]) {
    const r = await s.tool(name, { ticket, ...args });
    assert.equal(r.isError, false, name);
    assert.match(r.text, re);
  }
  assert.match((await s.tool('submit', { ticket, ...ANSWER('还活着吗：预热是多少') })).text, /新调研/);
  await s.close();
});

test('MCP：协议层的坏输入各有各的错误码，通知不回复', async () => {
  const s = start(fixture());
  s.raw('this is not json');
  s.raw('[1,2,3]');
  s.raw('"just a string"');
  s.raw('');
  s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'some/unknown-notification' }));
  const unknown = await s.request('no/such/method');
  assert.equal(unknown.error.code, -32601);
  assert.deepEqual((await s.request('ping')).result, {});
  assert.deepEqual(s.loose.map((m) => m.error.code), [-32700, -32600, -32600]);
  await s.close();
});

test('MCP：几个问题同时查，各有各的编号，回复各归各', async () => {
  const s = start(fixture());
  const qs = ['问题一：预热是多少', '问题二：采样是多少', '问题三：源码在哪', '问题四：最快多少'];
  const rs = await Promise.all(qs.map((q) => ask(s, q)));
  rs.forEach((r, i) => assert.ok(r.text.includes(`问：${qs[i]}`), `第 ${i} 个回复对错了问题`));
  assert.equal(new Set(rs.map((r) => idIn(r.text))).size, 4);
  await s.close();
});

test('MCP：两个 session 同时查同一个问题，只查一次，后来的那个等到结果直接用', async () => {
  const root = fixture();
  const a = start(root);
  const b = start(root);
  await Promise.all([a.request('ping'), b.request('ping')]);
  const first = await a.tool('search', { question: '预热次数是多少？' });
  const ticket = ticketIn(first.text);
  assert.ok(ticket);
  let done = false;
  const waiting = b.tool('search', { question: '预热次数是多少' }).then((r) => { done = true; return r; });
  await sleep(400);
  assert.equal(done, false, '那边还在查，这边先等着');
  await a.tool('read', { ticket, path: 'notes/current.md' });
  const ra = await a.tool('submit', { ticket, ...ANSWER('预热次数是多少？') });
  const rb = await waiting;
  assert.match(ra.text, /新调研/);
  assert.equal(rb.isError, false);
  assert.match(rb.text, /已有词条/);
  assert.equal(idIn(ra.text), idIn(rb.text));
  await Promise.all([a.close(), b.close()]);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'entries')).length, 1);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0);
});

test('MCP：一个子代理正查着，另一个问同一个问题的等它交完直接用；等的时候不耽误别的调用', async () => {
  const s = start(fixture());
  const ticket = ticketIn((await s.tool('search', { question: '预热次数是多少？' })).text);
  let done = false;
  const second = s.tool('search', { question: '预热次数是多少' }).then((r) => { done = true; return r; });
  await sleep(300);
  assert.equal(done, false, '第一个还没交，第二个等着');
  // 第二个调用停在那里，第一个子代理的每一步照常能做：进程不是排着队一个一个处理的
  await s.tool('read', { ticket, path: 'notes/current.md' });
  const a = await s.tool('submit', { ticket, ...ANSWER('预热次数是多少？') });
  const b = await second;
  assert.match(a.text, /新调研/);
  assert.match(b.text, /已有词条/);
  assert.equal(idIn(a.text), idIn(b.text));
  await s.close();
});

test('MCP：两个 session 同时收，别人正收着的文件不碰，收过的也不再收一遍', async () => {
  const root = fixture();
  const a = start(root);
  const b = start(root);
  let ra = await a.tool('build', {});
  const ta = ticketIn(ra.text);
  const first = ra.text.match(/文件：(notes\/\w+\.md)（/)[1];
  // b 这时候来收：a 手上的那个文件跳过，另外两个它收掉
  const rb = await buildOnce(b);
  assert.match(rb.text, /^收了 2 个文件/);
  assert.match(rb.text, /1 个文件别的 session 正在收，这次没有碰。/);
  assert.ok(!rb.texts.some((t) => t.includes(`文件：${first}（`)));
  // a 接着交：手上这个交完就结束，后面两个已经被 b 收过，不再给它
  ra = await a.tool('submit_facts', { ticket: ta, facts: [] });
  assert.match(ra.text, /^收了 1 个文件/);
  await Promise.all([a.close(), b.close()]);
  const c = start(root);
  assert.equal((await c.tool('build', {})).text, '没有新写的内容要收。');
  await c.close();
});

test('MCP：调研没完成时回的是说明；子代理太久没有下一步，这一次作废，占着的问题放掉', async () => {
  const root = fixture();
  const s = start(root, { SW_IDLE_MS: '300' });
  // 连着几次交的都不是合法的格式
  const t1 = ticketIn((await s.tool('search', { question: '格式不对：预热是多少' })).text);
  let r;
  for (let i = 0; i < 3; i++) r = await s.tool('submit', { ticket: t1, answer: { not: 'a string' } });
  assert.equal(r.isError, false, '调研没完成不算协议错误，回的是说明');
  assert.match(r.text, /^调研没有完成：模型连续几次提交的内容都不是合法格式/);
  // 开了头就不管了
  const t2 = ticketIn((await s.tool('search', { question: '没有下文：预热是多少' })).text);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 1, '查的时候占着这个问题');
  await sleep(700);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0);
  const late = await s.tool('read', { ticket: t2, path: 'notes/current.md' });
  assert.equal(late.isError, true);
  assert.match(late.text, /没有 t-[0-9a-f]{8} 这个编号。它已经交过了，或者太久没有下一步作废了/);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'entries')).length, 0, '没交成的不留词条');
  // 作废之后重新来一遍是可以的
  assert.match((await ask(s, '没有下文：预热是多少')).text, /新调研/);
  await s.close();
});

test('MCP：客户端断开时，查到一半和收到一半的都作废，进程正常退出', async () => {
  const root = fixture();
  const s = start(root);
  assert.ok(ticketIn((await s.tool('search', { question: '收尾的问题：预热是多少' })).text));
  assert.ok(ticketIn((await s.tool('build', {})).text));
  assert.ok(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length >= 2);
  const code = await Promise.race([s.close(), sleep(8000).then(() => 'still running')]);
  if (code !== 0) s.child.kill();
  assert.equal(code, 0, '不等子代理了，马上退出');
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'pending')).length, 0);
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'entries')).length, 0);
  // 收到一半的文件没有记成已经收过，下次照常收
  const s2 = start(root);
  assert.match((await buildOnce(s2)).text, /^收了 3 个文件，新增 1 条事实/);
  await s2.close();
});

test('MCP：项目目录和 Wiki 目录可以用环境变量指定', async () => {
  const root = fixture();
  const home = tmpRoot('sw-home-');
  const elsewhere = tmpRoot('sw-cwd-');
  const s = start(elsewhere, { SW_ROOT: root, SW_HOME: home });
  const r = await ask(s, '预热次数是多少？');
  assert.match(r.text, /新调研/);
  await s.close();
  assert.equal(fs.readdirSync(path.join(home, 'entries')).length, 1);
  assert.ok(!fs.existsSync(path.join(root, '.searchwiki')));
  assert.ok(!fs.existsSync(path.join(elsewhere, '.searchwiki')));
});

test('MCP：带 --only-enabled 启动时，只在启用过的项目里干活；没启用的项目里不列工具、不碰文件', async () => {
  // 全局注册（对所有项目生效）时用这个开关
  const root = fixture();
  const off = start(root, {}, ['--only-enabled']);
  const hello = await off.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 't' } });
  assert.equal(hello.result.serverInfo.name, 'searchwiki');
  assert.ok(!('instructions' in hello.result), '没启用的项目里不教 Agent 用它');
  assert.deepEqual((await off.request('tools/list', {})).result.tools, []);
  for (const [name, args] of [['search', { question: '预热次数是多少？' }], ['build', {}], ['grep', { ticket: 't-00000000', pattern: 'x' }]]) {
    const r = await off.tool(name, args);
    assert.equal(r.isError, true);
    assert.match(r.text, /这个项目没有启用 Search Wiki/);
  }
  await off.close();
  assert.equal(fs.existsSync(path.join(root, '.searchwiki')), false, '什么都没建');
  // 项目里有 .searchwiki/config.json 就算启用了
  fs.mkdirSync(path.join(root, '.searchwiki'));
  fs.writeFileSync(path.join(root, '.searchwiki', 'config.json'), '{}\n');
  const on = start(root, {}, ['--only-enabled']);
  const hi = await on.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 't' } });
  assert.match(hi.result.instructions, /派 searchwiki 子代理/);
  assert.deepEqual((await on.request('tools/list', {})).result.tools.map((t) => t.name), NAMES);
  assert.match((await ask(on, '预热次数是多少？')).text, /新调研/);
  await on.close();
  // 不带这个开关：在哪个项目里启动就在哪个项目里干活
  const plain = start(fixture());
  assert.equal((await plain.request('tools/list', {})).result.tools.length, NAMES.length);
  await plain.close();
});

// 扮演会用 roots 报目录的客户端（Antigravity）：第一次问给空列表并通知变了，之后给打开的文件夹。delayMs：回第二次之前等多久
function answerRoots(s, dir, delayMs = 0) {
  let calls = 0;
  const timer = setInterval(() => {
    for (const m of s.loose.splice(0)) {
      if (m.method !== 'roots/list') { s.loose.push(m); continue; }
      calls += 1;
      if (calls === 1) {
        s.raw(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [] } }));
        s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }));
      } else setTimeout(() => s.raw(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [{ uri: pathToFileURL(dir).href }] } })), delayMs);
    }
  }, 5);
  return () => clearInterval(timer);
}
const enable = (root) => { fs.mkdirSync(path.join(root, '.searchwiki')); fs.writeFileSync(path.join(root, '.searchwiki', 'config.json'), '{}\n'); };
const ROOTS_HELLO = { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client' }, capabilities: { roots: { listChanged: true } } };

test('MCP：当前目录没启用、客户端用 roots 报了打开的目录时（Antigravity 起服务时当前目录是它的安装目录），换到 roots 里启用了的项目', async () => {
  const root = fixture();
  enable(root);
  const elsewhere = tmpRoot('sw-cwd-');
  const s = start(elsewhere, {}, ['--only-enabled']);
  const stop = answerRoots(s, root);
  await s.request('initialize', ROOTS_HELLO);
  s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await s.request('tools/list', {})).result.tools.map((t) => t.name), NAMES, '等到 roots 再答工具列表');
  assert.match((await ask(s, '预热次数是多少？')).text, /新调研/);
  stop();
  await s.close();
  assert.equal(fs.readdirSync(path.join(root, '.searchwiki', 'entries')).length, 1);
  assert.ok(!fs.existsSync(path.join(elsewhere, '.searchwiki')));

  // 根目录用 SW_ROOT 钉死了就不问 roots，照旧在 SW_ROOT 干活
  const pinned = start(elsewhere, { SW_ROOT: elsewhere }, ['--only-enabled']);
  await pinned.request('initialize', ROOTS_HELLO);
  pinned.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await pinned.request('tools/list', {})).result.tools, []);
  await sleep(50);
  assert.equal(pinned.loose.filter((m) => m.method === 'roots/list').length, 0);
  await pinned.close();
});

test('MCP：roots 来晚了，先答没有工具，换好目录以后通知客户端重新取', async () => {
  const root = fixture();
  enable(root);
  const s = start(tmpRoot('sw-cwd-'), { SW_ROOTS_WAIT_MS: '50' }, ['--only-enabled']);
  const stop = answerRoots(s, root, 300);
  await s.request('initialize', ROOTS_HELLO);
  s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await s.request('tools/list', {})).result.tools, []);
  for (let i = 0; i < 200 && !s.loose.some((m) => m.method === 'notifications/tools/list_changed'); i++) await sleep(10);
  assert.ok(s.loose.some((m) => m.method === 'notifications/tools/list_changed'), '换好目录后通知工具变了');
  assert.deepEqual((await s.request('tools/list', {})).result.tools.map((t) => t.name), NAMES);
  stop();
  await s.close();
});
