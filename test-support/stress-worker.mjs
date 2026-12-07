// 压力测试里的一个进程：对同一个 Wiki 目录随机地写自己的词条、写大家共用的词条、占位后改计数、重建目录。
import { Wiki, idOf } from '../lib/wiki.mjs';
import { rng } from './helpers.mjs';

const [home, seedStr, nStr] = process.argv.slice(2);
const seed = Number(seedStr);
const rand = rng(seed);
const w = new Wiki(home);
const now = () => new Date().toISOString();
const entry = (question, answer) => ({ id: idOf(question), question, aliases: [], answer, claims: [{ text: '事实', path: 'notes/a.md', start: 1, end: 1, quote: '一句原文一句原文' }], gaps: '', dropped: [], unsupported: [], probes: [], reads: [], stat: {}, created: now(), updated: now(), revision: 1, flag: null });
const counterId = idOf('计数器');
const stats = { own: 0, shared: 0, locked: 0, lost: 0 };

// 「big」模式：不停地往同一条词条里写一份很大的内容。写一次要花不少时间，测试就趁它写到一半时把进程杀掉
if (process.argv[5] === 'big') {
  const big = entry('大词条', `新内容${'填'.repeat(30_000_000)}`);
  for (;;) w.put(big);
}

for (let i = 0; i < Number(nStr); i++) {
  const r = rand();
  if (r < 0.4) {
    w.put(entry(`进程 ${seed} 的问题 ${stats.own}`, `进程 ${seed} 的答案`));
    stats.own++;
  } else if (r < 0.7) {
    // 大家抢着写同一条，内容故意做大一点，让写入花点时间
    w.put(entry(`共享问题 ${Math.floor(rand() * 4)}`, `进程 ${seed}：${'填充'.repeat(2000)}`));
    stats.shared++;
  } else if (r < 0.9) {
    const lock = await w.lock(counterId, { waitMs: 60000 });
    try {
      const e = w.get(counterId);
      if (!e) { stats.lost++; } else {
        e.stat.count = (e.stat.count || 0) + 1;
        if (rand() < 0.3) await new Promise((res) => setTimeout(res, 5)); // 在占位期间磨蹭一下，别人这时候不该进得来
        w.put(e);
        stats.locked++;
      }
    } finally {
      lock.release();
    }
  } else {
    w.all();
    w.reindex();
  }
}
console.log(JSON.stringify(stats));
