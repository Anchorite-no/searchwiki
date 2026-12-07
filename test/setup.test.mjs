// 测试开源化新增的 init / setup / rebuild / version / mcp 子命令、公共编程入口导出，以及英文 COMPARE 过时检测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fixture, tmpRoot, engine, use, submit, claim, factsMsg, fact } from '../test-support/helpers.mjs';
import * as api from '../index.mjs';

const SW = fileURLToPath(new URL('../bin/sw.mjs', import.meta.url));

function sw(cwd, args, env = {}) {
  const base = { ...process.env };
  for (const k of ['SW_ROOT', 'SW_HOME', 'CODEX_CONFIG']) delete base[k];
  const r = spawnSync(process.execPath, [SW, ...args], { cwd, encoding: 'utf8', env: { ...base, ...env } });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

test('公共编程入口 index.mjs 导出完整核心符号', () => {
  for (const name of ['Engine', 'DEFAULTS', 'Scope', 'SwError', 'Wiki', 'Facts', 'Sessions', 'init', 'setup', 'fmtSearch', 'fmtBuild']) {
    assert.ok(api[name], `缺少导出 ${name}`);
  }
});

test('命令行：version 与 init（含 .git/info/exclude 与幂等性）', () => {
  const root = tmpRoot('sw-init-');
  fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });

  const v = sw(root, ['version']);
  assert.equal(v.code, 0, v.err);
  assert.match(v.out, /^searchwiki \d+\.\d+\.\d+/);

  const a = sw(root, ['init']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /已写好 \.searchwiki[/\\]config\.json/);
  assert.match(a.out, /已让项目的 git 忽略 \/\.searchwiki\//);
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.searchwiki', 'config.json'), 'utf8'));
  assert.deepEqual(cfg.buildInclude, ['**/*.md']);
  assert.ok(Array.isArray(cfg.pageTypes) && cfg.pageTypes.length >= 3);
  assert.ok(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').includes('/.searchwiki/'));

  // 重复执行不覆盖已有配置，也不重复追加 exclude
  fs.writeFileSync(path.join(root, '.searchwiki', 'config.json'), JSON.stringify({ ...cfg, map: 'custom' }));
  const b = sw(root, ['init']);
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /已存在 .*config\.json，没有改动/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.searchwiki', 'config.json'), 'utf8')).map, 'custom');
  const excludeLines = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/).filter((l) => l === '/.searchwiki/');
  assert.equal(excludeLines.length, 1);

  // --force 覆盖配置
  const c = sw(root, ['init', '--force']);
  assert.equal(c.code, 0, c.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.searchwiki', 'config.json'), 'utf8')).map, '');
});

test('命令行：setup --codex --claude 跨平台接入（AGENTS.md、.mcp.json、Claude/Codex 子代理与备份）', () => {
  const root = tmpRoot('sw-setup-');
  const codexDir = tmpRoot('sw-codex-');
  const codexConfig = path.join(codexDir, 'config.toml');
  fs.writeFileSync(codexConfig, 'model = "demo"\n');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 项目说明\n');
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'echo', args: ['hi'] } } }, null, 2));

  const r = sw(root, ['setup', '--codex', '--claude', '--model', 'fast-test-model', '--codex-config', codexConfig]);
  assert.equal(r.code, 0, r.err);

  // AGENTS.md 追加了带标记的区块且保留原内容
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('# 项目说明'));
  assert.ok(agents.includes('<!-- searchwiki:begin -->'));
  assert.ok(agents.includes('<!-- searchwiki:end -->'));

  // .mcp.json 保留原有服务并加入 searchwiki
  const mcpJson = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcpJson.mcpServers.other, { command: 'echo', args: ['hi'] });
  assert.ok(mcpJson.mcpServers.searchwiki.args[0].endsWith('mcp.mjs'));

  // Claude Code 子代理定义已写入并替换了 model
  const claudeAgent = fs.readFileSync(path.join(root, '.claude', 'agents', 'searchwiki.md'), 'utf8');
  assert.match(claudeAgent, /^model: fast-test-model$/m);
  assert.ok(claudeAgent.includes('mcp__searchwiki__search'));

  // Codex config.toml 已备份并写入单引号 TOML 块，子代理角色文件已写入
  assert.equal(fs.readFileSync(`${codexConfig}.before-searchwiki`, 'utf8'), 'model = "demo"\n');
  const toml = fs.readFileSync(codexConfig, 'utf8');
  assert.match(toml, /\[mcp_servers\.searchwiki\]/);
  assert.ok(toml.includes("'--only-enabled'"));
  const codexAgent = fs.readFileSync(path.join(codexDir, 'agents', 'searchwiki.toml'), 'utf8');
  assert.match(codexAgent, /^model = "fast-test-model"$/m);

  // 重复执行幂等
  const r2 = sw(root, ['setup', '--codex', '--claude', '--codex-config', codexConfig]);
  assert.equal(r2.code, 0, r2.err);
  assert.match(r2.out, /AGENTS\.md 里的 searchwiki 说明已经是最新的/);
  assert.match(r2.out, /\.mcp\.json 里已经有 searchwiki/);
  assert.match(r2.out, /里已经有 searchwiki/);
});

test('命令行：rebuild 从 JSON 重建被删除的 Markdown 视图', async () => {
  const root = fixture();
  const { eng } = engine(root, [
    use(['read', { path: 'notes/current.md' }]),
    submit('预热次数冻结为 80。', [claim('notes/current.md', 3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')]),
  ], {
    build: (req, file) => (file === 'notes/current.md' ? factsMsg([fact(3, '预热次数冻结为 80，采样 40 次。', '预热冻结为 80')]) : factsMsg([])),
  });
  await eng.search('预热次数是多少？');
  await eng.build();

  const wikiDir = path.join(root, '.searchwiki', 'wiki');
  fs.rmSync(wikiDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(path.join(wikiDir, 'index.md')), false);

  const r = sw(root, ['rebuild']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '已重建 Markdown 视图：1 条词条，1 个页面。');
  assert.equal(fs.existsSync(path.join(wikiDir, 'index.md')), true);
  assert.equal(fs.existsSync(path.join(wikiDir, 'pages.md')), true);
});

test('命令行：sw mcp 可直接通过 stdio 握手并列出工具', async () => {
  const root = fixture();
  const child = spawn(process.execPath, [SW, 'mcp', '--root', root], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const rl = readline.createInterface({ input: child.stdout });
  const got = new Promise((resolve) => {
    rl.on('line', (l) => {
      lines.push(JSON.parse(l));
      if (lines.length === 2) resolve();
    });
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test' } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  await got;
  child.stdin.end();
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  assert.equal(lines[0].result.serverInfo.name, 'searchwiki');
  assert.equal(lines[1].result.tools.length, 11);
});

test('过时检测：英文状态类问题（latest/fastest）在出现新命中时自动重查', async () => {
  const root = fixture({ 'notes/bench.md': 'run1: latency 42.5 ms\n' });
  const first = [use(['grep', { pattern: 'latency' }]), submit('Latest latency is 42.5 ms.', [claim('notes/bench.md', 1, 'run1: latency 42.5 ms', 'run1 42.5 ms')])];
  const second = [use(['grep', { pattern: 'latency' }]), submit('Latest latency is 31.2 ms.', [claim('notes/bench2.md', 1, 'run2: latency 31.2 ms', 'run2 31.2 ms')])];
  const { eng: e1 } = engine(root, first);
  const r1 = await e1.search('What is the latest latency?');
  assert.equal(r1.source, 'new');

  // 新文件出现新的匹配，英文 latest 问题应被识别为状态类并自动重查
  fs.writeFileSync(path.join(root, 'notes', 'bench2.md'), 'run2: latency 31.2 ms\n');
  const { eng: e2 } = engine(root, second);
  const r2 = await e2.search('What is the latest latency?');
  assert.equal(r2.source, 'refreshed');
  assert.match(r2.entry.answer, /31\.2/);
});
