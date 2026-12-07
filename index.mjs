// Search Wiki 编程接口入口：便于在 Node.js 脚本或自定义编排中直接嵌入。
export { Engine, DEFAULTS } from './lib/engine.mjs';
export { Scope, SwError, DEFAULT_DENY, redact } from './lib/scope.mjs';
export { Wiki, idOf, normQ, similarity } from './lib/wiki.mjs';
export { Facts, DEFAULT_PAGE_TYPES, live, statusLike, whenOf } from './lib/facts.mjs';
export { Sessions } from './lib/session.mjs';
export { verifyClaim, verifyClaims, answerNumbers } from './lib/verify.mjs';
export { init, setup, defaultConfig } from './lib/setup.mjs';
export { fmtSearch, fmtOpen, fmtBuild, fmtPage, fmtPages, fmtPatrol, fmtUsage, fmtList, fmtLint } from './lib/format.mjs';
