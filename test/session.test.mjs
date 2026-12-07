// 接线的测试：调研和收录里「问模型下一步做什么」这一步，换成停下来等子代理的下一次工具调用。
// 这里不起进程，直接拿 Sessions 和引擎来试；走 MCP 的整套流程在 mcp.test.mjs 里。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Sessions } from '../lib/session.mjs';
import { Engine } from '../lib/engine.mjs';
import { SwError } from '../lib/scope.mjs';
import { fixture, engine, use, submit, claim } from '../test-support/helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noModel = () => { throw new SwError('没有模型'); };
const GOOD = { answer: '预热次数冻结为 80。', claims: [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')], gaps: '' };
const ask = (content, ...tools) => ({ messages: [{ role: 'user', content }], tools: tools.map((name) => ({ name })) });

test('接线：没用到子代理就干完的活直接给结果；活里出的错原样抛出来', async () => {
  const S = new Sessions();
  const a = await S.start('x', async () => 42);
  assert.equal(a.final, 42);
  assert.equal(a.kind, 'x');
  assert.equal(S.live.size, 0);
  await assert.rejects(S.start('x', async () => { throw new SwError('坏了'); }), /坏了/);
  assert.equal(S.live.size, 0);
});

test('接线：问的话原样交给子代理，它调的工具当成回答交回去；规则只给一次', async () => {
  const S = new Sessions();
  const got = [];
  const r = await S.start('k', async (chat) => {
    const messages = [{ role: 'system', content: '规则' }, { role: 'user', content: '第一问' }];
    const a = await chat({ messages, tools: [{ name: 'grep' }, { name: 'submit' }] });
    got.push(a.message.tool_calls[0].function);
    messages.push({ role: 'assistant', content: '', tool_calls: a.message.tool_calls }, { role: 'tool', content: '结果一' }, { role: 'user', content: '该交了' });
    const b = await chat({ messages, tools: [{ name: 'submit' }] });
    got.push(b.message.tool_calls[0].function);
    // 换了一份对话，规则和上一份一样：不再重复给
    const c = await chat({ messages: [{ role: 'system', content: '规则' }, { role: 'user', content: '另一段' }], tools: [{ name: 'submit' }] });
    got.push(c.message.tool_calls[0].function);
    return 'done';
  });
  assert.match(r.ticket, /^t-[0-9a-f]{8}$/);
  assert.equal(r.text, '规则\n\n第一问');
  assert.equal((await S.step(r.ticket, 'grep', { pattern: 'x' })).text, '结果一\n\n该交了');
  // 这时候只剩 submit：别的工具不往下传，直接说现在能做什么
  assert.equal((await S.step(r.ticket, 'grep', {})).text, '现在只能调用 submit。');
  assert.equal((await S.step(r.ticket, 'submit', { answer: 'a' })).text, '另一段');
  const end = await S.step(r.ticket, 'submit', undefined);
  assert.equal(end.final, 'done');
  assert.equal(end.kind, 'k');
  assert.deepEqual(got, [{ name: 'grep', arguments: '{"pattern":"x"}' }, { name: 'submit', arguments: '{"answer":"a"}' }, { name: 'submit', arguments: '{}' }]);
  // 干完之后这个编号就没有了
  assert.throws(() => S.step(r.ticket, 'submit', {}), /没有 t-[0-9a-f]{8} 这个编号。它已经交过了/);
  for (const bad of ['', undefined, null, '   ']) assert.throws(() => S.step(bad, 'grep', {}), /缺少 ticket/);
  assert.throws(() => S.step('x'.repeat(500), 'grep', {}), (e) => e instanceof SwError && e.message.length < 200, '编号再长，报错也不把它整个抄回去');
});

test('接线：要模型直接回一句话的提问问不了，当场出错，不去等子代理', async () => {
  const S = new Sessions({ idleMs: 60000 });
  const t0 = Date.now();
  const r = await S.start('k', async (chat) => { try { await chat({ messages: [{ role: 'user', content: '判断一下' }] }); return '问成了'; } catch (e) { return e.message; } });
  assert.match(r.final, /要模型直接回答/);
  assert.ok(Date.now() - t0 < 2000);
});

test('接线：同一个编号的几次调用同时到达，按到达的先后一个一个来', async () => {
  const S = new Sessions();
  const r = await S.start('k', async (chat) => {
    const messages = [{ role: 'user', content: '开始' }];
    for (let i = 0; i < 3; i++) {
      const a = await chat({ messages, tools: [{ name: 'read' }] });
      await sleep(20 - i * 8); // 先到的反而慢一些，也不能乱
      messages.push({ role: 'tool', content: `读了 ${JSON.parse(a.message.tool_calls[0].function.arguments).path}` });
    }
    await chat({ messages, tools: [{ name: 'submit' }] });
    return 'ok';
  });
  const out = await Promise.all(['a.md', 'b.md', 'c.md'].map((p) => S.step(r.ticket, 'read', { path: p })));
  assert.deepEqual(out.map((x) => x.text), ['读了 a.md', '读了 b.md', '读了 c.md']);
  assert.equal((await S.step(r.ticket, 'submit', {})).final, 'ok');
});

// 这一条和下一条在保护被拿掉时会一直等下去，所以给它们限时：到点算失败，不让整个测试进程干等
test('接线：太久没有下一步就作废；作废之后剩下的每一步立刻出错，不再各等一回', { timeout: 15000 }, async () => {
  const S = new Sessions({ idleMs: 120 });
  const t0 = Date.now();
  let finished = 0;
  const r = await S.start('k', async (chat) => {
    const errs = [];
    // 像收录那样：一批里有好几段，每一段各问一次
    for (let i = 0; i < 6; i++) { try { await chat(ask(`第 ${i} 段`, 'submit_facts')); } catch (e) { errs.push(e.message); } }
    finished = Date.now();
    return errs;
  });
  assert.equal(r.text, '第 0 段');
  await S.live.get(r.ticket).done;
  assert.ok(finished - t0 >= 100, '先等够了才作废');
  assert.ok(finished - t0 < 120 * 3, `六段只等了一回，一共 ${finished - t0} 毫秒`);
  assert.equal(S.live.size, 0);
  assert.throws(() => S.step(r.ticket, 'submit_facts', { facts: [] }), /没有 t-[0-9a-f]{8} 这个编号。它已经交过了，或者太久没有下一步作废了/);
  // 一直有下一步的不受影响：每一步都重新计时
  const S2 = new Sessions({ idleMs: 150 });
  const k = await S2.start('k', async (chat) => { for (let i = 0; i < 4; i++) await chat(ask(`第 ${i} 步`, 'read')); return 'ok'; });
  let last = k;
  for (let i = 0; i < 4; i++) { await sleep(80); last = await S2.step(k.ticket, 'read', {}); }
  assert.equal(last.final, 'ok');
});

test('接线：客户端断开时，停着等的都作废，并且等它们各自收完尾', { timeout: 15000 }, async () => {
  const S = new Sessions();
  let released = 0;
  const job = async (chat) => { try { await chat(ask('等着', 'submit')); } finally { await sleep(30); released++; } };
  await S.start('a', job);
  await S.start('b', job);
  assert.equal(S.live.size, 2);
  await S.closeAll();
  assert.equal(released, 2);
  assert.equal(S.live.size, 0);
});

test('子代理来查：相近的词条不去问模型是不是同一个问题，当线索交给它；配了几路也只派一路；上限按工具调用的次数算', async () => {
  const root = fixture();
  // 先存一条词条。用的是事先写好回复的假模型，走的是程序自己问模型的那条路
  const seeded = engine(root, [use(['read', { path: 'notes/current.md' }]), submit(GOOD.answer, GOOD.claims)]);
  assert.equal((await seeded.eng.search('预热次数是多少？')).source, 'new');
  const eng = new Engine({ root, chat: noModel, cfg: { workers: 3, thoroughWorkers: 3 } });
  const S = new Sessions();
  const r = await S.start('search', (chat) => eng.search('预热的次数现在是多少？', { chat }));
  assert.ok(r.text, '问法不同，直接开始查');
  assert.match(r.text, /以前查过的相近问题「预热次数是多少？」/);
  assert.match(r.text, /最多 12 次工具调用，之后必须调用 submit/);
  assert.ok(!r.text.includes('每一轮尽量同时发出多个工具调用'));
  await S.step(r.ticket, 'grep', { pattern: '预热次数', path: 'notes' });
  const done = await S.step(r.ticket, 'submit', GOOD);
  assert.equal(done.final.source, 'new');
  assert.equal(done.final.entry.stat.workers, 1);
  assert.equal(done.final.entry.claims.length, 1);
  assert.deepEqual(done.final.entry.probes.map((p) => [p.pattern, p.path]), [['预热次数', 'notes']], '它用过的检索式记下来了');
  // 问过的再问：有现成的词条，不用子代理
  const hit = await S.start('search', (chat) => eng.search('预热的次数现在是多少', { chat }));
  assert.equal(hit.final.source, 'hit');
  // 详查：上限放宽到 (3 + 2) × 4
  const t = await S.start('search', (chat) => eng.search('预热次数是多少？', { chat, thorough: true }));
  assert.match(t.text, /最多 20 次工具调用/);
  await S.closeAll();
  assert.equal((await eng.lookup('预热次数是多少？')).source, 'hit', '详查没交成，原来的词条还在');
});

test('没有模型的地方只能看现成的词条：有就给，没有、被标记了、原文改了都说没有，不留痕迹', async () => {
  const root = fixture();
  const seeded = engine(root, [use(['read', { path: 'notes/current.md' }]), submit(GOOD.answer, GOOD.claims)]);
  const made = await seeded.eng.search('预热次数是多少？');
  const eng = new Engine({ root, chat: noModel });
  const hit = await eng.lookup('  预热次数是多少  ');
  assert.equal(hit.source, 'hit');
  assert.equal(hit.entry.id, made.entry.id);
  assert.equal(await eng.lookup('采样次数是多少？'), null);
  await assert.rejects(eng.lookup(''), /问题不能为空/);
  eng.flag(made.entry.id, '不对');
  assert.equal(await eng.lookup('预热次数是多少？'), null);
  assert.equal(eng.list().length, 1, '查不到的问题不会留下词条');
  assert.equal(await eng.unbuilt(), 3);
});
