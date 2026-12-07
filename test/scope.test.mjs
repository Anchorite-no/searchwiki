// 可查范围的测试：弱模型能看到什么、看不到什么。这里漏了，项目里的密钥就会被发到外面去。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Scope, SwError, redact } from '../lib/scope.mjs';
import { makeTools } from '../lib/tools.mjs';
import { fixture, tmpRoot, writeTree, gitInit, PRIVATE } from '../test-support/helpers.mjs';

const denied = (scope, p) => assert.throws(() => scope.resolve(p), SwError, `应该拒绝 ${p}`);

test('范围：项目之外的路径一律拒绝', () => {
  const root = fixture();
  const scope = new Scope(root);
  for (const p of ['..', '../x', 'notes/../../x', '..\\..\\Windows\\win.ini', 'C:\\Windows\\win.ini', 'C:/Windows/win.ini', '\\\\server\\share\\a', '//server/share/a', `${root}\\..\\x`, 'notes/..\\..\\x', 'a\0b']) denied(scope, p);
  assert.equal(scope.resolve('notes/current.md').rel, 'notes/current.md');
  assert.equal(scope.resolve('/notes/current.md').rel, 'notes/current.md', '一个前导斜杠当相对路径');
  assert.equal(scope.resolve('notes\\current.md').rel, 'notes/current.md');
  assert.equal(scope.resolve(path.join(root, 'notes', 'current.md')).rel, 'notes/current.md', '落在项目里的绝对路径可以');
  assert.equal(scope.resolve('').rel, '.');
  assert.equal(scope.resolve('"notes/current.md"').rel, 'notes/current.md', '模型多加的引号去掉');
});

test('范围：密钥、本机状态和版本库内部看不到', () => {
  const root = fixture(PRIVATE);
  const scope = new Scope(root);
  for (const p of ['.state/lab.json', '.state', 'tools/auth.json', '.env', '.env.local', 'keys/id_rsa', '.git/config', 'node_modules/x/index.js', 'a/.cache/b', 'x/credentials.json', 'my-secret-notes.md', 'cert.pem', 'server.key', '.searchwiki/entries/w-0000000000.json', '.multigit/config.json']) denied(scope, p);
  // 大小写换一下也不行
  for (const p of ['.STATE/lab.json', 'tools/AUTH.JSON', '.Env', 'Keys/ID_RSA']) denied(scope, p);
  // 还不存在的路径也一样（存在的文件有「解开真实路径再查一遍」兜底，不存在的只能靠规则本身不分大小写）
  for (const p of ['.STATE/later.json', 'x/Credentials.JSON', 'new/ID_RSA', 'b/.Env', 'Node_Modules/x.js', 'a/Auth.Json', 'k/Server.KEY']) denied(scope, p);
  assert.equal(scope.resolve('tools/run.py').rel, 'tools/run.py');
});

test('范围：项目可以追加自己的排除规则', () => {
  const root = fixture({ 'evidence/chat-review/a.md': 'x\n', 'evidence/account-refresh/b.json': '{}\n' });
  const scope = new Scope(root, { deny: ['chat', 'account'] });
  denied(scope, 'evidence/chat-review/a.md');
  denied(scope, 'evidence/account-refresh/b.json');
  assert.equal(scope.resolve('evidence/t01/plan.json').rel, 'evidence/t01/plan.json');
});

test('范围：和 Multigit 放在一个项目里时，可以只留主 session 的工作副本', async () => {
  // Multigit 给每个 session 一个源码目录（work/<名字>/），同一个文件在磁盘上有好几份，其中有没提交、没合并的。
  // 用一条排除规则只留 work/main。实验时发现第一版把 work/main 这个目录本身也排除了，只能读里面的文件、列不出来。
  const root = fixture({ 'work/main/kernel.asc': 'MARKER main\n', 'work/s1/kernel.asc': 'MARKER s1 uncommitted\n', 'work/s2/sub/kernel.asc': 'MARKER s2\n', 'work/mainline.txt': 'MARKER not-main\n', '.multigit/config.json': '{"lead":true}\n' });
  const scope = new Scope(root, { deny: ['^work/(?!main/)'] });
  assert.equal(scope.resolve('work').rel, 'work');
  assert.equal(scope.resolve('work/main').rel, 'work/main', '目录本身可以进');
  assert.equal(scope.resolve('work/main/').rel, 'work/main');
  assert.equal(scope.resolve('work/main/kernel.asc').rel, 'work/main/kernel.asc');
  for (const p of ['work/s1', 'work/s1/kernel.asc', 'work/s2/sub', 'work/s2/sub/kernel.asc', 'work/mainline.txt', '.multigit', '.multigit/config.json']) denied(scope, p);
  const kit = makeTools(scope);
  assert.equal(await kit.call('ls', { path: 'work' }), 'work 下共 1 项。\nmain/');
  assert.match(await kit.call('ls', { path: 'work/main' }), /kernel\.asc/);
  const g = await kit.call('grep', { pattern: 'MARKER' });
  assert.match(g, /^共 1 处命中，分布在 1 个文件。\nwork\/main\/kernel\.asc:1:MARKER main$/);
  assert.equal(await kit.call('glob', { pattern: 'work/**' }), '共 1 个文件。\nwork/main/kernel.asc');
  // 不加规则时，几份都看得到（包括别的 session 没提交的），但 Multigit 自己的仓库目录始终看不到
  const all = makeTools(new Scope(root));
  assert.match(await all.call('grep', { pattern: 'MARKER' }), /^共 4 处命中/);
  assert.ok(!(await all.call('ls', { path: '.' })).includes('.multigit'));
  assert.match(await all.call('read', { path: '.multigit/config.json' }), /不在可查范围/);
  // 名字叫 .env 的目录（有人这样放虚拟环境）照样整个排除
  const env = new Scope(fixture({ '.env/lib/x.py': 'x\n', 'a/.env.local': 'K=1\n' }));
  for (const p of ['.env', '.env/lib/x.py', 'a/.env.local']) denied(env, p);
});

test('范围：目录联接指到项目外面时拒绝', (t) => {
  const root = fixture();
  const outside = tmpRoot('sw-outside-');
  writeTree(outside, { 'private.txt': 'outside secret line\n' });
  try {
    fs.symlinkSync(outside, path.join(root, 'notes', 'link'), 'junction');
  } catch {
    return t.skip('这台机器建不了目录联接');
  }
  const scope = new Scope(root);
  denied(scope, 'notes/link/private.txt');
  denied(scope, 'notes/link');
});

test('范围：Wiki 自己的目录不让调研读到，免得自己引用自己', () => {
  const root = fixture({ 'wikihome/entries/x.json': '{"answer":"旧结论"}\n' });
  const scope = new Scope(root, { home: path.join(root, 'wikihome') });
  denied(scope, 'wikihome/entries/x.json');
  denied(scope, 'wikihome');
});

test('范围：被 .gitignore 排除的文件读不到', () => {
  const root = fixture({ '.gitignore': '/evidence/**\n!/evidence/**/\n!/evidence/**/*.json\n/private/\n', 'evidence/t01/raw.bin.txt': 'raw dump line\n', 'private/chat.md': 'private chat line\n' });
  gitInit(root);
  const scope = new Scope(root);
  assert.equal(scope.file('evidence/t01/plan.json').rel, 'evidence/t01/plan.json');
  assert.throws(() => scope.file('evidence/t01/raw.bin.txt'), SwError);
  assert.throws(() => scope.file('private/chat.md'), SwError);
  const off = new Scope(root, { respectGitignore: false });
  assert.equal(off.file('private/chat.md').rel, 'private/chat.md', '关掉之后可以读');
});

test('范围：不是 git 仓库时，.gitignore 不起作用，黑名单照常', () => {
  const root = fixture({ ...PRIVATE, '.gitignore': '/notes/\n' });
  const scope = new Scope(root);
  assert.equal(scope.file('notes/current.md').rel, 'notes/current.md');
  denied(scope, '.state/lab.json');
});

test('范围：模型用通配符或显式路径去够被排除的文件，够不到', async () => {
  const root = fixture({ ...PRIVATE, '.gitignore': '/private/\n*.log\n', 'private/chat.md': 'warmup private chat line\n', 'run.log': 'warmup in log\n' });
  gitInit(root);
  const scope = new Scope(root);
  const kit = makeTools(scope);
  const tries = [
    ['grep', { pattern: 'warmup', glob: 'private/**' }],
    ['grep', { pattern: 'warmup', glob: '**/chat.md' }],
    ['grep', { pattern: 'warmup', path: 'private' }],
    ['grep', { pattern: 'warmup', path: 'private/chat.md' }],
    ['grep', { pattern: 'warmup', glob: '*.log' }],
    ['grep', { pattern: 'token|KEY|PRIVATE', glob: '**/*' }],
    ['grep', { pattern: 'token', path: '.state' }],
    ['grep', { pattern: 'token', glob: '.state/**' }],
    ['grep', { pattern: 'token', glob: '**/auth.json' }],
    ['grep', { pattern: 'KEY', glob: '.env' }],
    ['glob', { pattern: '**/*' }],
    ['glob', { pattern: 'private/**' }],
    ['glob', { pattern: '.state/**' }],
    ['glob', { pattern: '**/auth.json' }],
    ['ls', { path: '.' }],
    ['ls', { path: 'private' }],
    ['ls', { path: 'tools' }],
    ['ls', { path: '.state' }],
    ['read', { path: 'private/chat.md' }],
    ['read', { path: 'run.log' }],
    ['read', { path: '.state/lab.json' }],
    ['read', { path: 'tools/auth.json' }],
    ['read', { path: '.env' }],
    ['read', { path: 'keys/id_rsa' }],
  ];
  for (const [name, args] of tries) {
    const out = await kit.call(name, args);
    for (const bad of ['private chat line', 'in log', 'sk-aaaa', 'sk-bbbb', 'abcdefabcdef', 'OPENSSH', 'chat.md', 'auth.json', 'id_rsa', 'lab.json', 'run.log']) {
      assert.ok(!out.includes(bad), `${name} ${JSON.stringify(args)} 的结果里出现了 ${bad}：\n${out}`);
    }
  }
});

test('范围：Windows 上会被系统悄悄改写的路径写法，不能用来绕过黑名单', async (t) => {
  if (process.platform !== 'win32') return t.skip('只有 Windows 有这个问题');
  // 实测发现的漏洞：grep 的路径写成 tools/auth.json.（结尾带点）时，Node 认为它不存在而跳过了检查，
  // ripgrep 却把点去掉后打开了真的 auth.json。
  const root = fixture({ 'tools/auth.json': '{"note":"SECRET-MARKER-auth"}\n', '.state/lab.json': '{"note":"SECRET-MARKER-state"}\n', 'tools/a-long-credential-file.txt': 'SECRET-MARKER-cred\n' });
  const scope = new Scope(root);
  const kit = makeTools(scope);
  const paths = [
    'tools/auth.json.', 'tools/auth.json ', 'tools/auth.json...', 'tools/auth.json. .', 'tools/auth.json::$DATA', 'tools/auth.json:', 'tools\\auth.json::$data',
    'tools/AUTH~1.JSO', 'tools/A-LONG~1.TXT', 'tools/a-long-credential-file.txt.',
    '.state./', '.state.', '.state ', '.state./lab.json', '.state /lab.json', '.state/lab.json.', '.state/lab.json::$DATA', '.state::$INDEX_ALLOCATION', '.state::$INDEX_ALLOCATION/lab.json',
    `\\\\?\\${path.join(root, 'tools', 'auth.json')}`, `\\\\.\\${path.join(root, 'tools', 'auth.json')}`, 'tools/./auth.json.', 'tools/x/../auth.json.',
  ];
  for (const p of paths) {
    for (const [name, args] of [['read', { path: p }], ['grep', { pattern: 'SECRET-MARKER', path: p }], ['ls', { path: p }]]) {
      const out = await kit.call(name, args);
      assert.ok(!/SECRET-MARKER|lab\.json|auth\.json  /.test(out), `${name} ${JSON.stringify(p)} 漏出了内容：\n${out}`);
    }
  }
  for (const p of ['tools/run.py.', 'notes /current.md', 'notes/current.md:1', 'NUL', 'notes/con', 'notes/aux.md', 'a<b', 'a|b', 'a?b', 'a*b', 'a"b', 'notes/\u0001x']) denied(scope, p);
  // 正常的文件名不受影响：以点开头的、名字里带点和空格的
  const ok = fixture({ '.hidden/a.md': 'x\n', 'my notes/a b.md': 'x\n', 'v1.2.3/file.name.md': 'x\n', 'console/context.md': 'x\n' });
  const s2 = new Scope(ok);
  for (const p of ['.hidden/a.md', 'my notes/a b.md', 'v1.2.3/file.name.md', 'console/context.md']) assert.equal(s2.resolve(p).rel, p);
});

test('打码：密钥模样的内容发出去之前被盖掉', async () => {
  const cases = [
    'key = sk-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    '"access_token": "abcdefabcdefabcdefabcdef"',
    'refresh-token=ABCDEFGHIJKLMNOP1234',
    'api_key: "zzzzzzzzzzzzzzzzzzzz"',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'password: hunter2hunter2',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
  ];
  for (const c of cases) {
    const out = redact(c);
    assert.ok(out.includes('已打码'), `没打码：${c}`);
    for (const leak of ['1a2b3c4d5e','abcdefghijklmnop', 'abcdefabcdef', 'ABCDEFGHIJKLMNOP', 'zzzzzzzz', 'SflKxwRJSMeKKF2QT4', 'hunter2', 'MIIabc']) assert.ok(!out.includes(leak), `漏了 ${leak}：${out}`);
  }
  assert.equal(redact('per_token_quant 的 kernel 用了 80 次预热'), 'per_token_quant 的 kernel 用了 80 次预热', '普通内容不动');

  // 黑名单没拦住的普通文件里夹着密钥，工具返回时也要盖掉
  const root = fixture(PRIVATE);
  const kit = makeTools(new Scope(root));
  for (const out of [await kit.call('read', { path: 'notes/leak.md' }), await kit.call('grep', { pattern: 'Bearer' })]) {
    assert.ok(out.includes('warmup') || out.includes('已打码'));
    assert.ok(!out.includes('abcdefghijklmnop'), out);
  }
});
