#!/usr/bin/env node
// 在真实项目上看一眼子代理第一步会拿到什么：起 mcp.mjs 进程，按协议握手、列出工具，然后调用一次 search。
// 有现成的词条就打印结论；没有就打印交给子代理的那份材料（规则、项目说明、数据样例、线索、问题）和它有多长，然后结束。
// 不调用任何模型，那次调研不会真的去查，进程退出时作废。
// 用法：node eval/mcp-live.mjs --root <项目> --home <Wiki 目录> --q "问题"
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const ROOT = arg('root');
const HOME = arg('home');
const Q = arg('q');
if (!ROOT || !HOME || !Q) { console.error('用法：node eval/mcp-live.mjs --root <项目> --home <Wiki 目录> --q "问题"'); process.exit(2); }
fs.mkdirSync(HOME, { recursive: true });
if (arg('config')) fs.copyFileSync(arg('config'), path.join(HOME, 'config.json'));

const env = { ...process.env, SW_ROOT: ROOT, SW_HOME: HOME };
const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp.mjs', import.meta.url))], { cwd: path.dirname(HOME), env, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
let next = 1;
readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
const request = (method, params) => new Promise((res) => { const id = next++; waiting.set(id, res); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
const tool = async (name, args) => { const t0 = Date.now(); const r = await request('tools/call', { name, arguments: args }); return { text: r.result.content[0].text, isError: r.result.isError, sec: ((Date.now() - t0) / 1000).toFixed(1) }; };

const init = await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'mcp-live' } });
const tools = (await request('tools/list')).result.tools;
console.log(`握手：${init.result.serverInfo.name} ${init.result.serverInfo.version}，工具 ${tools.map((t) => t.name).join('、')}（工具说明共 ${JSON.stringify(tools).length} 字）`);
const a = await tool('search', { question: Q });
console.log(`\n===== search（${a.sec} 秒，${a.text.length} 字）=====\n${a.text}`);
const id = a.text.match(/^\[(w-[0-9a-f]{10})\]/)?.[1];
if (id) {
  const o = await tool('open', { id });
  console.log(`\n===== open（${o.text.length} 字）=====\n${o.text}`);
}
child.stdin.end();
