#!/usr/bin/env node
// 检验测试本身管不管用：把代码复制一份，一次故意改坏一处关键保护，看测试能不能发现。
// 「没被发现」说明那一处没有测试守着，以后有人改坏了不会有人知道。只动临时目录里的副本。
//   node test-support/mutate.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const COPY = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-mutate-')));
for (const d of ['lib', 'test', 'test-support', 'bin']) fs.cpSync(path.join(SRC, d), path.join(COPY, d), { recursive: true });
for (const f of ['mcp.mjs', 'package.json']) fs.copyFileSync(path.join(SRC, f), path.join(COPY, f));

// [说明, 文件, 原来的一段, 改成什么, 该由哪些测试发现]
const M = [
  ['范围：不拦 Windows 的特殊路径写法', 'lib/scope.mjs', "if (weirdPath(rel)) throw new SwError('路径不合法');", '', ['scope']],
  ['范围：不拦驱动器相对路径', 'lib/scope.mjs', "if (/^[a-zA-Z]:/.test(s) && (process.platform !== 'win32' || !/^[a-zA-Z]:\\//.test(s))) throw new SwError('路径不合法');", '', ['fuzz']],
  ['范围：搜索结果不再按 .gitignore 过滤', 'lib/scope.mjs', 'return new Set(ok.filter((rel) => !this._ignoreCache.get(rel)));', 'return new Set(ok);', ['scope']],
  ['范围：搜索结果不再按黑名单过滤', 'lib/scope.mjs', 'if (weirdPath(rel) || this.denied(rel)) return false;', '', ['scope', 'fuzz']],
  ['范围：不检查目录联接指到哪', 'lib/scope.mjs', "if (!inside(real, this.realRoot)) throw new SwError('路径超出项目范围');", '', ['scope']],
  ['范围：调研可以读 Wiki 自己的目录', 'lib/scope.mjs', "if (this.home && inside(abs, this.home)) throw new SwError('该路径不在可查范围内');", '', ['scope', 'edge']],
  ['范围：Wiki 自己写出来的页面被当成新笔记再收一遍', 'lib/scope.mjs', "if (this.home && inside(path.resolve(this.root, rel), this.home)) return false;", '', ['build', 'edge']],
  ['范围：read 不看 .gitignore', 'lib/scope.mjs', "if (this.ignored(rel)) throw new SwError('该文件不在可查范围内');", '', ['scope']],
  ['范围：黑名单不分大小写这一点去掉', 'lib/scope.mjs', "try { return new RegExp(s, 'i'); }", 'try { return new RegExp(s); }', ['scope']],
  ['工具：grep 把内容里的反斜杠换成斜杠（原型里的 bug）', 'lib/tools.mjs', 'rows.slice(0, LIMITS.grepLines).map((x) => `${x.file}:${x.line}:${clip(x.text)}`)', "rows.slice(0, LIMITS.grepLines).map((x) => `${x.file}:${x.line}:${clip(x.text).split('\\\\').join('/')}`)", ['tools']],
  ['工具：返回的内容不打码', 'lib/tools.mjs', 'const out = redact(await tools[name](args));', 'const out = await tools[name](args);', ['scope', 'research']],
  ['调研：提交轮交了空的也当结果', 'lib/research.mjs', "if (emptySubmit++ < 1) { messages.push({ role: 'user', content: '你还没有提交。现在直接调用 submit，不要再想了。' }); continue; }\n        return finish({ error: '模型没有提交结果' });", "return finish({ answer: '', claims: [], gaps: '', unstructured: true });", ['research']],
  ['引擎：空的答复也存成词条', 'lib/engine.mjs', 'const good = runs.filter((r) => !r.error && !empty(r));', 'const good = runs.filter((r) => !r.error);', ['engine']],
  ['引擎：要求详查时普通词条也照用', 'lib/engine.mjs', 'const enough = (e) => !thorough || e.thorough === true;', 'const enough = () => true;', ['engine']],
  ['引擎：相近的词条不当线索', 'lib/engine.mjs', 'if (!old && this.cfg.relatedHints) {', 'if (false) {', ['engine']],
  ['工具：grep 命中再多也只给前 80 行，不说还有多少', 'lib/tools.mjs', 'if (rows.length > LIMITS.grepLines) {', 'if (false) {', ['tools']],
  ['工具：不存在的工具名不拦', 'lib/tools.mjs', "if (typeof name !== 'string' || !Object.hasOwn(tools, name))", 'if (false)', ['tools']],
  ['核对：原文里没有的引用也算通过', 'lib/verify.mjs', "if (!hits.length) return { ...base, status: 'missing' };", "if (!hits.length) return { ...base, status: 'ok', start: 1, end: 1 };", ['verify']],
  ['核对：断言里的数字不用和引用对上', 'lib/verify.mjs', "if (miss.length) return { ...base, start: h.start, end: h.end, status: 'mismatch', missing: miss };", '', ['verify']],
  ['核对：一两个字的引用也收', 'lib/verify.mjs', 'export const MIN_QUOTE = 6;', 'export const MIN_QUOTE = 1;', ['verify']],
  ['核对：不限制引用长度', 'lib/verify.mjs', "if (quote.length > MAX_QUOTE) return { ...base, status: 'too_long' };", '', ['edge']],
  ['核对：行号不纠正，照模型说的记', 'lib/verify.mjs', 'hits.sort((a, b) => Math.abs(a.start - want) - Math.abs(b.start - want));', 'hits.length = 1; hits[0].start = want; hits[0].end = want;', ['verify']],
  ['调研：到了轮数还给全部工具', 'lib/research.mjs', 'tools: forced ? [SUBMIT] : [...defs, SUBMIT]', 'tools: [...defs, SUBMIT]', ['research']],
  ['调研：残缺的工具调用不整理', 'lib/research.mjs', ".filter((c) => c && typeof c === 'object').map((c, i) => ({", '.map((c, i) => ({', ['research', 'fuzz']],
  ['调研：提交轮里别的工具照样执行', 'lib/research.mjs', "if (forced) return '现在只能调用 submit';", '', ['research']],
  ['调研：时间快到了也不催', 'lib/research.mjs', 'if (!forced && (stat.rounds >= rounds || left < reserve)) {', 'if (!forced && stat.rounds >= rounds) {', ['research']],
  ['引擎：.gitignore 改了也不重新读', 'lib/engine.mjs', 'this.scope.refresh();\n    if (this.cfg.autoBuild && !ext) this.buildSoon();', 'if (this.cfg.autoBuild && !ext) this.buildSoon();', ['edge']],
  ['引擎：误判的相近问法加 fresh 也解不开', 'lib/engine.mjs', 'if (entry && fresh && normQ(entry.question) !== normQ(q)) {', 'if (false) {', ['edge']],
  ['引擎：引用对不上了词条照用', 'lib/engine.mjs', 'if (rv.broken) return null;', '', ['engine']],
  ['引擎：命中时不看有没有新命中', 'lib/engine.mjs', 'const [news, moved] = await Promise.all([this.newHits(entry), this.topMoved(entry)]);', 'const [news, moved] = [[], await this.topMoved(entry)];', ['engine']],
  ['引擎：出处附近改过也不提醒', 'lib/engine.mjs', 'if (old.ctx && c.ctx && old.ctx !== c.ctx) touched.push(`${c.path}:${c.start}`);', '', ['edge']],
  ['引擎：「没查到」的词条永远有效', 'lib/engine.mjs', 'return Date.now() - Date.parse(entry.updated) < this.cfg.negativeTtlSec * 1000 ? { moved: false, touched: [] } : null;', 'return { moved: false, touched: [] };', ['engine']],
  ['引擎：断言条数不设上限', 'lib/engine.mjs', '(Array.isArray(r.claims) ? r.claims : []).slice(0, 12), { allow: question });', '(Array.isArray(r.claims) ? r.claims : []), { allow: question });', ['edge']],
  ['核对：目录型出处不查条目在不在', 'lib/verify.mjs', "if (!want.every((t) => names.has(t.toLowerCase()))) return { ...base, path: dir.rel, status: 'missing' };", '', ['verify']],
  ['核对：数字差多少都算四舍五入', 'lib/verify.mjs', "const tol = 0.5 * 10 ** -(n.split('.')[1] || '').length + 1e-9;", 'const tol = 1e9;', ['verify']],
  ['核对：编号和哈希里的数字片段也拿来查', 'lib/verify.mjs', "(/[A-Za-z]/.test(m) && /\\d/.test(m) ? ' ' : m)", 'm', ['verify']],
  ['核对：结论里的数字不分见没见过', 'lib/verify.mjs', '(supported(raw, read) ? uncited : unseen).push(raw);', 'unseen.push(raw);', ['verify', 'engine']],
  ['引擎：目录里的东西没了词条照用', 'lib/verify.mjs', "if (!want.length || want.length > 40) return { ...base, path: dir.rel, status: 'missing' };", "if (!want.length || want.length > 40) return { ...base, path: dir.rel, status: 'missing' }; if (base.text.includes('两批')) return { ...base, path: dir.rel, start: 0, end: 0, kind: 'dir', status: 'ok' };", ['engine']],
  ['引擎：被标记有误的词条照用', 'lib/engine.mjs', 'if (entry && !fresh && !entry.flag && enough(entry)) {', 'if (entry && !fresh && enough(entry)) {', ['engine']],
  ['引擎：调研失败也存成词条', 'lib/engine.mjs', "return done({ source: 'error', error: out.error, leads });", "this.wiki.put({ id, question: q, aliases: [], answer: out.error, claims: [], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {}, created: new Date().toISOString(), updated: new Date().toISOString(), revision: 1, flag: null }); return done({ source: 'error', error: out.error, leads });", ['engine']],
  ['引擎：编号相同就当成同一个问题的旧词条', 'lib/engine.mjs', 'const old = entry ? this.wiki.get(id) : null;', 'const old = this.wiki.get(id);', ['edge']],
  ['存储：编号撞了也当命中', 'lib/wiki.mjs', 'if (direct && normQ(direct.question) === n) return direct;', 'if (direct) return direct;', ['edge']],
  ['存储：占位不再排他', 'lib/wiki.mjs', "const fd = fs.openSync(p, 'wx');", "const fd = fs.openSync(p, 'w');", ['wiki', 'stress']],
  ['存储：陈旧的占位没人清', 'lib/wiki.mjs', 'if (dead || old) {', 'if (false) {', ['wiki']],
  ['存储：词条直接写，不走临时文件再改名', 'lib/wiki.mjs', 'writeAtomic(this.file(entry.id), `${JSON.stringify(entry, null, 1)}\\n`);', 'fs.writeFileSync(this.file(entry.id), `${JSON.stringify(entry, null, 1)}\\n`);', ['stress']],
  ['存储：读进来的词条不整理', 'lib/wiki.mjs', "return sanitize(JSON.parse(fs.readFileSync(f, 'utf8')), id);", "return JSON.parse(fs.readFileSync(f, 'utf8'));", ['wiki', 'fuzz']],
  ['存储：词条编号不校验格式', 'lib/wiki.mjs', "if (!/^w-[0-9a-f]{10}$/.test(String(id))) throw new SwError(`词条编号不对：${id}`);", '', ['wiki']],
  ['接线：这时候不该用的工具照样往下传', 'lib/session.mjs', "if (!s.pending.tools.includes(tool)) return { ticket: s.id, kind: s.kind, text: `现在只能调用 ${s.pending.tools.join('、')}。` };", '', ['mcp']],
  ['接线：子代理没有下一步也一直等着', 'lib/session.mjs', "s.timer = setTimeout(() => this.drop(s, '太久没有下一步，这一次作废了'), this.idleMs);", '', ['session']],
  ['接线：规则每一步都重发一遍', 'lib/session.mjs', 'if (!s.sent.has(c)) { s.sent.add(c); parts.push(c); }', 'parts.push(c);', ['mcp']],
  ['接线：作废之后剩下的每一步还各等一回', 'lib/session.mjs', 'if (s.dead) return reject(new SwError(s.dead));', '', ['session']],
  ['接线：同一个编号的几次调用不排队', 'lib/session.mjs', 's.chain = job.catch(() => {});', '', ['mcp', 'session']],
  ['接线：要模型直接回一句话的提问也拿去等子代理', 'lib/session.mjs', "if (!tools.length) return reject(new SwError('这一步要模型直接回答，现在没有可以直接问的模型'));", '', ['session']],
  ['接线：交过的编号还能接着用', 'lib/session.mjs', 'this.live.delete(s.id);\n      s.ch.push(ev);', 's.ch.push(ev);', ['mcp']],
  ['引擎：子代理来查时上限还按轮数算', 'lib/engine.mjs', 'rounds: cfg.rounds * EXT_STEPS,', 'rounds: cfg.rounds,', ['mcp']],
  ['引擎：子代理来查时还派几路', 'lib/engine.mjs', 'const n = ext ? 1 : thorough', 'const n = thorough', ['session']],
  ['收录：子代理来抽时别人正在收的文件也干等着再收一遍', 'lib/build.mjs', 'if (ext && lock.timedOut) { out.busy++; continue; }', '', ['mcp']],
  ['收录：子代理来抽时每一段都把规则换个说法', 'lib/build.mjs', 'systemPrompt(T, chat.external ? null : cap)', 'systemPrompt(T, cap)', ['mcp']],
  ['MCP：客户端断开了，查到一半的不作废', 'mcp.mjs', 'await sessions.closeAll();', '', ['mcp']],
  ['收录：模型抄以前处理过的行也收', 'lib/build.mjs', "if (!touchesNew) { res.dropped.push({ text: said.slice(0, 80), status: 'old' }); continue; }", '', ['build']],
  ['收录：核对不过的事实也入库', 'lib/build.mjs', "if (v.status !== 'ok') { res.dropped.push({ text: said.slice(0, 80), status: v.status }); continue; }", '', ['build']],
  ['收录：模型说取代哪条就取代哪条', 'lib/build.mjs', "if (typeof target !== 'string' || target === id || !relatedIds.has(target)) continue;", "if (typeof target !== 'string' || target === id) continue;", ['build']],
  ['收录：发给模型的文件内容不打码', 'lib/build.mjs', 'user += `内容（+ 开头的是新内容）：\\n${redact(forModel(lines, mask))}`;', 'user += `内容（+ 开头的是新内容）：\\n${forModel(lines, mask)}`;', ['build']],
  ['收录：抽几条不看新内容有多长', 'lib/build.mjs', 'Math.round(text.length / cfg.buildCharsPerFact)));', '999));', ['build']],
  ['收录：名单之外的页面名照收', 'lib/facts.mjs', "return `${type}/${hit || '其他'}`;", 'return `${type}/${hit || name}`;', ['build']],
  ['收录：只有一页的类型照样分页', 'lib/facts.mjs', 'if (t.single) return `${type}/${ALL}`;', '', ['build']],
  ['收录：写法不同的页面名不合并', 'lib/facts.mjs', 'if (canon(other) === key) return p;', '', ['build']],
  ['收录：新内容再多也不分段', 'lib/build.mjs', "if (from >= 0 && ((chars >= maxChars && boundary) || chars >= maxChars * 2)) { segs.push({ from, to: last }); from = -1; chars = 0; }", '', ['build']],
  ['收录：被截断的输出整个丢掉', 'lib/build.mjs', "try { a = JSON.parse(a); } catch { return salvage(a); }", 'try { a = JSON.parse(a); } catch { return null; }', ['build']],
  ['收录：后一段看不到前一段起的页面名', 'lib/build.mjs', 'const pageNames = new Set([...facts.pages(all).keys(), ...fresh.flatMap((f) => f.pages)]);', 'const pageNames = new Set([...facts.pages(all).keys()]);', ['build']],
  ['收录：内容没变只是时间变了也算改过', 'lib/build.mjs', 'if (rec && rec.hash === hash) { facts.writeSource({ ...rec, size: st.size, mtimeMs: st.mtimeMs }); continue; }', '', ['build']],
  ['收录：同一处原文重复入库', 'lib/build.mjs', 'const dup = have.get(id);', 'const dup = null;', ['build']],
  ['收录：页面的类型随模型起', 'lib/facts.mjs', 'if (!t) return null;', "if (!t) return i > 0 ? s : null;", ['build']],
  ['收录：别人刚收过的文件再收一遍', 'lib/build.mjs', 'if (lock.waited || ext) { const now = facts.source(file.rel); if (now && now.hash === file.hash && !file.skip) continue; file.rec = now || file.rec; }', '', ['build']],
  ['收录：子代理来抽时，排在后面、已经被别人收完的文件再收一遍', 'lib/build.mjs', 'if (lock.waited || ext) {', 'if (lock.waited) {', ['mcp']],
  ['收录：源文件没了，它的事实照样作数', 'lib/build.mjs', 'const removed = [...known.values()].filter((r) => !seen.has(r.path) && r.hash);', 'const removed = [];', ['build']],
  ['收录：原文改掉了，旧事实不标过时', 'lib/build.mjs', "if (!f.stale) res.stale++;\n    return { ...f, stale: true };", 'return f;', ['build']],
  ['收录：一个文件抽多少条不设上限', 'lib/build.mjs', 'for (const raw of got.slice(0, cap)) {', 'for (const raw of got) {', ['build']],
  ['收录：一次收多少个文件不设上限', 'lib/build.mjs', 'const todo = changed.slice(0, max);', 'const todo = changed;', ['build']],
  ['收录：没收成的文件也记成收过了', 'lib/build.mjs', "if (!got) { res.error = '模型没有提交结果'; return res; }", "if (!got) { facts.writeSource({ ...base, lines: [...new Set(hashes)], facts: kept }); res.error = '模型没有提交结果'; return res; }", ['build']],
  ['收录：事实编号不校验格式', 'lib/facts.mjs', 'if (!/^f-[0-9a-f]{10}$/.test(String(id))) throw new SwError(`事实编号不对：${id}`);', '', ['build']],
  ['收录：读进来的事实不整理', 'lib/facts.mjs', 'facts: r.facts.map((f) => cleanFact(f, r.path)).filter(Boolean),', 'facts: r.facts,', ['build']],
  ['Wiki：过时和被标记的事实也交给调研的模型', 'lib/engine.mjs', 'const all = this.facts.all().filter(live);\n    if (!all.length) return null;', 'const all = this.facts.all();\n    if (!all.length) return null;', ['build']],
  ['Wiki：页面收进新事实后不提醒', 'lib/engine.mjs', '.filter((x) => x.now > x.was) : [];', '.filter(() => false) : [];', ['build']],
  ['Wiki：有相关事实也不交给调研的模型', 'lib/engine.mjs', 'wiki: wiki ? wiki.text : undefined, seed: SEEDS[i], shapes }', 'wiki: undefined, seed: SEEDS[i], shapes }', ['build']],
  ['Wiki：只看 Wiki 的答案出处核对不过也算数', 'lib/engine.mjs', 'if (ok.length) { // 一条出处都核对不过的不算数，照常去调研', 'if (true) {', ['build']],
  ['Wiki：详查时也只看 Wiki 就交', 'lib/engine.mjs', 'if (!ext && wiki && !thorough && allowDirect && this.cfg.wikiDirect', 'if (!ext && wiki && allowDirect && this.cfg.wikiDirect', ['build']],
  ['Wiki：加了 fresh 也只看 Wiki 就交', 'lib/engine.mjs', 'thorough, wiki, !fresh && !why && !(old && old.flag), chat);', 'thorough, wiki, !why && !(old && old.flag), chat);', ['build']],
  ['Wiki：快答被标记有误后还用同样的办法再答', 'lib/engine.mjs', 'thorough, wiki, !fresh && !why && !(old && old.flag), chat);', 'thorough, wiki, !fresh && !why, chat);', ['build']],
  ['Wiki：模型说不够时不把缺的东西带给调研', 'lib/engine.mjs', "hints = [hints, `只看 Wiki 里的事实不够：${d.more}`].filter(Boolean).join('\\n');", '', ['build']],
  ['Wiki：只看 Wiki 那一步出错就整个失败', 'lib/research.mjs', "return { more: '', ms: performance.now() - t0, usage: {} }; // 这一步出错不要紧，退回去正常调研", "throw new SwError('只看 Wiki 那一步出错');", ['build']],
  ['Wiki：提问时等后台收录做完才回答', 'lib/engine.mjs', 'if (this.cfg.autoBuild && !ext) this.buildSoon();', 'if (this.cfg.autoBuild && !ext) await this.buildSoon();', ['build']],
  ['Wiki：子代理来查时也在后台收录', 'lib/engine.mjs', 'if (this.cfg.autoBuild && !ext) this.buildSoon();', 'if (this.cfg.autoBuild) this.buildSoon();', ['mcp']],
  ['收录：文件还没收成就把「谁取代了谁」写下去', 'lib/build.mjs', 'marks.set(target, id);', 'marks.set(target, id); try { facts.mark(target, { supersededBy: id }); } catch { /* 不要紧 */ }', ['build']],
  ['收录：取代它的那条不存在或被标记有误，旧事实照样算被取代', 'lib/facts.mjs', 'for (const f of out) if (f.supersededBy && flagged.get(f.supersededBy) !== false) delete f.supersededBy;', '', ['build']],
  ['收录：已经核对不过的旧说法原样复活', 'lib/build.mjs', 'if (dup.stale) { dup.text = said; dup.start = v.start; dup.end = v.end; dup.time = time; if (v.ctx) dup.ctx = v.ctx; else delete dup.ctx; if (when) dup.when = when; else delete dup.when; delete dup.stale; }', 'delete dup.stale;', ['build']],
  ['调研：不把剩下的时间告诉接口', 'lib/research.mjs', ', budgetMs: Math.max(left, 5000) });', ' });', ['research']],
  ['调研：关掉 grepSort 也照样给排序的参数', 'lib/research.mjs', 'const defs = sort ? TOOL_DEFS : NO_SORT;', 'const defs = TOOL_DEFS;', ['research']],
  ['Wiki：不写前导零的页面编号不认', 'lib/engine.mjs', 'const bare = String(Number(n));', 'const bare = n;', ['build']],
  ['工具：说是排序，其实没排', 'lib/tools.mjs', "valued.sort((a, b) => (sort === 'asc' ? a.v - b.v : b.v - a.v) || a.file.localeCompare(b.file) || a.line - b.line);", '', ['tools']],
  ['工具：名字里的数字也当成要比的数', 'lib/tools.mjs', 'const NUM = /(?<![A-Za-z0-9_.])\\d+(?:\\.\\d+)?/g;', 'const NUM = /\\d+(?:\\.\\d+)?/g;', ['tools']],
  ['工具：取到的数全一样也不换个取法', 'lib/tools.mjs', 'if (flat(valued)) { const alt = take(true); if (alt.length && !flat(alt)) valued = alt; }', '', ['tools']],
  ['工具：括了几段时取第一段里的数', 'lib/tools.mjs', 'for (let i = m ? m.length - 1 : 0; i >= 1; i--) {', 'for (let i = m ? 1 : 0; i >= 1; i--) {', ['tools']],
  ['工具：会卡死的检索式也拿到 JS 里去匹配', 'lib/tools.mjs', 'if (!risky && /\\((?!\\?)/.test(pattern))', 'if (/\\((?!\\?)/.test(pattern))', ['tools']],
  ['工具：限定范围没命中时不给样例', 'lib/tools.mjs', "if (plain || (rel === '.' && !glob)) return '没有命中';", "if (true) return '没有命中';", ['tools']],
  ['工具：没命中时给的样例不过可查范围', 'lib/tools.mjs', 'const list = [...scope.visible(fr.out.split(/\\r?\\n/).filter(Boolean).map(slash))].sort();', 'const list = fr.out.split(/\\r?\\n/).filter(Boolean).map(slash).sort();', ['tools']],
  ['Wiki：要比大小、要列全的问题也只看 Wiki 就交', 'lib/engine.mjs', 'this.cfg.wikiDirect && (this.cfg.wikiDirectGate === false || !COMPARE.test(question)) && ', 'this.cfg.wikiDirect && ', ['build']],
  ['样例：发给模型之前不打码', 'lib/shapes.mjs', 'return redact(`项目里成批出现的文件', 'return (`项目里成批出现的文件', ['shapes']],
  ['样例：调研时不交给模型', 'lib/engine.mjs', 'const shapes = await this.shapes();', "const shapes = '';", ['shapes']],
  ['样例：关掉 dataShapes 也照样找', 'lib/engine.mjs', "if (this.cfg.dataShapes === false) return '';", '', ['shapes']],
  ['过时：排在最前的换了也照用旧词条', 'lib/engine.mjs', 'if (!t || t.file !== p.top.file || t.v !== p.top.v) out.push(', 'if (false) out.push(', ['drift']],
  ['过时：问现状的词条有了新命中也只是提醒', 'lib/engine.mjs', 'if (state && news.length) lines.push(', 'if (false) lines.push(', ['drift']],
  ['过时：问现状的词条放多久都照用', 'lib/engine.mjs', 'if (!lines.length && state && Date.now() - Date.parse(entry.updated) > (this.cfg.stateTtlSec ?? 1800) * 1000) lines.push(', 'if (false) lines.push(', ['drift']],
  ['过时：重查时不告诉模型哪里变了', 'lib/engine.mjs', 'if (old && why) hints = `${hints}\\n${why}`;', '', ['drift']],
  ['过时：当时管用的检索式不交给模型', 'lib/engine.mjs', "if (recipes.length) lines.push('当时管用的检索式：'", "if (false) lines.push('当时管用的检索式：'", ['drift']],
  ['过时：排过序的检索式不记第一名', 'lib/tools.mjs', 'if (!r.capped) Object.assign(probes.at(-1), { sort, top:', 'if (false) Object.assign(probes.at(-1), { sort, top:', ['drift']],
  ['过时：词条里排序的记录不整理', 'lib/wiki.mjs', "typeof t.file === 'string' && Number.isInteger(t.line) && Number.isFinite(t.v)", 'true', ['drift']],
  ['工具：分组的括号写成转义的，没命中也不再试', 'lib/tools.mjs', 'if (again.rows.length) { r = again; pattern = alt;', 'if (false) { r = again; pattern = alt;', ['drift']],
  ['时间：事实不带发生的日期', 'lib/build.mjs', 'if (when) fact.when = when;', '', ['patrol']],
  ['时间：页面按文件什么时候改的排，不看事情的先后', 'lib/facts.mjs', 'export const whenKey = (f) => (f.when ? `${f.when}T12:00:00.000Z` : String(f.time));', 'export const whenKey = (f) => String(f.time);', ['patrol']],
  ['时间：平级小节标题里的日期也拿来用', 'lib/facts.mjs', 'if (!m || m[1].length >= level) continue;', 'if (!m) continue;', ['patrol']],
  ['时间：写在将来的日期也当成发生的时间', 'lib/facts.mjs', 'if (notAfter && s > notAfter) continue;', '', ['patrol']],
  ['时间：「目前最快」这类说法不标出来', 'lib/facts.mjs', "export const dateLabel = (f) => (statusLike(f) ? `截至 ${dayOf(f)} 的说法${checkedDay(f) ? `，${checkedDay(f)} 核对过仍然成立` : ''}` : f.when || `记于 ${dayOf(f)}`);", 'export const dateLabel = (f) => (f.when || `记于 ${dayOf(f)}`);', ['patrol']],
  ['巡检：核对过仍然成立的照样列', 'lib/engine.mjs', 'if (!list.length) { confirmed++; continue; }', '', ['patrol']],
  ['巡检：核对之后又写下了新事实也不再列', 'lib/engine.mjs', 'const list = since ? [...newer.values()].filter((g) => String(g.time) > since) : [...newer.values()];', 'const list = since ? [] : [...newer.values()];', ['patrol']],
  ['巡检：已经不作数的事实也能确认', 'lib/engine.mjs', 'if (!live(f)) throw new SwError(', 'if (false) throw new SwError(', ['patrol']],
  ['巡检：坏掉的核对记号也当真', 'lib/facts.mjs', "typeof m.checked.time === 'string' && !Number.isNaN(Date.parse(m.checked.time))", "typeof m.checked.time === 'string'", ['patrol']],
  ['巡检：后面没有更新事实的说法也列出来', 'lib/engine.mjs', 'if (!newer.size) continue;', '', ['patrol']],
  ['巡检：已经标掉的事实照样列', 'lib/engine.mjs', 'const now = all.filter(live);', 'const now = all;', ['patrol']],
  ['收录：给了时间预算也收到上限为止', 'lib/build.mjs', 'if (budgetMs && performance.now() - t0 > budgetMs) break;', '', ['build']],
  ['引擎：详查照旧至少派 3 路', 'lib/engine.mjs', 'thorough ? Math.max(base, Math.max(1, Math.min(4, this.cfg.thoroughWorkers || 1))) : base;', 'thorough ? Math.max(3, base) : base;', ['engine']],
  ['用量：调研花了多少不记进日志', 'lib/engine.mjs', ', prompt: out.stat.prompt || 0, cached: out.stat.cached || 0, completion: out.stat.completion || 0 });', ' });', ['patrol']],
  ['MCP：带了 --only-enabled，没启用的项目里也照样干活', 'mcp.mjs', 'const enabled = () => !ONLY_ENABLED || ', 'const enabled = () => true || ', ['mcp']],
  ['样例：过期了让提问的人等着找新的', 'lib/engine.mjs', 'if (stale) return stale.text;', '', ['shapes']],
  ['样例：散在各处的同名文件也算一批', 'lib/shapes.mjs', 'if (dir) add(`n\\0${dirOf(dir)}\\0${base}`, f);', 'if (dir) add(`n\\0\\0${base}`, f);', ['shapes']],
  ['MCP：问题一个一个排队处理', 'mcp.mjs', 'const p = handle(msg).catch(', 'const p = (globalThis.__q = (globalThis.__q || Promise.resolve()).then(() => handle(msg))).catch(', ['mcp']],
  ['Wiki：英文数字的页面名后面挨着别的字母数字也算提到了', 'lib/engine.mjs', "if (tail && WORD.test(q[i + n.length] || '')) continue;", '', ['build']],
  ['Wiki：英文数字的页面名前面挨着别的字母数字也算提到了', 'lib/engine.mjs', 'if (head && i > 0 && WORD.test(q[i - 1])) continue;', '', ['build']],
  ['Wiki：同一处字面被两个页面名命中时两个都算', 'lib/engine.mjs', 'if (!spans.some((t) => t.at <= s.at && t.end >= s.end && t.end - t.at > s.end - s.at)) direct.add(s.name);', 'direct.add(s.name);', ['build']],
  ['用量：判断相近问法花了多少不记进日志', 'lib/engine.mjs', "this.wiki.log({ event: 'match', hit: hit ? hit.entry.id : null, cands: cands.length, prompt: r.usage?.prompt || 0, cached: r.usage?.cached || 0, completion: r.usage?.completion || 0 });", '', ['patrol']],
  ['用量：页面被看了也不记进日志', 'lib/engine.mjs', "this.wiki.log({ event: 'page', page: p, facts: pages.get(p).length });", '', ['patrol']],
  ['用量：什么都没做的 build 也记进日志', 'lib/build.mjs', 'if (out.files || out.calls || out.removed || out.stale || out.errors.length || out.skipped.length) wiki.log(', 'wiki.log(', ['patrol']],
  ['用量：只看 Wiki 那一步没走成时花的不算进这次调研', 'lib/engine.mjs', 'spent = d.usage || {};', '', ['build']],
];

// --only <关键字> 只跑说明里带这个关键字的；--repeat <次数> 每处连跑几次，次次都发现才算（用来查靠运气的测试）
// --check 不跑测试，只看每一处要改的地方还在不在、是不是正好一处。改过代码之后先跑这个，一两秒就知道清单有没有对不上的
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const list = opt('only') ? M.filter((m) => m[0].includes(opt('only'))) : M;
const repeat = Number(opt('repeat', '1'));
if (argv.includes('--check')) {
  const off = list.map(([what, file, find]) => [what, file, fs.readFileSync(path.join(COPY, file), 'utf8').split(find).length - 1]).filter(([, , n]) => n !== 1);
  console.log(`清单里共 ${list.length} 处，${off.length ? `其中 ${off.length} 处对不上：\n  ${off.map(([what, file, n]) => `${what}（在 ${file} 里找到 ${n} 处，应该正好 1 处）`).join('\n  ')}` : '每一处都能在代码里找到，而且只有一处。'}`);
  try { fs.rmSync(COPY, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 不要紧 */ }
  process.exit(off.length ? 1 : 0);
}

let caught = 0;
const missed = [];
const broken = [];
for (const [what, file, find, replace, tests] of list) {
  const p = path.join(COPY, file);
  const orig = fs.readFileSync(p, 'utf8');
  const n = orig.split(find).length - 1;
  if (n !== 1) { broken.push(`${what}（在 ${file} 里找到 ${n} 处要改的地方，应该正好 1 处）`); continue; }
  fs.writeFileSync(p, orig.replace(find, () => replace));
  let hits = 0;
  let names = [];
  for (let k = 0; k < repeat; k++) {
    const r = spawnSync(process.execPath, ['--test', ...tests.map((t) => `test/${t}.test.mjs`)], { cwd: COPY, encoding: 'utf8', timeout: 240000 });
    if (r.status !== 0) { hits++; names = [...(r.stdout || '').matchAll(/^✖ (.+?) \(\d/gm)].map((m) => m[1]); }
  }
  fs.writeFileSync(p, orig);
  const times = repeat > 1 ? `（${repeat} 次里 ${hits} 次）` : '';
  if (hits === repeat) { caught++; console.log(`发现了${times}  ${what}\n          ← ${[...new Set(names)].slice(0, 2).join('；') || '测试进程异常退出'}`); } else { missed.push(what); console.log(`!! 没发现${times}  ${what}（跑了 ${tests.join('、')}）`); }
}
console.log(`\n改坏 ${list.length - broken.length} 处，测试发现了 ${caught} 处，没发现 ${missed.length} 处。`);
if (broken.length) console.log(`脚本自己的问题（没法改）：\n  ${broken.join('\n  ')}`);
try { fs.rmSync(COPY, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 临时目录一时删不掉不要紧，不该让结果变成失败 */ }
process.exitCode = missed.length || broken.length ? 1 : 0;
