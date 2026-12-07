// 项目里成批出现的文件长什么样。
// 实测里弱模型查原始数据时最常栽在这里：不知道文件里怎么写，靠猜字段名去搜（case02_us、case_02……），
// 搜不到，轮数就用完了。项目说明里写清格式能解决，但那要靠人写、靠人更新。这里让程序自己找，调研开始时一并交给模型。
// 「一批」有两种：
//   一层目录下的许多子目录里都有的同名文件（每批实验一个的 evidence/*/summary.json）。同一层的归成一组，
//     先列出这些子目录里常有哪些文件，再给其中一两个的开头；
//   一个目录下同一种扩展名的许多文件（每天一篇的 notes/log/*.md），给其中一个的开头。
// 只按文件名相同来分不行：在真实项目上，排在最前面的全是埋得很深的性能剖析产物，真正记结果的文件排不进去。
import path from 'node:path';
import { listAll, readHead } from './tools.mjs';
import { redact } from './scope.mjs';

const dirOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
// 名字像是记结果的文件优先给样例
const RESULT = /summary|result|report|metric|score|comparison|stat/i;

/**
 * @param {import('./scope.mjs').Scope} scope
 * @param {{groups?: number, min?: number, lines?: number, width?: number}} [o] 最多给几组、至少多少个文件才算一批、每个样例给几行、一行最多多少字
 * @returns {Promise<string>} 给模型看的一段文字；项目里没有成批的文件时是空字符串
 */
export async function dataShapes(scope, { groups = 5, min = 8, lines = 8, width = 160 } = {}) {
  const files = await listAll(scope);
  const sets = new Map();
  const add = (key, f) => { if (!sets.has(key)) sets.set(key, []); sets.get(key).push(f); };
  for (const f of files) {
    const base = f.slice(f.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const dir = dirOf(f);
    if (dir) add(`n\0${dirOf(dir)}\0${base}`, f); // 上上级目录相同的同名文件
    add(`d\0${dir}\0${dot > 0 ? base.slice(dot) : ''}`, f); // 同一个目录下同一种扩展名的文件
  }
  const fams = new Map();
  for (const [key, list] of sets) {
    if (list.length < min) continue;
    const [kind, where, name] = key.split('\0');
    const at = where ? `${where}/` : '';
    if (kind === 'd') { fams.set(key, { label: `${at}*${name}`, top: list.length, members: [{ name, list }] }); continue; }
    const k = `n\0${where}`;
    if (!fams.has(k)) fams.set(k, { label: `${at}*/`, top: 0, members: [] });
    const fam = fams.get(k);
    fam.members.push({ name, list });
    fam.top = Math.max(fam.top, list.length);
  }
  /** 一批里挑一个当样例：名字排在最后的（一般是最新的），而且确实看得到、读得出内容。 */
  const sampleOf = (list) => {
    for (const f of [...list].sort().reverse().slice(0, 5)) {
      if (!scope.visible([f]).has(f)) continue; // 列文件时没有逐个核对忽略规则，要把内容交出去的这一个在这里核
      let head = null;
      try { head = readHead(path.join(scope.root, f)); } catch { /* 刚被删掉 */ }
      while (head && head.length && !head.at(-1).trim()) head.pop();
      if (!head || !head.length) continue; // 二进制的、空的不算
      const shown = head.slice(0, lines).map((l) => `      ${l.length > width ? `${l.slice(0, width)} …` : l}`);
      return `    例如 ${f}${head.length > lines ? ` 的前 ${lines} 行` : ''}：\n${shown.join('\n')}`;
    }
    return null;
  };
  const out = [];
  for (const fam of [...fams.values()].sort((a, b) => b.top - a.top || a.label.localeCompare(b.label))) {
    if (out.length >= groups) break;
    fam.members.sort((a, b) => b.list.length - a.list.length || a.name.localeCompare(b.name));
    if (fam.members.length === 1) {
      const m = fam.members[0];
      const s = sampleOf(m.list);
      if (s) out.push(`${fam.label.endsWith('*/') ? `${fam.label}${m.name}` : fam.label}（${m.list.length} 个）\n${s}`);
      continue;
    }
    // 先给名字像结果的，再按多少给，最多两个样例
    const picks = [...fam.members.filter((m) => RESULT.test(m.name)), ...fam.members.filter((m) => !RESULT.test(m.name))];
    const samples = [];
    for (const m of picks) { if (samples.length >= 2) break; const s = sampleOf(m.list); if (s) samples.push(s); }
    if (!samples.length) continue;
    out.push(`${fam.label} 下的各个子目录里常有这些文件：${fam.members.slice(0, 10).map((m) => `${m.name}（${m.list.length} 个）`).join('、')}${fam.members.length > 10 ? ' 等' : ''}\n${samples.join('\n')}`);
  }
  if (!out.length) return '';
  return redact(`项目里成批出现的文件，各给一个的开头（搜这些文件之前先看清里面的写法）：\n${out.join('\n')}`).slice(0, 4500);
}
