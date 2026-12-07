#!/usr/bin/env node
// 命令行入口，给人用。支持项目初始化与客户端接入（init / setup）、启动 MCP 服务（mcp），
// 以及查看、核对、巡检和重建 Markdown 视图。查新问题和收录新笔记由客户端里的 searchwiki 子代理通过 MCP 完成。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Engine } from '../lib/engine.mjs';
import { SwError } from '../lib/scope.mjs';
import { init, setup } from '../lib/setup.mjs';
import { fmtSearch, fmtOpen, fmtList, fmtLint, fmtPage, fmtPages, fmtPatrol, fmtUsage } from '../lib/format.mjs';

const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
const AGENT = '在客户端里派 searchwiki 子代理';
const HELP = `用法：sw <命令> [参数]

  init                      在项目里生成 .searchwiki/config.json 并让 git 忽略 .searchwiki
  setup [--codex] [--claude] 一键接入项目：初始化配置、写入 AGENTS.md，并按需配置 Codex / Claude Code
  mcp [--only-enabled]      在标准输入输出上运行 MCP 服务
  search <问题>             看这个问题有没有现成能用的词条，有就给出结论和出处。
                            查新问题要${AGENT}
  open <编号>               看一条词条的全文
  build                     看还有多少文件的新内容没收进 Wiki。收录要${AGENT}执行 build
  page [名字]               看一个页面；不写名字时列出所有页面
  flag <编号> <原因>        标记一条词条或事实有误
  list                      列出所有词条
  lint                      把所有词条的引用重新核对一遍
  rebuild                   从 JSON 重新生成 wiki/ 下全部 Markdown 视图
  patrol [--all]            巡检：列出值得回头看一眼的词条、事实和页面。只读；
                            不会自动跑，要查的时候手动跑。--all 把每一类都列全
  usage [--hours <小时数>]  最近一段时间用了多少：调研几次、直接用词条几次、收录了多少。默认看 24 小时
  confirm <编号>... [说明]  巡检时用：核对过了，这几条事实（f- 开头）现在仍然成立。
                            下次巡检不再列它们，直到同一个页面上又写下了更新的事实
  version                   显示版本号

选项：
  --root <目录>       项目根目录，默认是当前目录（也可以用环境变量 SW_ROOT）
  --home <目录>       Wiki 存在哪，默认是 <项目根>/.searchwiki（也可以用环境变量 SW_HOME）
  --config <文件>     init / setup 时使用的配置模板
  --model <模型名>    setup 时写入子代理角色文件的模型名
  --codex / --claude  setup 时配置 Codex 或 Claude Code（可同时传）
  --no-agents         setup 时不写入 AGENTS.md
  --force             init / setup 时覆盖已有配置或子代理角色文件
`;

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const flagOpt = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};

async function main() {
  const onlyEnabled = flagOpt('only-enabled');
  const rootOpt = opt('root');
  const homeOpt = opt('home');
  const configOpt = opt('config');
  const modelOpt = opt('model');
  const codexConfigOpt = opt('codex-config');
  const codex = flagOpt('codex');
  const claude = flagOpt('claude');
  const noAgents = flagOpt('no-agents');
  const force = flagOpt('force');
  const everything = flagOpt('all');
  const hours = opt('hours');
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return 0; }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') { console.log(`searchwiki ${pkg.version}`); return 0; }

  const root = rootOpt || process.env.SW_ROOT || process.cwd();
  const home = homeOpt || process.env.SW_HOME;

  if (cmd === 'mcp') {
    if (rootOpt) process.env.SW_ROOT = rootOpt;
    if (homeOpt) process.env.SW_HOME = homeOpt;
    process.argv = [process.argv[0], fileURLToPath(new URL('../mcp.mjs', import.meta.url)), ...(onlyEnabled ? ['--only-enabled'] : []), ...rest];
    await import('../mcp.mjs');
    return undefined;
  }
  if (cmd === 'init') {
    console.log(init(root, { home, config: configOpt, force }).join('\n'));
    return 0;
  }
  if (cmd === 'setup') {
    console.log(setup(root, { home, config: configOpt, codex, claude, agents: !noAgents, model: modelOpt, codexConfig: codexConfigOpt, force }).join('\n'));
    return 0;
  }

  const eng = new Engine({ root, home, chat: () => { throw new SwError(`命令行里没有模型，这件事要${AGENT}来做`); } });
  switch (cmd) {
    case 'search': {
      if (!rest.length) throw new SwError('要问什么？用法：sw search <问题>');
      const r = await eng.lookup(rest.join(' '));
      console.log(r ? fmtSearch(r) : `没有现成能用的词条。查新问题要${AGENT}。`);
      return r ? 0 : 1;
    }
    case 'open': console.log(fmtOpen(eng.open(rest[0]))); return 0;
    case 'build': {
      const n = await eng.unbuilt();
      console.log(n ? `有 ${n} 个文件的新内容还没收进 Wiki。收录要${AGENT}执行 build。` : '没有新写的内容要收。');
      return 0;
    }
    case 'page': console.log(rest.length ? fmtPage(eng.page(rest.join(' '))) : fmtPages(eng.pages())); return 0;
    case 'flag': { const e = eng.flag(rest[0], rest.slice(1).join(' ')); console.log(`已标记 ${e.id}。`); return 0; }
    case 'list': console.log(fmtList(eng.list())); return 0;
    case 'rebuild': {
      const r = eng.rebuild();
      console.log(`已重建 Markdown 视图：${r.entries} 条词条，${r.pages} 个页面。`);
      return 0;
    }
    case 'patrol': console.log(fmtPatrol(await eng.patrol(), { all: everything })); return 0;
    case 'usage': {
      if (hours !== undefined && !(Number(hours) > 0)) throw new SwError('--hours 后面要写一个正数');
      console.log(fmtUsage(eng.usage({ hours: hours !== undefined ? Number(hours) : 24 })));
      return 0;
    }
    case 'confirm': {
      // 前面连着的 f- 编号都是要确认的，后面剩下的是说明
      const ids = [];
      while (rest.length && /^f-[0-9a-f]{10}$/.test(rest[0])) ids.push(rest.shift());
      const done = eng.confirm(ids, rest.join(' '));
      console.log(`已记下 ${done.length} 条核对过仍然成立：${done.map((f) => f.id).join('、')}。`);
      return 0;
    }
    case 'lint': { const rows = eng.lint(); console.log(fmtLint(rows)); return rows.some((r) => r.broken) ? 1 : 0; }
    default: throw new SwError(`没有 ${cmd} 这个命令。sw help 看用法。`);
  }
}

main().then((code) => { if (code !== undefined) process.exitCode = code; }, (e) => {
  console.error(e instanceof SwError ? e.message : `search wiki 内部出错：${e.stack || e.message}`);
  process.exitCode = 1;
});
