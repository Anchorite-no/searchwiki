// 可查范围：弱模型能看到哪些文件。所有工具和引用核对都经过这里，范围之外的路径一律拒绝。
// 三道：路径必须落在项目根之内（解开符号链接之后也是）；不碰黑名单；不碰项目 .gitignore 排除的文件。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export class SwError extends Error {}

// 通用黑名单：版本库内部、缓存、本机状态、常见的密钥和会话文件。项目可以在配置里再加。
export const DEFAULT_DENY = [
  '(^|/)(\\.git|\\.state|\\.cache|\\.multigit|\\.searchwiki|node_modules|__pycache__)(/|$)',
  '(^|/)\\.env(\\.[^/]*)?(/|$)',
  '(^|/)(auth|session|cookies|credentials?|secrets?)\\.(json|ya?ml|txt)$',
  '\\.(pem|key|pfx|p12)$',
  '(^|/)(id_rsa|id_ed25519|identity)$',
  'credential|secret|web-auth',
];

const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/g, 'sk-<已打码>'],
  [/eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<jwt 已打码>'],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{16,}/gi, '$1<已打码>'],
  [/("?(?:access|refresh|id|api|auth)[_-]?(?:token|key)"?\s*[:=]\s*"?)[^"\s,}]{12,}/gi, '$1<已打码>'],
  [/("?(?:password|passwd|secret)"?\s*[:=]\s*"?)[^"\s,}]{6,}/gi, '$1<已打码>'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<私钥已打码>'],
];

/** 发给模型之前打码。宁可多打，不可漏。 */
export function redact(text) {
  let s = String(text);
  for (const [re, to] of SECRET_PATTERNS) s = s.replace(re, to);
  return s;
}

// Windows 会悄悄改写一些路径：结尾的点和空格被去掉（auth.json. 就是 auth.json），冒号后面是备用数据流，
// CON、NUL 这类是设备名。Node 和 ripgrep 对这些写法的处理还不一样，黑名单会因此被绕过。
// 正常的项目文件用不到这些写法，所以一律不收。
const WEIRD_WIN = /(^|\/)[^/]*[. ](\/|$)|[:<>"|?*]|(^|\/)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^/]*)?(\/|$)/i;
const CONTROL = /[\x00-\x1f]/;
export function weirdPath(rel) {
  if (rel === '.') return false;
  return CONTROL.test(rel) || (process.platform === 'win32' && WEIRD_WIN.test(rel));
}

const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
const inside = (child, parent) => fold(child) === fold(parent) || fold(child).startsWith(fold(parent) + path.sep);

export class Scope {
  /**
   * @param {string} root 项目根目录
   * @param {{deny?: string[], respectGitignore?: boolean, home?: string}} [opts]
   */
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    if (!fs.existsSync(this.root) || !fs.statSync(this.root).isDirectory()) throw new SwError(`项目目录不存在：${this.root}`);
    this.realRoot = fs.realpathSync.native(this.root);
    const extra = opts.deny || [];
    if (!Array.isArray(extra) || extra.some((s) => typeof s !== 'string')) throw new SwError('配置里的 deny 必须是一组字符串（正则）');
    this.deny = [...DEFAULT_DENY, ...extra].map((s) => {
      try { return new RegExp(s, 'i'); } catch { throw new SwError(`配置里的排除规则不是合法的正则：${s}`); }
    });
    this.respectGitignore = opts.respectGitignore !== false;
    this.home = opts.home ? path.resolve(opts.home) : null; // Wiki 自己的存储目录，不让调研读到，免得自己引用自己
    if (this.home && inside(this.root, this.home)) throw new SwError('Wiki 的目录不能是项目目录本身或它的上级目录');
    this._isGit = null;
    this._ignoreCache = new Map();
  }

  /** 进程是长驻的，.gitignore 可能在这期间改过。每次处理新问题前调用，丢掉记住的忽略结果。 */
  refresh() {
    this._isGit = null;
    this._ignoreCache.clear();
  }

  denied(rel) {
    return this.deny.some((re) => re.test(rel));
  }

  /**
   * 目录用这个判断：带不带结尾斜杠两种写法都被排除才算。
   * 这样「^work/(?!main/)」（只留 work/main）这种规则不会把 work/main 这个目录本身也排除掉。
   */
  deniedDir(rel) {
    return this.denied(rel) && this.denied(`${rel}/`);
  }

  /** 把模型给的路径解析成 {abs, rel}。范围之外的抛 SwError。 */
  resolve(p) {
    let s = String(p ?? '.').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!s) s = '.';
    if (s.includes('\0')) throw new SwError('路径不合法');
    // 模型常写出 Windows 风格的路径（notes\a.md）。Linux、macOS 上反斜杠只是文件名里的普通字符，
    // 照字面解析会找不到文件，「..\..\x」还会被当成一个怪名字的文件放过去。所以在哪个系统上都当分隔符
    s = s.replace(/\\/g, '/');
    // 模型常把相对路径写成 /notes/a.md；只有一个前导斜杠时当相对路径处理。
    // 但以项目根开头的是真的绝对路径（Linux、macOS 上它也只有一个前导斜杠），照绝对路径算：
    // 不然「<项目根>/../x」会去掉斜杠变成项目里的 tmp/.../x 被放过去
    const roots = [this.root, this.realRoot].map((r) => fold(r.replace(/\\/g, '/')));
    const underRoot = roots.some((r) => fold(s) === r || fold(s).startsWith(`${r}/`));
    if (/^\/(?!\/)/.test(s) && !underRoot) s = s.slice(1) || '.';
    // 带盘符的写法：「c:」「c:foo」是 Windows 的驱动器相对路径，会被解析到当前盘的当前目录，结果难以预料；
    // 在 Linux、macOS 上「C:/x」又会被当成项目里叫「C:」的目录。只有 Windows 上的绝对路径（C:/...）交给下面去判断在不在项目里
    if (/^[a-zA-Z]:/.test(s) && (process.platform !== 'win32' || !/^[a-zA-Z]:\//.test(s))) throw new SwError('路径不合法');
    const abs = path.resolve(this.root, s);
    if (!inside(abs, this.root)) throw new SwError('路径超出项目范围');
    const rel = path.relative(this.root, abs).split(path.sep).join('/') || '.';
    if (weirdPath(rel)) throw new SwError('路径不合法');
    const exists = fs.existsSync(abs);
    const isDir = exists && fs.statSync(abs).isDirectory();
    if (isDir ? this.deniedDir(rel) : this.denied(rel)) throw new SwError('该路径不在可查范围内');
    if (this.home && inside(abs, this.home)) throw new SwError('该路径不在可查范围内');
    if (exists) {
      // 符号链接或目录联接可能指到项目外面去
      const real = fs.realpathSync.native(abs);
      if (!inside(real, this.realRoot)) throw new SwError('路径超出项目范围');
      const realRel = path.relative(this.realRoot, real).split(path.sep).join('/') || '.';
      if (isDir ? this.deniedDir(realRel) : this.denied(realRel)) throw new SwError('该路径不在可查范围内');
    }
    return { abs, rel };
  }

  isGit() {
    if (this._isGit === null) {
      const r = spawnSync('git', ['-C', this.root, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, encoding: 'utf8' });
      this._isGit = r.status === 0 && r.stdout.trim() === 'true';
    }
    return this._isGit;
  }

  /** 这个文件是不是被项目的 .gitignore 排除了。不是 git 仓库时都算没排除。 */
  ignored(rel) {
    if (!this.respectGitignore || !this.isGit()) return false;
    if (this._ignoreCache.has(rel)) return this._ignoreCache.get(rel);
    const r = spawnSync('git', ['-C', this.root, 'check-ignore', '-q', '--', rel], { windowsHide: true });
    const v = r.status === 0;
    this._ignoreCache.set(rel, v);
    return v;
  }

  /**
   * 一批相对路径里哪些是可见的。grep 和 glob 的结果都要过这一道：
   * 模型给的通配符和显式路径能绕过 rg 自己的忽略规则，不能只靠 rg。
   */
  visible(rels) {
    const ok = rels.filter((rel) => {
      if (weirdPath(rel) || this.denied(rel)) return false;
      if (this.home && inside(path.resolve(this.root, rel), this.home)) return false;
      return true;
    });
    if (!this.respectGitignore || !this.isGit() || !ok.length) return new Set(ok);
    const unknown = ok.filter((rel) => !this._ignoreCache.has(rel));
    if (unknown.length) {
      const r = spawnSync('git', ['-C', this.root, 'check-ignore', '--stdin', '-z'], { windowsHide: true, input: `${unknown.join('\0')}\0`, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const hit = new Set((r.stdout || '').split('\0').filter(Boolean));
      for (const rel of unknown) this._ignoreCache.set(rel, hit.has(rel));
    }
    return new Set(ok.filter((rel) => !this._ignoreCache.get(rel)));
  }

  /** 只过黑名单和 Wiki 自己的目录，不问 git。给 listAll 用，见那里的说明。 */
  quick(rels) {
    const h = this.home && inside(this.home, this.root) ? fold(path.relative(this.root, this.home).split(path.sep).join('/')) : null;
    return rels.filter((rel) => !weirdPath(rel) && !this.denied(rel) && !(h && (fold(rel) === h || fold(rel).startsWith(`${h}/`))));
  }

  /** 解析一个要读内容的文件：存在、是文件、没被忽略。 */
  file(p) {
    const f = this.resolve(p);
    if (!fs.existsSync(f.abs) || !fs.statSync(f.abs).isFile()) throw new SwError('文件不存在');
    // 用磁盘上真实的大小写。Windows 不分大小写，模型写成 Notes/Current.md 也能打开，但词条里的路径要统一
    const real = fs.realpathSync.native(f.abs);
    const rel = path.relative(this.realRoot, real).split(path.sep).join('/');
    if (this.ignored(rel)) throw new SwError('该文件不在可查范围内');
    return { abs: f.abs, rel };
  }

  /** 给 rg 用的排除参数，和 denied() 尽量对齐；rg 另外会自己遵守 .gitignore。 */
  rgArgs() {
    const globs = ['.git', '.state', '.cache', '.multigit', '.searchwiki', 'node_modules', '__pycache__'].flatMap((d) => [`!**/${d}/**`, `!${d}/**`]);
    globs.push('!**/.env', '!**/.env.*', '!**/*.pem', '!**/*.key', '!**/*.pfx', '!**/*.p12', '!**/id_rsa', '!**/id_ed25519',
      '!**/*credential*', '!**/*credential*/**', '!**/*secret*', '!**/*secret*/**', '!**/*web-auth*',
      '!**/auth.json', '!**/session.json', '!**/cookies.json');
    const args = globs.flatMap((g) => ['-g', g]);
    if (!this.respectGitignore) args.push('--no-ignore');
    return args;
  }
}
