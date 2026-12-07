// 调研和收录里要动脑的那一步，原来是调一个模型接口。现在没有接口了：干这个活的是客户端里的一个子代理，
// 它通过 MCP 工具一步一步来。这里把两边接起来。
// research 和 build 里的循环照旧写成「问模型下一步做什么 → 执行 → 再问」，只是「问模型」这一步
// 变成停下来，等子代理的下一次工具调用；它调用了什么，就当成模型的回答交回去。
// 所以给线索、执行检索、核对出处、入库这些都没有变，变的只是谁来想下一步。
import crypto from 'node:crypto';
import { SwError } from './scope.mjs';

/** 一边放、一边取的队列。干活的那一边放「下一段话」或「结果」，工具调用那一边来取。 */
function channel() {
  const items = [];
  const takers = [];
  return {
    push(x) { const t = takers.shift(); if (t) t(x); else items.push(x); },
    next() { return items.length ? Promise.resolve(items.shift()) : new Promise((r) => takers.push(r)); },
  };
}

export class Sessions {
  /** @param {{idleMs?: number}} [o] idleMs: 子代理多久没有下一步就算它不干了，这次作废 */
  constructor({ idleMs = 300000 } = {}) {
    this.idleMs = idleMs;
    this.live = new Map();
  }

  /**
   * 开始一件活（一次调研，或者一次收录）。
   * @param {string} kind 记在会话上，结束时原样带回，调用的人靠它知道结果该怎么排版
   * @param {(chat: Function) => Promise<any>} run 要干的活。里面每调用一次 chat 就停下来等子代理
   * @returns {Promise<{ticket: string, kind: string, text?: string, final?: any}>} text: 交给子代理的话；final: 没用到子代理就干完了，这是结果
   */
  async start(kind, run) {
    const s = { id: `t-${crypto.randomBytes(4).toString('hex')}`, kind, ch: channel(), pending: null, last: null, seen: 0, sent: new Set(), chain: Promise.resolve(), timer: null, dead: '', n: 0 };
    const chat = (req) => new Promise((resolve, reject) => {
      if (s.dead) return reject(new SwError(s.dead));
      const tools = (Array.isArray(req.tools) ? req.tools : []).map((t) => t.name);
      // 不带工具的提问是要模型直接回一段文字（比如判断两个问法是不是同一个问题）。子代理只会调工具，这种问不了
      if (!tools.length) return reject(new SwError('这一步要模型直接回答，现在没有可以直接问的模型'));
      s.pending = { resolve, reject, tools };
      s.timer = setTimeout(() => this.drop(s, '太久没有下一步，这一次作废了'), this.idleMs);
      s.ch.push({ text: render(s, req) });
      return undefined;
    });
    chat.external = true; // research 和 build 看这个记号：一步是一次工具调用，不是一轮；不并行派几路
    this.live.set(s.id, s);
    s.done = Promise.resolve().then(() => run(chat)).then((final) => ({ final }), (error) => ({ error })).then((ev) => {
      clearTimeout(s.timer);
      this.live.delete(s.id);
      s.ch.push(ev);
    });
    return this.take(s);
  }

  /**
   * 子代理的下一步：它调用了哪个工具、带什么参数。同一个编号的几次调用同时到达时，按到达的先后一个一个来。
   * @returns {Promise<{ticket: string, kind: string, text?: string, final?: any}>}
   */
  step(ticket, tool, args) {
    const id = String(ticket ?? '').trim();
    const s = this.live.get(id);
    if (!s) throw new SwError(id ? `没有 ${id.slice(0, 40)} 这个编号。它已经交过了，或者太久没有下一步作废了。重新调用 search 或 build 开始。` : '缺少 ticket。先调用 search 或 build，用它返回的编号。');
    const job = s.chain.then(() => {
      if (!this.live.has(s.id) || !s.pending) throw new SwError(`${s.id} 已经结束了。重新调用 search 或 build 开始。`);
      // 这时候不该用的工具（比如查找的次数用完了还在查）不往下传，直接告诉它现在能做什么
      if (!s.pending.tools.includes(tool)) return { ticket: s.id, kind: s.kind, text: `现在只能调用 ${s.pending.tools.join('、')}。` };
      const p = s.pending;
      s.pending = null;
      clearTimeout(s.timer);
      p.resolve({ message: { content: '', tool_calls: [{ id: `x${++s.n}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args ?? {}) } }] }, usage: {}, ms: 0 });
      return this.take(s);
    });
    s.chain = job.catch(() => {});
    return job;
  }

  async take(s) {
    const ev = await s.ch.next();
    if (ev.error) throw ev.error;
    return { ticket: s.id, kind: s.kind, ...ev };
  }

  /** 这个会话不再等了：正停着的那一步按出错处理，之后的每一步也都立刻出错，让那件活自己收尾（放掉占着的东西）。 */
  drop(s, why) {
    s.dead = why;
    clearTimeout(s.timer);
    const p = s.pending;
    s.pending = null;
    if (p) p.reject(new SwError(why));
  }

  /** 客户端断开了：没干完的都作废，等它们各自收完尾。 */
  async closeAll(why = '客户端已经断开，这一次作废了') {
    const all = [...this.live.values()];
    for (const s of all) this.drop(s, why);
    await Promise.allSettled(all.map((s) => s.done));
  }
}

/** 这一次要交给子代理的话：上次之后新出现的工具结果和提示。规则那一大段只在第一次给，之后一样的不再重复。 */
function render(s, req) {
  const msgs = Array.isArray(req.messages) ? req.messages : [];
  if (msgs !== s.last) { s.last = msgs; s.seen = 0; } // 换了一份对话（收录时每一段是新的一份）
  const parts = [];
  for (const m of msgs.slice(s.seen)) {
    const c = m && typeof m.content === 'string' ? m.content : '';
    if (!c) continue;
    if (m.role === 'system') { if (!s.sent.has(c)) { s.sent.add(c); parts.push(c); } } else if (m.role === 'user' || m.role === 'tool') parts.push(c);
  }
  s.seen = msgs.length;
  return parts.join('\n\n');
}
