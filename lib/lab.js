// Generated from the simulator engine (src/) and the interface code (ui/).
import * as acornLib from 'acorn';

export function startLab() {
// Source-to-source instrumenter: adds call-stack tracing, line tracking, loop guards,
// and rewrites async/await into generator form so our own Promise runtime controls ticks.
function instrument(src) {
  const ast = acornLib.parse(src, {
    ecmaVersion: 'latest', locations: true, allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true, preserveParens: true, sourceType: 'script'
  });
  const edits = [];
  let seq = 0;
  let topAwait = false;
  const add = (pos, del, text) => edits.push({ pos, del, text, seq: seq++ });
  const q = (s) => JSON.stringify(s);

  function fnName(node, parent) {
    if (node.id && node.id.name) return node.id.name;
    if (!parent) return null;
    if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
    if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key && !parent.computed)
      return parent.key.name || String(parent.key.value);
    if (parent.type === 'AssignmentExpression') {
      const l = parent.left;
      if (l.type === 'Identifier') return l.name;
      if (l.type === 'MemberExpression' && !l.computed) return l.property.name;
    }
    return null;
  }

  function removeAsync(node, parent) {
    if (parent && (parent.type === 'MethodDefinition' || parent.type === 'Property') && parent.value === node &&
        (parent.type === 'MethodDefinition' || parent.method)) {
      const keyStart = parent.computed ? parent.key.start - 1 : parent.key.start;
      const m = /\basync\b/.exec(src.slice(parent.start, keyStart));
      if (m) add(parent.start + m.index, 5, '');
    } else if (src.startsWith('async', node.start)) {
      add(node.start, 5, '');
    }
  }

  function handleFunction(node, parent) {
    if (node.generator) return; // generators are left untouched
    const name = fnName(node, parent) || '(anonymous)';
    const head = q(name) + ',' + node.loc.start.line;
    const isBlock = node.body.type === 'BlockStatement';
    if (node.async) removeAsync(node, parent);
    if (isBlock) {
      if (node.async) {
        add(node.body.start + 1, 0, 'return __async(' + head + ',function*(){');
        add(node.body.end - 1, 0, '},this,arguments);');
      } else {
        add(node.body.start + 1, 0, 'const __f=__enter(' + head + ');try{');
        add(node.body.end - 1, 0, '}finally{__exit(__f)}');
      }
    } else {
      if (node.async) {
        add(node.body.start, 0, '__async(' + head + ',function*(){return (');
        add(node.body.end, 0, ')},this,arguments)');
      } else {
        add(node.body.start, 0, '{const __f=__enter(' + head + ');try{return (');
        add(node.body.end, 0, ')}finally{__exit(__f)}}');
      }
    }
  }

  function markLines(list) {
    for (const s of list) {
      if (s.type === 'ExpressionStatement' && s.directive) continue;
      add(s.start, 0, '__l(' + s.loc.start.line + ');');
    }
  }

  function visit(node, parent, fn) {
    if (!node || typeof node.type !== 'string') return;
    const t = node.type;
    let childFn = fn;
    if (t === 'FunctionDeclaration' || t === 'FunctionExpression' || t === 'ArrowFunctionExpression') {
      handleFunction(node, parent);
      childFn = node;
    } else if (t === 'AwaitExpression') {
      if (!fn) topAwait = true;
      add(node.start, 5, '(yield');
    } else if (t === 'ForOfStatement' && node.await) {
      throw new Error('"for await" is not supported in this simulator yet');
    } else if (t === 'Program' || t === 'BlockStatement') {
      markLines(node.body);
    } else if (t === 'SwitchCase') {
      markLines(node.consequent);
    } else if (t === 'WhileStatement' || t === 'DoWhileStatement' || t === 'ForStatement' ||
               t === 'ForInStatement' || t === 'ForOfStatement') {
      if (node.body.type === 'BlockStatement') add(node.body.start + 1, 0, '__loop();');
      else { add(node.body.start, 0, '{__loop();'); }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'type') continue;
      const v = node[key];
      if (Array.isArray(v)) v.forEach(c => c && typeof c.type === 'string' && visit(c, node, childFn));
      else if (v && typeof v.type === 'string') visit(v, node, childFn);
    }
    if (t === 'AwaitExpression') add(node.end, 0, ')');
    if ((t === 'WhileStatement' || t === 'DoWhileStatement' || t === 'ForStatement' ||
         t === 'ForInStatement' || t === 'ForOfStatement') && node.body.type !== 'BlockStatement') {
      add(node.body.end, 0, '}');
    }
  }

  visit(ast, null, null);
  if (topAwait) {
    edits.push({ pos: 0, del: 0, text: 'return __async("main",1,function*(){', seq: -1 });
    edits.push({ pos: src.length, del: 0, text: '\n},this,[]);', seq: 1e9 });
  }
  edits.sort((a, b) => b.pos - a.pos || b.seq - a.seq);
  let out = src;
  for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.pos + e.del);
  return { code: out + '\n//# sourceURL=user-script.js', topAwait };
}

// ---- Core runtime state, step recording, promises, nextTick, microtasks ----
class StopSim extends Error {}
const MAX_STEPS = 6000;
let S = null;
let ORIG_LINES = [];

function newState() {
  S = {
    now: 0, loopNow: 0, stack: [], tickQ: [], microQ: [], timers: [], immQ: [], pollQ: [],
    closeQ: [], pendingQ: [], pool: { workers: [null, null, null, null], waiting: [] }, os: [],
    phase: 'main', iter: 0, line: 0, steps: [], out: [], idc: 0, pid: 0, pendingRej: [],
    pseudo: null, reqs: [], osEvents: [], reason: null, loopGuard: 0, exitHandlers: [], beforeExit: [], exiting: false, exitCode: 0
  };
}
const nid = () => ++S.idc;
function setReq(id, stage) { const r = S.reqs.find(x => x.id === id); if (r) r.stage = stage; }
function dropReq(id) { const i = S.reqs.findIndex(x => x.id === id); if (i >= 0) S.reqs.splice(i, 1); }

function describeFn(fn) {
  if (typeof fn !== 'function') return { name: String(fn), line: null };
  let src = '';
  try { src = Function.prototype.toString.call(fn); } catch (e) {}
  let m = /__enter\(("(?:[^"\\]|\\.)*"),(\d+)\)/.exec(src) || /__async\(("(?:[^"\\]|\\.)*"),(\d+),/.exec(src);
  if (m) return { name: JSON.parse(m[1]), line: +m[2] };
  return { name: fn.name || 'native fn', line: null };
}
function fnLabel(fn) {
  const d = describeFn(fn);
  return d.line ? d.name + ' · L' + d.line : d.name;
}

function snap(desc, o) {
  o = o || {};
  if (S.steps.length >= MAX_STEPS) throw new StopSim('step-limit');
  const cp = (a) => a.map(x => Object.assign({}, x));
  S.steps.push({
    desc, phase: S.phase, iter: S.iter, now: Math.round(S.now * 10) / 10, line: S.line,
    stack: cp(S.stack).concat(S.pseudo ? [{ name: S.pseudo, line: null, pseudo: true }] : []),
    tick: cp(S.tickQ).map(({ id, label }) => ({ id, label })),
    micro: cp(S.microQ).map(({ id, label }) => ({ id, label })),
    timers: S.timers.slice().sort((a, b) => a.at - b.at || a.id - b.id)
      .map(t => ({ id: t.id, label: t.label, at: t.at, delay: t.delay, repeat: t.repeat, ref: t.ref })),
    imm: S.immQ.map(({ id, label }) => ({ id, label })),
    poll: S.pollQ.map(({ id, label }) => ({ id, label })),
    pending: S.pendingQ.map(({ id, label }) => ({ id, label })),
    close: S.closeQ.map(({ id, label }) => ({ id, label })),
    workers: S.pool.workers.map(w => w && { id: w.id, label: w.label, start: w.start, end: w.end, op: w.op }),
    waiting: S.pool.waiting.map(({ id, label, op }) => ({ id, label, op })),
    os: S.os.map(({ id, label }) => ({ id, label })),
    reqs: S.reqs.map(r => Object.assign({}, r)),
    outCount: S.out.length,
    fly: o.fly || null, layers: o.layers || [], hi: o.hi || null, kind: o.kind || 'info'
  });
}

// ---- call stack ----
function __enter(name, line, tag) {
  const f = { id: nid(), name, line, cur: line, tag: tag || null };
  S.stack.push(f); S.line = line;
  snap(tag === 'resumed' ? 'The rest of async function ' + name + '() resumes on the call stack after its await.' : (name === '(anonymous)' ? 'An anonymous function (line ' + line + ') is pushed onto the call stack and starts running.' : name + '() is pushed onto the call stack.'), { layers: ['v8'], kind: 'enter' });
  return f;
}
function __exit(f) {
  const i = S.stack.lastIndexOf(f);
  if (i >= 0) S.stack.length = i;
  const top = S.stack[S.stack.length - 1];
  if (top) S.line = top.cur;
  snap((f.name === '(anonymous)' ? 'The anonymous function' : f.name + '()') + ' returns and is popped off the call stack', { layers: ['v8'], kind: 'exit' });
}
function __l(n) {
  S.line = n;
  const top = S.stack[S.stack.length - 1];
  if (top) top.cur = n;
}
function __loop() {
  if (++S.loopGuard > 300000) throw new StopSim('infinite-loop');
}

// ---- virtual clock ----
function advance(ms) { S.now += ms; }
function syncLoopTime() { S.loopNow = Math.max(S.loopNow, Math.floor(S.now)); }

// ---- error handling ----
function fatal(e, where) {
  const msg = e instanceof Error ? (e.name + ': ' + e.message) : ('Uncaught ' + String(e));
  S.out.push({ text: msg, kind: 'error' });
  S.stack.length = 0;
  snap('Uncaught exception' + (where ? ' in ' + where : '') + '. Node.js prints the error and the process exits with code 1.', { kind: 'error' });
  S.exitCode = 1;
  throw new StopSim('crash');
}

// run a callback from the "outside" (empty stack), with crash handling
function invoke(fn, thisArg, args, where) {
  try { return fn.apply(thisArg, args || []); }
  catch (e) { if (e instanceof StopSim) throw e; fatal(e, where); }
}

// ---- microtask & nextTick queues ----
function queueMicro(label, job, from) {
  const item = { id: nid(), label, job };
  S.microQ.push(item);
  snap('Queued in the microtask queue: ' + label, { fly: { from: from || 'stack', to: 'micro', label }, hi: item.id, layers: ['v8'] });
}
function nextTick(fn, ...args) {
  if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function.');
  const item = { id: nid(), label: 'nextTick ▸ ' + fnLabel(fn), fn, args };
  S.tickQ.push(item);
  snap('process.nextTick() puts the callback in the nextTick queue', { fly: { from: 'stack', to: 'tick', label: item.label }, hi: item.id, layers: ['api'] });
}

function runMicrotasks() {
  while (S.microQ.length) {
    const item = S.microQ.shift();
    snap('Microtask queue: take "' + item.label + '" and run it on the call stack', { fly: { from: 'micro', to: 'stack', label: item.label }, kind: 'deq' });
    invoke(item.job, undefined, [], 'microtask');
  }
}
function processTicks() {
  do {
    while (S.tickQ.length) {
      const item = S.tickQ.shift();
      snap('nextTick queue: take "' + item.label + '" and run it. This queue drains before promise microtasks.', { fly: { from: 'tick', to: 'stack', label: item.label }, kind: 'deq' });
      invoke(item.fn, undefined, item.args, 'nextTick callback');
    }
    runMicrotasks();
  } while (S.tickQ.length);
  checkRejections();
}
function checkRejections() {
  const list = S.pendingRej; S.pendingRej = [];
  for (const p of list) {
    if (!p._handled) {
      const v = p._v;
      const msg = v instanceof Error ? (v.name + ': ' + v.message) : String(v);
      S.out.push({ text: 'Unhandled promise rejection: ' + msg, kind: 'error' });
      snap('A promise was rejected and nothing handled it. Since Node 15 this crashes the process.', { kind: 'error' });
      S.exitCode = 1;
      throw new StopSim('crash');
    }
  }
}

// ---- Spec-style Promise built on our microtask queue (so every tick is visible) ----
const P_PEND = 0, P_FUL = 1, P_REJ = 2;

function resolvingFunctions(p) {
  let done = false;
  return {
    resolve: (x) => { if (done) return; done = true; resolveP(p, x); },
    reject: (e) => { if (done) return; done = true; rejectP(p, e); }
  };
}
function settle(p, state, v) {
  p._s = state; p._v = v;
  const rs = p._reactions; p._reactions = [];
  if (state === P_REJ && rs.length === 0 && !p._handled) S.pendingRej.push(p);
  for (const r of rs) queueReaction(r, state, v);
}
function resolveP(p, x) {
  if (x === p) return rejectP(p, new TypeError('Chaining cycle detected for promise #<Promise>'));
  if (x !== null && (typeof x === 'object' || typeof x === 'function')) {
    let then;
    try { then = x.then; } catch (e) { return rejectP(p, e); }
    if (typeof then === 'function') {
      queueMicro('resolve thenable (adopt another promise)', () => {
        const rf = resolvingFunctions(p);
        try { then.call(x, rf.resolve, rf.reject); } catch (e) { rf.reject(e); }
      });
      return;
    }
  }
  settle(p, P_FUL, x);
}
function rejectP(p, e) { settle(p, P_REJ, e); }

function queueReaction(r, state, v) {
  const handler = state === P_FUL ? r.onF : r.onR;
  let label;
  if (r.kind === 'await') label = 'await ▸ resume ' + r.name + '()';
  else if (typeof handler === 'function') label = '.' + r.kind + ' ▸ ' + fnLabel(handler);
  else label = '.' + r.kind + ' ▸ pass value along';
  queueMicro(label, () => {
    if (typeof handler !== 'function') {
      if (r.result) (state === P_FUL ? resolveP : rejectP)(r.result, v);
      return;
    }
    let out;
    try { out = handler(v); } catch (e) { if (e instanceof StopSim) throw e; if (r.result) rejectP(r.result, e); return; }
    if (r.result) resolveP(r.result, out);
  });
}
function performThen(p, onF, onR, result, kind, name) {
  const r = { onF, onR, result, kind, name };
  p._handled = true;
  if (p._s === P_PEND) p._reactions.push(r);
  else queueReaction(r, p._s, p._v);
}
function promiseResolve(v) {
  if (v instanceof VPromise) return v;
  const q = new VPromise(() => {});
  resolveP(q, v);
  return q;
}

class VPromise {
  constructor(executor) {
    if (typeof executor !== 'function') throw new TypeError('Promise resolver ' + executor + ' is not a function');
    this._s = P_PEND; this._v = undefined; this._reactions = []; this._handled = false;
    const rf = resolvingFunctions(this);
    try { executor(rf.resolve, rf.reject); } catch (e) { if (e instanceof StopSim) throw e; rf.reject(e); }
  }
  then(onF, onR) {
    const res = new VPromise(() => {});
    performThen(this, onF, onR, res, (typeof onF !== 'function' && typeof onR === 'function') ? 'catch' : 'then');
    return res;
  }
  catch(onR) {
    const res = new VPromise(() => {});
    performThen(this, undefined, onR, res, 'catch');
    return res;
  }
  finally(f) {
    if (typeof f !== 'function') return this.then(f, f);
    const res = new VPromise(() => {});
    const tf = Object.assign((v) => promiseResolve(f()).then(() => v), { });
    const cf = (e) => promiseResolve(f()).then(() => { throw e; });
    Object.defineProperty(tf, 'name', { value: fnLabel(f) });
    performThen(this, tf, cf, res, 'finally');
    return res;
  }
  static resolve(v) { return promiseResolve(v); }
  static reject(e) { const p = new VPromise(() => {}); rejectP(p, e); return p; }
  static withResolvers() {
    let resolve, reject;
    const promise = new VPromise((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
  }
  static all(it) {
    return new VPromise((resolve, reject) => {
      const items = Array.from(it), out = new Array(items.length); let left = items.length;
      if (!left) return resolve(out);
      items.forEach((x, i) => promiseResolve(x).then(v => { out[i] = v; if (--left === 0) resolve(out); }, reject));
    });
  }
  static allSettled(it) {
    return new VPromise((resolve) => {
      const items = Array.from(it), out = new Array(items.length); let left = items.length;
      if (!left) return resolve(out);
      items.forEach((x, i) => promiseResolve(x).then(
        v => { out[i] = { status: 'fulfilled', value: v }; if (--left === 0) resolve(out); },
        e => { out[i] = { status: 'rejected', reason: e }; if (--left === 0) resolve(out); }));
    });
  }
  static race(it) {
    return new VPromise((resolve, reject) => { for (const x of it) promiseResolve(x).then(resolve, reject); });
  }
  static any(it) {
    return new VPromise((resolve, reject) => {
      const items = Array.from(it), errs = new Array(items.length); let left = items.length;
      if (!left) return reject(new AggregateError([], 'All promises were rejected'));
      items.forEach((x, i) => promiseResolve(x).then(resolve, e => { errs[i] = e; if (--left === 0) reject(new AggregateError(errs, 'All promises were rejected')); }));
    });
  }
}
Object.defineProperty(VPromise.prototype, Symbol.toStringTag, { value: 'Promise' });

// async function runner: generator-based, one microtask tick per await like V8
function __async(name, line, genFn, thisArg, args) {
  const p = new VPromise(() => {});
  const gen = genFn.apply(thisArg, args);
  function step(method, arg, resumed) {
    const f = __enter(name, line, resumed ? 'resumed' : null);
    let r;
    try { r = gen[method](arg); }
    catch (e) { if (e instanceof StopSim) throw e; rejectP(p, e); __exit(f); return; }
    if (r.done) { resolveP(p, r.value); __exit(f); return; }
    let pr;
    try { pr = promiseResolve(r.value); } catch (e) { rejectP(p, e); __exit(f); return; }
    performThen(pr, (v) => step('next', v, true), (e) => step('throw', e, true), null, 'await', name);
    __exit(f);
  }
  step('next', undefined, false);
  return p;
}

// ---- Node-like APIs: timers, immediates, console, process, Date, Buffer, util, events ----
function inspect(v, depth, top) {
  depth = depth === undefined ? 2 : depth;
  const t = typeof v;
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (t === 'string') return top ? v : "'" + v.replace(/'/g, "\\'") + "'";
  if (t === 'number' || t === 'boolean') return String(v);
  if (t === 'bigint') return v + 'n';
  if (t === 'symbol') return v.toString();
  if (t === 'function') { const d = describeFn(v); return '[Function: ' + (d.name === '(anonymous)' ? '(anonymous)' : d.name) + ']'; }
  if (v instanceof VPromise) {
    return 'Promise { ' + (v._s === P_PEND ? '<pending>' : (v._s === P_REJ ? '<rejected> ' : '') + inspect(v._v, depth - 1)) + ' }';
  }
  if (v instanceof Error) return v.name + ': ' + v.message;
  if (v instanceof VBuffer) return '<Buffer ' + Array.from(v.slice(0, 50)).map(b => b.toString(16).padStart(2, '0')).join(' ') + (v.length > 50 ? ' ...' : '') + '>';
  if (v instanceof Date) return v.toISOString();
  if (depth < 0) return Array.isArray(v) ? '[Array]' : '[Object]';
  let parts, open, close;
  if (Array.isArray(v)) { parts = v.map(x => inspect(x, depth - 1)); open = '['; close = ']'; }
  else if (v instanceof Map) { parts = Array.from(v).map(([k, x]) => inspect(k, depth - 1) + ' => ' + inspect(x, depth - 1)); open = 'Map(' + v.size + ') {'; close = '}'; }
  else if (v instanceof Set) { parts = Array.from(v).map(x => inspect(x, depth - 1)); open = 'Set(' + v.size + ') {'; close = '}'; }
  else {
    parts = Object.keys(v).map(k => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : "'" + k + "'") + ': ' + inspect(v[k], depth - 1));
    const cn = v.constructor && v.constructor.name;
    open = (cn && cn !== 'Object' ? cn + ' ' : '') + '{'; close = '}';
  }
  if (!parts.length) return open + close;
  const one = open + ' ' + parts.join(', ') + ' ' + close;
  return one.length <= 72 ? one : open + '\n  ' + parts.join(',\n  ') + '\n' + close;
}
function format(args) {
  if (typeof args[0] === 'string' && /%[sdifjoO%]/.test(args[0])) {
    let i = 1;
    const s = args[0].replace(/%[sdifjoO%]/g, (m) => {
      if (m === '%%') return '%';
      if (i >= args.length) return m;
      const a = args[i++];
      return m === '%s' ? (typeof a === 'string' ? a : inspect(a)) : (m === '%d' || m === '%i') ? String(parseInt(a)) :
        m === '%f' ? String(parseFloat(a)) : m === '%j' ? JSON.stringify(a) : inspect(a);
    });
    return [s].concat(args.slice(i).map(a => inspect(a, 2, true))).join(' ');
  }
  return args.map(a => inspect(a, 2, true)).join(' ');
}
function writeOut(text, kind, label) {
  S.out.push({ text, kind });
  S.pseudo = label;
  snap(label + ' writes to the terminal. This is synchronous: the call stack waits until the text is printed.', { layers: ['api'], kind: 'log', fly: { from: 'stack', to: 'out', label: text } });
  S.pseudo = null;
}
const timersLeft = () => S.timers.some(t => t.ref);
const consoleObj = {
  log: (...a) => writeOut(format(a), 'log', 'console.log()'),
  info: (...a) => writeOut(format(a), 'log', 'console.info()'),
  debug: (...a) => writeOut(format(a), 'log', 'console.debug()'),
  warn: (...a) => writeOut(format(a), 'error', 'console.warn()'),
  error: (...a) => writeOut(format(a), 'error', 'console.error()'),
  time: (l) => { consoleObj._t = consoleObj._t || {}; consoleObj._t[l || 'default'] = S.now; },
  timeEnd: (l) => { const k = l || 'default'; const ms = S.now - ((consoleObj._t || {})[k] || 0); writeOut(k + ': ' + ms.toFixed(3) + 'ms', 'log', 'console.timeEnd()'); },
  table: (...a) => writeOut(format(a), 'log', 'console.table()'),
  assert: (c, ...a) => { if (!c) writeOut('Assertion failed' + (a.length ? ': ' + format(a) : ''), 'error', 'console.assert()'); }
};

// ---- timers ----
class Timeout {
  constructor(t) { this._t = t; }
  ref() { this._t.ref = true; return this; }
  unref() { this._t.ref = false; return this; }
  hasRef() { return this._t.ref; }
  refresh() { this._t.at = Math.floor(S.now) + this._t.delay; return this; }
  [Symbol.toPrimitive]() { return this._t.id; }
}
function addTimer(fn, delay, args, repeat, name) {
  if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function. Received ' + inspect(fn));
  delay = Number(delay);
  if (!(delay >= 1 && delay <= 2147483647)) delay = 1;
  delay = Math.trunc(delay);
  const t = { id: nid(), fn, args, delay, repeat, ref: true, at: Math.floor(S.now) + delay };
  t.label = name + '(' + delay + 'ms) ▸ ' + fnLabel(fn);
  t.handle = new Timeout(t);
  S.timers.push(t);
  snap(name + '(): Node registers a timer (' + delay + 'ms) in the timers heap. The callback waits there, not on the stack.',
    { fly: { from: 'stack', to: 'timers', label: t.label }, hi: t.id, layers: ['api', 'libuv'] });
  return t.handle;
}
function clearTimer(h) {
  const t = h && h._t ? h._t : S.timers.find(x => x.id === Number(h));
  if (!t) return;
  const i = S.timers.indexOf(t);
  if (i >= 0) { S.timers.splice(i, 1); snap('clearTimeout/clearInterval removes the timer from the heap', { layers: ['api'] }); }
}
const setTimeoutV = (fn, d, ...a) => addTimer(fn, d, a, false, 'setTimeout');
const setIntervalV = (fn, d, ...a) => addTimer(fn, d, a, true, 'setInterval');
function setImmediateV(fn, ...args) {
  if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function.');
  const item = { id: nid(), label: 'setImmediate ▸ ' + fnLabel(fn), fn, args };
  S.immQ.push(item);
  const h = { _i: item, ref() { return h; }, unref() { return h; }, hasRef() { return true; } };
  snap('setImmediate() puts the callback in the check queue. It runs in the check phase of this loop iteration.',
    { fly: { from: 'stack', to: 'imm', label: item.label }, hi: item.id, layers: ['api', 'libuv'] });
  return h;
}
function clearImmediateV(h) {
  const i = h && h._i ? S.immQ.indexOf(h._i) : -1;
  if (i >= 0) { S.immQ.splice(i, 1); snap('clearImmediate removes the callback from the check queue', { layers: ['api'] }); }
}

// ---- Date / performance (virtual clock; each read costs 1 virtual ms) ----
const EPOCH = 1767225600000; // 2026-01-01
function clockRead() { advance(1); return S.now; }
class VDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(EPOCH + Math.floor(clockRead())); }
  static now() { return EPOCH + Math.floor(clockRead()); }
}
const performanceV = { now: () => clockRead(), mark() {}, measure() {} };

// ---- Buffer (tiny) ----
class VBuffer extends Uint8Array {
  static from(x) {
    if (typeof x === 'string') return new VBuffer(new TextEncoder().encode(x));
    return new VBuffer(Array.from(x));
  }
  static alloc(n) { return new VBuffer(n); }
  static byteLength(s) { return new TextEncoder().encode(s).length; }
  static isBuffer(b) { return b instanceof VBuffer; }
  static concat(list) { return VBuffer.from(list.flatMap(b => Array.from(b))); }
  toString(enc) {
    if (enc === 'hex') return Array.from(this).map(b => b.toString(16).padStart(2, '0')).join('');
    if (enc === 'base64') return btoa(String.fromCharCode(...this));
    return new TextDecoder().decode(this);
  }
}

// ---- events ----
class EventEmitter {
  constructor() { this._ev = {}; }
  on(n, f) { (this._ev[n] = this._ev[n] || []).push(f); return this; }
  addListener(n, f) { return this.on(n, f); }
  prependListener(n, f) { (this._ev[n] = this._ev[n] || []).unshift(f); return this; }
  once(n, f) { const w = (...a) => { this.off(n, w); return f.apply(this, a); }; w.listener = f; return this.on(n, w); }
  off(n, f) { const l = this._ev[n]; if (l) { const i = l.findIndex(x => x === f || x.listener === f); if (i >= 0) l.splice(i, 1); } return this; }
  removeListener(n, f) { return this.off(n, f); }
  removeAllListeners(n) { if (n) delete this._ev[n]; else this._ev = {}; return this; }
  emit(n, ...a) {
    const l = (this._ev && this._ev[n]) ? this._ev[n].slice() : [];
    if (!l.length && n === 'error') throw a[0];
    l.forEach(f => f.apply(this, a));
    return l.length > 0;
  }
  listenerCount(n) { return ((this._ev && this._ev[n]) || []).length; }
}

// ---- util ----
function promisify(fn) {
  if (fn === setTimeoutV) return (ms, v) => new VPromise(r => setTimeoutV(() => r(v), ms));
  if (fn === setImmediateV) return (v) => new VPromise(r => setImmediateV(() => r(v)));
  return function (...args) {
    return new VPromise((res, rej) => fn.call(this, ...args, (e, v) => e ? rej(e) : res(v)));
  };
}
const utilMod = { promisify, inspect: (v) => inspect(v, 2, false), format: (...a) => format(a), types: { isPromise: (x) => x instanceof VPromise } };

// ---- libuv thread pool, OS events, fs / crypto / dns / net / process ----
function submitWork(op, label, dur, onDone) {
  const task = { id: nid(), op, label, dur, onDone };
  const idx = S.pool.workers.indexOf(null);
  S.reqs.push({ id: task.id, kind: 'pool', op, label, stage: idx >= 0 ? 2 : 1 });
  if (idx >= 0) {
    S.pool.workers[idx] = Object.assign({}, task, { start: S.now, end: S.now + dur });
    snap(op + ' cannot run in the event loop thread, so libuv hands it to a thread-pool worker (thread ' + (idx + 1) + ' of 4).',
      { fly: { from: 'stack', to: 'pool', label }, hi: task.id, layers: ['api', 'binding', 'libuv', 'pool'] });
  } else {
    S.pool.waiting.push(task);
    snap('All 4 thread-pool workers are busy, so this ' + op + ' waits in the thread-pool queue.',
      { fly: { from: 'stack', to: 'pool', label }, hi: task.id, layers: ['api', 'binding', 'libuv', 'pool'] });
  }
}
function scheduleOs(delay, label, fn) {
  const id = nid();
  S.reqs.push({ id, kind: 'os', op: 'socket', label, stage: 1 });
  S.osEvents.push({ id, at: S.now + delay, label, fn });
  S.osEvents.sort((a, b) => a.at - b.at);
}
function nextWake() {
  let t = Infinity;
  for (const w of S.pool.workers) if (w && w.end < t) t = w.end;
  for (const e of S.osEvents) if (e.at < t) t = e.at;
  return t;
}
// Move everything that finished by `upTo` into the poll queue.
function syncPool(upTo) {
  let any = false;
  for (;;) {
    let wi = -1;
    S.pool.workers.forEach((w, i) => { if (w && w.end <= upTo && (wi < 0 || w.end < S.pool.workers[wi].end)) wi = i; });
    const oe = S.osEvents[0] && S.osEvents[0].at <= upTo ? S.osEvents[0] : null;
    if (wi < 0 && !oe) break;
    if (oe && (wi < 0 || oe.at <= S.pool.workers[wi].end)) {
      S.osEvents.shift(); setReq(oe.id, 2);
      S.pollQ.push({ id: oe.id, label: oe.label, fn: oe.fn, args: [] });
      snap('The OS reports a ready event (epoll / kqueue / IOCP). Its callback joins the poll queue.', { fly: { from: 'os', to: 'poll', label: oe.label }, hi: oe.id, layers: ['libuv', 'os'] });
    } else {
      const w = S.pool.workers[wi];
      S.pool.workers[wi] = null; setReq(w.id, 3);
      S.pollQ.push({ id: w.id, label: 'done ▸ ' + w.label, fn: w.onDone, args: [] });
      const nx = S.pool.waiting.shift();
      if (nx) { S.pool.workers[wi] = Object.assign({}, nx, { start: w.end, end: w.end + nx.dur }); setReq(nx.id, 2); }
      snap('Worker finished ' + w.op + '. The result callback joins the poll queue; it runs on the main thread when the loop reaches the poll phase.',
        { fly: { from: 'pool', to: 'poll', label: w.label }, hi: w.id, layers: ['pool', 'libuv'] });
    }
    any = true;
  }
  return any;
}

// ---- virtual file system ----
function initFs() {
  S.fs = new Map([
    ['data.txt', 'Hello from data.txt'],
    ['config.json', '{"name":"demo","port":3000}'],
    ['notes.md', '# Notes\nEvent loops are fun.']
  ]);
}
const normPath = (p) => String(p).replace(/^\.\//, '').replace(/^\/app\//, '');
function fsErr(code, syscall, p) {
  const msgs = { ENOENT: 'no such file or directory' };
  const e = new Error(code + ': ' + msgs[code] + ", " + syscall + " '" + p + "'");
  e.code = code; e.syscall = syscall; e.path = p;
  return e;
}
function readData(p, enc) {
  const k = normPath(p);
  if (!S.fs.has(k)) throw fsErr('ENOENT', 'open', p);
  const s = S.fs.get(k);
  return (enc && (typeof enc === 'string' || enc.encoding)) ? s : VBuffer.from(s);
}
const fsOps = {
  readFile: (p, o) => ({ dur: 8 + Math.round((S.fs.get(normPath(p)) || '').length / 40), run: () => readData(p, o) }),
  writeFile: (p, d) => ({ dur: 10, run: () => { S.fs.set(normPath(p), String(d)); } }),
  appendFile: (p, d) => ({ dur: 10, run: () => { S.fs.set(normPath(p), (S.fs.get(normPath(p)) || '') + String(d)); } }),
  stat: (p) => ({ dur: 3, run: () => { const k = normPath(p); if (!S.fs.has(k)) throw fsErr('ENOENT', 'stat', p); return { size: S.fs.get(k).length, isFile: () => true, isDirectory: () => false }; } }),
  readdir: () => ({ dur: 4, run: () => Array.from(S.fs.keys()).sort() }),
  access: (p) => ({ dur: 2, run: () => { if (!S.fs.has(normPath(p))) throw fsErr('ENOENT', 'access', p); } }),
  unlink: (p) => ({ dur: 3, run: () => { if (!S.fs.delete(normPath(p))) throw fsErr('ENOENT', 'unlink', p); } })
};
function fsAsync(name, args, cb) {
  const op = fsOps[name](...args);
  const detail = typeof args[0] === 'string' ? "'" + args[0] + "'" : '';
  submitWork('fs.' + name, 'fs.' + name + '(' + detail + ')', op.dur, () => {
    let err = null, res;
    try { res = op.run(); } catch (e) { err = e; }
    return cb(err, res);
  });
}
const fsMod = { promises: {} };
Object.keys(fsOps).forEach((name) => {
  fsMod[name] = (...args) => {
    const cb = args.pop();
    if (typeof cb !== 'function') throw new TypeError('The "cb" argument must be of type function. Received ' + inspect(cb));
    fsAsync(name, args, cb);
  };
  fsMod.promises[name] = (...args) => new VPromise((res, rej) => fsAsync(name, args, (e, v) => e ? rej(e) : res(v)));
  fsMod[name + 'Sync'] = (...args) => {
    const op = fsOps[name](...args);
    advance(2);
    snap('fs.' + name + 'Sync() runs on the main thread and blocks everything else until it returns.', { layers: ['api', 'binding'] });
    return op.run();
  };
});
fsMod.existsSync = (p) => S.fs.has(normPath(p));
fsMod.exists = undefined;

// ---- crypto / dns ----
const cryptoMod = {
  pbkdf2(pw, salt, it, len, dig, cb) {
    submitWork('crypto.pbkdf2', 'crypto.pbkdf2()', 80, () => cb(null, VBuffer.from(Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255))));
  },
  pbkdf2Sync(pw, salt, it, len) {
    advance(80); snap('crypto.pbkdf2Sync() blocks the main thread for the whole computation.', { layers: ['api', 'binding'] });
    return VBuffer.from(Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255));
  },
  randomBytes(n, cb) {
    const b = VBuffer.from(Array.from({ length: n }, (_, i) => (i * 53 + 7) & 255));
    if (typeof cb !== 'function') return b;
    submitWork('crypto.randomBytes', 'crypto.randomBytes(' + n + ')', 4, () => cb(null, b));
  },
  randomUUID: () => '3b241101-e2bb-4255-8caf-4136c566a962'
};
cryptoMod.promises = { pbkdf2: (...a) => new VPromise((res, rej) => cryptoMod.pbkdf2(...a, (e, v) => e ? rej(e) : res(v))) };
const dnsMod = {
  lookup(host, o, cb) {
    if (typeof o === 'function') cb = o;
    submitWork('dns.lookup', 'dns.lookup(' + host + ')', 30, () => cb(null, '93.184.216.34', 4));
  }
};
dnsMod.promises = { lookup: (h) => new VPromise((res) => dnsMod.lookup(h, (e, address, family) => res({ address, family }))) };

// ---- net (tiny model of sockets: epoll/kqueue/IOCP + close callbacks) ----
class Socket extends EventEmitter {
  constructor(name) { super(); this._name = name || 'socket'; }
  write() { return true; }
  end() { return this; }
  destroy() {
    const item = { id: nid(), label: 'close ▸ ' + this._name + '.on("close")', fn: () => this.emit('close', false), args: [] };
    S.closeQ.push(item);
    snap('socket.destroy() closes the handle. Its "close" event is emitted later, in the close callbacks phase.',
      { fly: { from: 'stack', to: 'close', label: item.label }, hi: item.id, layers: ['api', 'binding', 'libuv'] });
    return this;
  }
}
class Server extends EventEmitter {
  listen(port, cb) {
    this._h = { id: nid(), label: 'TCP server :' + port };
    S.os.push(this._h);
    snap('server.listen(): the listening socket is registered with the OS poller (epoll / kqueue / IOCP). It keeps the loop alive.',
      { fly: { from: 'stack', to: 'os', label: this._h.label }, hi: this._h.id, layers: ['api', 'binding', 'libuv', 'os'] });
    if (typeof cb === 'function') this.once('listening', cb);
    nextTick(() => this.emit('listening'));
    return this;
  }
  close(cb) {
    if (this._h) { const i = S.os.indexOf(this._h); if (i >= 0) S.os.splice(i, 1); this._h = null; }
    if (typeof cb === 'function') this.once('close', cb);
    snap('server.close() stops listening; the handle leaves the OS poller.', { layers: ['api', 'libuv', 'os'] });
    nextTick(() => this.emit('close'));
    return this;
  }
  // Teaching helper (not a real Node API): pretend a client connects after `ms` and sends `msg`.
  simulateClient(ms, msg) {
    const sock = new Socket('client');
    scheduleOs(ms, 'epoll: new connection', () => this.emit('connection', sock));
    scheduleOs(ms + 1, 'epoll: socket data', () => sock.emit('data', VBuffer.from(String(msg === undefined ? 'hello' : msg))));
    return sock;
  }
}
const netMod = { createServer: (l) => { const s = new Server(); if (l) s.on('connection', l); return s; }, Socket, Server };

// ---- process ----
function makeProcess() {
  const proc = new EventEmitter();
  Object.assign(proc, {
    nextTick, argv: ['/usr/bin/node', '/app/script.js'], env: { NODE_ENV: 'development' }, platform: 'linux',
    pid: 4242, version: 'v22.0.0', versions: { node: '22.0.0', v8: '12.4', uv: '1.48.0' }, exitCode: undefined,
    cwd: () => '/app', uptime: () => S.now / 1000,
    memoryUsage: () => ({ rss: 30e6, heapTotal: 6e6, heapUsed: 4e6 }),
    hrtime: Object.assign(() => { const t = clockRead(); return [Math.floor(t / 1000), Math.floor((t % 1000) * 1e6)]; }, { bigint: () => BigInt(Math.round(clockRead() * 1e6)) }),
    stdout: { write: (s) => { writeOut(String(s).replace(/\n$/, ''), 'log', 'process.stdout.write()'); return true; }, isTTY: false },
    stderr: { write: (s) => { writeOut(String(s).replace(/\n$/, ''), 'error', 'process.stderr.write()'); return true; } },
    exit: (code) => { S.exitCode = code === undefined ? (proc.exitCode || 0) : code; snap('process.exit() stops the process immediately. Pending timers and I/O are abandoned.', { kind: 'exit' }); S.exiting = true; throw new StopSim('exit'); }
  });
  return proc;
}

// ---- The event loop (libuv >= 1.45 / Node 20+ iteration order) and the run() entry point ----
function loopAlive() {
  return S.timers.some(t => t.ref) || S.immQ.length > 0 || S.pollQ.length > 0 || S.pendingQ.length > 0 ||
    S.closeQ.length > 0 || S.pool.workers.some(Boolean) || S.pool.waiting.length > 0 ||
    S.os.length > 0 || S.osEvents.length > 0;
}
const nowInt = () => Math.floor(S.now);
function setPhase(p, desc, layers) {
  S.phase = p;
  snap(desc, { kind: 'phase', layers: layers || ['libuv'] });
}
function runQueue(q, n, kindDesc, from, where) {
  while (n-- > 0 && q.length) {
    const item = q.shift();
    setReq(item.id, from === 'poll' && S.reqs.some(r => r.id === item.id && r.kind === 'os') ? 3 : 4);
    snap(kindDesc + ': take "' + item.label + '" and run it on the call stack', { fly: { from, to: 'stack', label: item.label }, kind: 'deq' });
    invoke(item.fn, undefined, item.args || [], where);
    processTicks();
    dropReq(item.id);
  }
}

function runDueTimers() {
  for (;;) {
    const due = S.timers.filter(t => t.at <= nowInt()).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) break;
    if (!due.repeat) S.timers.splice(S.timers.indexOf(due), 1);
    snap('Timers phase: "' + due.label + '" is due. Take it from the timers heap and run it on the call stack', { fly: { from: 'timers', to: 'stack', label: due.label }, kind: 'deq' });
    invoke(due.fn, due.handle, due.args, 'timer callback');
    if (due.repeat && S.timers.includes(due)) due.at = nowInt() + due.delay;
    processTicks();
  }
}

function runLoop() {
  while (loopAlive()) {
    S.iter++;
    // 1. pending callbacks
    setPhase('pending', 'Loop iteration #' + S.iter + ' begins. PENDING CALLBACKS phase: I/O callbacks deferred from the previous iteration run here.');
    runQueue(S.pendingQ, S.pendingQ.length, 'Pending phase', 'pending', 'pending callback');
    // 2. idle / prepare
    setPhase('idle', 'IDLE / PREPARE phase: used internally by libuv. Nothing from your code runs here.');
    // 3. poll
    setPhase('poll', 'POLL phase: collect finished I/O (thread-pool results, sockets) and run their callbacks. Node may sleep here.');
    syncPool(S.now);
    const noBlock = S.immQ.length > 0 || S.closeQ.length > 0;
    if (!S.pollQ.length && !noBlock) {
      const timerAt = S.timers.length ? Math.min(...S.timers.map(t => t.at)) : Infinity;
      const wake = Math.min(timerAt, nextWake());
      if (wake === Infinity) {
        if (S.os.length) {
          snap('Poll phase: only a listening socket is left. A real server would sleep here forever, waiting for connections, so the simulation stops.', { kind: 'done' });
          S.reason = 'waiting';
          return;
        }
      } else if (wake > S.now) {
        const dur = Math.round(wake - S.now);
        snap('Poll queue is empty and nothing is ready, so the loop blocks here for ' + dur + 'ms until the next timer or I/O completion. This is why Node uses almost no CPU while idle.', { kind: 'wait' });
        S.now = wake;
        syncPool(S.now);
      }
    }
    runQueue(S.pollQ, S.pollQ.length, 'Poll phase', 'poll', 'I/O callback');
    // 4. check
    setPhase('check', 'CHECK phase: setImmediate() callbacks run here, right after poll.');
    runQueue(S.immQ, S.immQ.length, 'Check phase', 'imm', 'setImmediate callback');
    // 5. close callbacks
    setPhase('close', 'CLOSE CALLBACKS phase: handles closed abruptly (like socket.destroy()) emit their "close" events here.');
    runQueue(S.closeQ, S.closeQ.length, 'Close phase', 'close', 'close callback');
    // 6. timers (libuv >= 1.45 runs timers at the end of the iteration)
    setPhase('timers', 'TIMERS phase: run every setTimeout/setInterval whose time has come.');
    runDueTimers();
    if (!S.timers.length) snap('Timers phase: no timers left.', { kind: 'info' });
    else if (!S.timers.some(t => t.at <= nowInt())) snap('Timers phase done: the remaining timers are not due yet.', { kind: 'info' });
    if (!loopAlive()) {
      // beforeExit
      const p = S.proc;
      if (p.listenerCount('beforeExit')) {
        S.phase = 'exit';
        snap("The loop has nothing left to do. Node emits 'beforeExit', which may schedule more work.", { kind: 'info' });
        invoke(() => p.emit('beforeExit', S.exitCode || 0), undefined, [], 'beforeExit');
        processTicks();
        S.proc.removeAllListeners('beforeExit');
      }
    }
  }
}

const REQ = {
  fs: fsMod, util: utilMod, events: Object.assign(EventEmitter, { EventEmitter }), crypto: cryptoMod, dns: dnsMod, net: netMod
};
function makeRequire(proc) {
  const timersP = { setTimeout: promisify(setTimeoutV), setImmediate: promisify(setImmediateV) };
  return function require(name) {
    name = String(name).replace(/^node:/, '');
    if (REQ[name]) return REQ[name];
    if (name === 'fs/promises') return fsMod.promises;
    if (name === 'dns/promises') return dnsMod.promises;
    if (name === 'crypto/promises') return cryptoMod.promises;
    if (name === 'timers/promises') return timersP;
    if (name === 'timers') return { setTimeout: setTimeoutV, setInterval: setIntervalV, setImmediate: setImmediateV, clearTimeout: clearTimer, clearInterval: clearTimer, clearImmediate: clearImmediateV };
    if (name === 'process') return proc;
    if (name === 'perf_hooks') return { performance: performanceV };
    const e = new Error("Cannot find module '" + name + "'"); e.code = 'MODULE_NOT_FOUND'; throw e;
  };
}

function run(code, opts) {
  opts = opts || {};
  newState(); initFs();
  S.osEvents = [];
  ORIG_LINES = code.split('\n');
  const result = { steps: null, out: null, reason: 'done', exitCode: 0, error: null };
  let inst;
  try { inst = instrument(code); }
  catch (e) { result.error = { message: e.message, line: e.loc ? e.loc.line : null }; result.steps = []; result.out = []; result.reason = 'syntax'; return result; }
  const proc = makeProcess(); S.proc = proc;
  const shims = {
    setTimeout: setTimeoutV, clearTimeout: clearTimer, setInterval: setIntervalV, clearInterval: clearTimer,
    setImmediate: setImmediateV, clearImmediate: clearImmediateV,
    queueMicrotask: (fn) => queueMicro('queueMicrotask ▸ ' + fnLabel(fn), fn),
    Promise: VPromise, process: proc, console: consoleObj, Buffer: VBuffer, Date: VDate, performance: performanceV
  };
  const globalObj = Object.assign({}, shims);
  const module_ = { exports: {} };
  const names = ['require', 'module', 'exports', '__filename', '__dirname', 'global', 'globalThis']
    .concat(Object.keys(shims), ['__enter', '__exit', '__async', '__l', '__loop']);
  const vals = [makeRequire(proc), module_, module_.exports, '/app/script.js', '/app', globalObj, globalObj]
    .concat(Object.values(shims), [__enter, __exit, __async, __l, __loop]);
  try {
    const main = { id: nid(), name: 'Global Execution Context (main script)', line: 1, cur: 1, gec: true };
    S.stack.push(main);
    S.phase = 'main';
    snap('Node.js starts, loads your file as a CommonJS module and runs it top to bottom on the Global Execution Context. All of it is synchronous.', { layers: ['v8', 'api'] });
    const fn = new Function(...names, inst.code);
    try { fn.apply(module_.exports, vals); }
    catch (e) { if (e instanceof StopSim) throw e; fatal(e, 'main script'); }
    S.stack.length = 0; S.line = 0;
    snap('Main script finished. The call stack is empty. Before the event loop starts, Node drains the nextTick queue, then the promise microtask queue.', { layers: ['v8'] });
    processTicks();
    advance(opts.mainCost || 0);
    snap('Microtasks are done. The event loop now starts.', { kind: 'phase', layers: ['libuv'] });
    if (S.timers.some(t => t.at <= nowInt())) {
      setPhase('timers', 'Before its first iteration libuv runs due timers once (a backward-compatibility step). The main script took long enough that a timer is already due.');
      runDueTimers();
    }
    runLoop();
    if (S.reason !== 'waiting') {
      S.phase = 'exit';
      if (proc.listenerCount('exit')) {
        snap("Loop is empty. Node emits 'exit'; handlers run synchronously.", { kind: 'info' });
        invoke(() => proc.emit('exit', S.exitCode || 0), undefined, [], 'exit handler');
      }
      snap('Nothing is left to wait for, so the event loop ends and the process exits with code ' + (S.exitCode || 0) + '.', { kind: 'done' });
    }
  } catch (e) {
    if (!(e instanceof StopSim)) throw e;
    S.reason = S.reason || e.message;
  }
  result.steps = S.steps; result.out = S.out; result.reason = S.reason || 'done'; result.exitCode = S.exitCode;
  return result;
}

window.Sim = { run, instrument };
const EXAMPLES = [
{ id: 'mix', title: '1. Everything at once (start here)', code: String.raw`// Predict the output order before you press Run.
// (6 and 7 can swap: see "Startup speed" in the panel below.)
console.log('1. script start');

setTimeout(() => console.log('6/7. setTimeout 0'), 0);

setImmediate(() => console.log('7/6. setImmediate'));

process.nextTick(() => console.log('3. process.nextTick'));

Promise.resolve().then(() => console.log('4. promise .then'));

queueMicrotask(() => console.log('5. queueMicrotask'));

console.log('2. script end');
` },
{ id: 'fs', title: '2. fs.readFile and fs.promises', code: String.raw`const fs = require('fs');
const fsp = require('fs/promises');

console.log('script start');

// Callback style: the file is read by a thread-pool worker,
// then the callback waits in the poll queue.
fs.readFile('data.txt', 'utf8', (err, text) => {
  console.log('readFile callback:', text);
  process.nextTick(() => console.log('nextTick inside I/O callback'));
  setTimeout(() => console.log('timeout inside I/O callback'), 0);
  setImmediate(() => console.log('immediate inside I/O callback'));
});

// Promise style: await pauses main(), the promise resolves in the poll phase.
async function main() {
  const text = await fsp.readFile('config.json', 'utf8');
  console.log('fs.promises result:', text);
}
main();

setTimeout(() => console.log('timer 5ms'), 5);
console.log('script end');
` },
{ id: 'async', title: '3. async / await under the hood', code: String.raw`async function a() {
  console.log('a: start');
  await b();               // b() runs now, the rest of a() becomes a microtask
  console.log('a: after await');
}

async function b() {
  console.log('b: running');
}

console.log('script start');
a();

new Promise((resolve) => {
  console.log('promise executor (runs synchronously)');
  resolve();
}).then(() => console.log('then 1'))
  .then(() => console.log('then 2'));

console.log('script end');
` },
{ id: 'micro', title: '4. nextTick vs microtasks vs timers', code: String.raw`setTimeout(() => {
  console.log('timeout A');
  Promise.resolve().then(() => console.log('promise inside timeout A'));
  process.nextTick(() => console.log('nextTick inside timeout A'));
}, 0);

setTimeout(() => console.log('timeout B'), 0);

Promise.resolve().then(() => {
  console.log('promise 1');
  process.nextTick(() => console.log('nextTick scheduled by a promise'));
}).then(() => console.log('promise 2'));

process.nextTick(() => {
  console.log('nextTick 1');
  Promise.resolve().then(() => console.log('promise scheduled by a nextTick'));
});

console.log('sync');
` },
{ id: 'pool', title: '5. Thread pool: 6 reads and a hash', code: String.raw`const fs = require('fs');
const crypto = require('crypto');

// libuv has 4 worker threads by default.
// The 5th and 6th job must wait for a free thread.
for (let i = 1; i <= 6; i++) {
  fs.readFile('data.txt', () => console.log('readFile #' + i + ' done'));
}

crypto.pbkdf2('password', 'salt', 100000, 16, 'sha512', () => {
  console.log('pbkdf2 done');
});

setTimeout(() => console.log('timer 20ms'), 20);
console.log('all jobs submitted');
` },
{ id: 'timers', title: '6. Timers, intervals and immediates', code: String.raw`let ticks = 0;

const id = setInterval(() => {
  ticks++;
  console.log('interval tick', ticks);
  if (ticks === 3) clearInterval(id);
}, 10);

setTimeout(() => console.log('timeout 25ms'), 25);
setTimeout(() => console.log('timeout 5ms'), 5);

setImmediate(() => {
  console.log('immediate 1');
  // scheduled during the check phase: runs in the NEXT iteration
  setImmediate(() => console.log('immediate (nested)'));
});

setImmediate(() => console.log('immediate 2'));
` },
{ id: 'block', title: '7. Blocking the event loop', code: String.raw`// Date.now() uses the simulator's virtual clock (each call costs 1ms),
// so this busy loop blocks the main thread for about 50ms.
setTimeout(() => console.log('timeout 10ms (late!)'), 10);

setImmediate(() => console.log('immediate'));

const start = Date.now();
while (Date.now() - start < 50) {
  // nothing else can run while this loop spins
}
console.log('blocking loop finished after', Date.now() - start, 'ms');
` },
{ id: 'close', title: '8. Sockets and the close phase', code: String.raw`const net = require('net');

const server = net.createServer((socket) => {
  console.log('client connected');
  socket.on('data', (chunk) => {
    console.log('got data:', chunk.toString());
    socket.destroy();          // "close" fires in the close callbacks phase
  });
  socket.on('close', () => {
    console.log('socket closed');
    server.close(() => console.log('server closed'));
  });
});

server.listen(3000, () => {
  console.log('listening on :3000');
  // Teaching helper (not real Node): a fake client connects after 20ms.
  server.simulateClient(20, 'hello');
});
` },
{ id: 'chain', title: '9. Two async functions interleaving', code: String.raw`async function worker(name, steps) {
  for (let i = 1; i <= steps; i++) {
    await null;                      // yields to the microtask queue
    console.log(name, 'step', i);
  }
  return name + ' finished';
}

worker('A', 3).then(console.log);
worker('B', 2).then(console.log);

process.nextTick(() => console.log('nextTick runs before both'));
console.log('main finished');
` }
];

// ---------- helpers & static definitions ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const PHASES = [
  { k: 'pending', t: 'Pending callbacks', s: 'deferred I/O callbacks', c: '--pending', q: 'pending' },
  { k: 'idle', t: 'Idle, prepare', s: 'internal to libuv', c: '--close', q: null },
  { k: 'poll', t: 'Poll', s: 'finished I/O, may sleep', c: '--poll', q: 'poll' },
  { k: 'check', t: 'Check', s: 'setImmediate callbacks', c: '--check', q: 'imm' },
  { k: 'close', t: 'Close callbacks', s: "'close' events", c: '--close', q: 'close' },
  { k: 'timers', t: 'Timers', s: 'setTimeout, setInterval', c: '--timers', q: 'timers' }
];
const LAYERS = [
  { k: 'js', t: 'Your JavaScript', s: 'the code you wrote', c: '--stack' },
  { k: 'api', t: 'Node.js core API', s: 'fs, timers, net, process', c: '--tick' },
  { k: 'binding', t: 'C++ bindings', s: 'bridge JS to libuv', c: '--micro' },
  { k: 'v8', t: 'V8 engine', s: 'call stack and microtasks', c: '--stack' },
  { k: 'libuv', t: 'libuv', s: 'event loop and queues', c: '--poll' },
  { k: 'pool', t: 'Thread pool', s: '4 workers, blocking work', c: '--pool' },
  { k: 'os', t: 'OS kernel', s: 'epoll, kqueue, IOCP', c: '--os' }
];
const FLY_COLOR = { stack: '--stack', tick: '--tick', micro: '--micro', timers: '--timers', imm: '--check', poll: '--poll', close: '--close', pending: '--pending', pool: '--pool', os: '--os' };
const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];

// ---------- editor ----------
const ta = $('code'), hl = $('hl'), gutter = $('gutter');
const KW = 'const|let|var|function|async|await|return|if|else|for|while|do|new|class|extends|try|catch|finally|throw|of|in|typeof|break|continue|switch|case|default|true|false|null|undefined|this|static';
const TOK = new RegExp('(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|(\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*"|`(?:\\\\.|[^`\\\\])*`)|\\b(\\d+(?:\\.\\d+)?)\\b|\\b(' + KW + ')\\b|\\b([A-Za-z_$][\\w$]*)(?=\\()', 'g');
function highlightLines(code) {
  const lines = [''];
  const push = (cls, text) => {
    text.split('\n').forEach((piece, i) => {
      if (i > 0) lines.push('');
      if (piece) lines[lines.length - 1] += cls ? '<span class="' + cls + '">' + esc(piece) + '</span>' : esc(piece);
    });
  };
  let last = 0, m;
  TOK.lastIndex = 0;
  while ((m = TOK.exec(code))) {
    if (m.index > last) push('', code.slice(last, m.index));
    push(m[1] ? 'tk-c' : m[2] ? 'tk-s' : m[3] ? 'tk-n' : m[4] ? 'tk-k' : 'tk-f', m[0]);
    last = m.index + m[0].length;
  }
  if (last < code.length) push('', code.slice(last));
  return lines;
}
let curLine = 0, curLabel = '', hoverLine = 0;
const runbar = $('runbar'), hoverbar = $('hoverbar');
function barTop(n) { return 10 + (n - 1) * 20 - ta.scrollTop; }
function positionBars() {
  runbar.style.top = barTop(curLine || 1) + 'px';
  runbar.style.opacity = curLine ? 1 : 0;
  hoverbar.style.top = barTop(hoverLine || 1) + 'px';
  hoverbar.style.opacity = hoverLine ? 1 : 0;
}
function paintEditor() {
  const lines = highlightLines(ta.value);
  hl.innerHTML = lines.map((h) => '<div>' + (h || ' ') + '</div>').join('');
  gutter.innerHTML = lines.map((_, i) => '<div' + (i + 1 === curLine ? ' class="on"' : '') + '>' + (i + 1 === curLine ? '▶' : i + 1) + '</div>').join('');
  syncScroll();
}
function syncScroll() {
  hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; gutter.scrollTop = ta.scrollTop;
  positionBars();
}
function setLine(n, label) {
  const tag = $('runtag');
  if (label !== undefined) tag.textContent = label ? 'running: ' + label : '';
  if (n === curLine) { positionBars(); return; }
  curLine = n;
  [...gutter.children].forEach((d, i) => { d.classList.toggle('on', i + 1 === n); d.textContent = i + 1 === n ? '▶' : i + 1; });
  if (n > 0) {
    const y = (n - 1) * 20, vis = ta.clientHeight;
    if (y < ta.scrollTop || y > ta.scrollTop + vis - 40) { ta.scrollTop = Math.max(0, y - vis / 2); syncScroll(); }
  }
  positionBars();
}
function setHover(n) { hoverLine = n; positionBars(); }
ta.addEventListener('scroll', syncScroll);
ta.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = ta.selectionStart;
    ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(ta.selectionEnd);
    ta.selectionStart = ta.selectionEnd = s + 2;
    ta.dispatchEvent(new Event('input'));
  }
});


// ---------- tooltips ----------
const tipEl = $('tip');
function tipHtml(t) {
  const parts = t.replace(/\\n/g, '\n').split('\n');
  const code = parts.find(x => x.startsWith('Code: '));
  const body = parts.slice(1).filter(x => !x.startsWith('Code: ')).map(esc).join('<br>');
  return '<b>' + esc(parts[0]) + '</b>' + body + (code ? '<code>' + esc(code.slice(6)) + '</code>' : '');
}
function placeTip(e) {
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  let x = e.clientX + 14, y = e.clientY + 18;
  if (x + w > innerWidth - 8) x = e.clientX - w - 14;
  if (y + h > innerHeight - 8) y = e.clientY - h - 14;
  tipEl.style.left = Math.max(8, x) + 'px'; tipEl.style.top = Math.max(8, y) + 'px';
}
let tipTarget = null;
document.addEventListener('mouseover', (e) => {
  const el = e.target.closest ? e.target.closest('[data-tip]') : null;
  if (el === tipTarget) return;
  tipTarget = el;
  if (!el) { tipEl.classList.remove('on'); setHover(0); return; }
  tipEl.innerHTML = tipHtml(el.dataset.tip);
  tipEl.classList.add('on');
  placeTip(e);
  setHover(el.dataset.line ? +el.dataset.line : 0);
});
document.addEventListener('mousemove', (e) => { if (tipTarget) placeTip(e); });
document.addEventListener('mouseleave', () => { tipEl.classList.remove('on'); tipTarget = null; setHover(0); });

const PHASE_TIPS = {
  pending: "Pending callbacks phase\nRuns I/O callbacks that libuv deferred to this iteration. Rare in everyday code.",
  idle: 'Idle, prepare\nInternal libuv work. None of your callbacks run here.',
  poll: 'Poll phase\nTakes finished I/O (file reads, sockets) and runs their callbacks. If nothing is ready and no setImmediate is waiting, the loop sleeps here until a timer is due or I/O finishes.',
  check: 'Check phase\nRuns setImmediate callbacks, right after the poll phase.',
  close: 'Close callbacks phase\nRuns "close" handlers, for example after socket.destroy().',
  timers: 'Timers phase\nRuns setTimeout and setInterval callbacks whose time has come. In Node 20+ this phase is at the end of each lap.'
};
const LAYER_TIPS = {
  js: 'Your JavaScript\nThe code you wrote. It runs on a single thread.',
  api: 'Node.js core API\nModules such as fs, net, timers and process. Mostly written in JavaScript inside Node.',
  binding: 'C++ bindings\nGlue that lets Node call into C++, V8 and libuv.',
  v8: 'V8 engine\nGoogle\'s JavaScript engine. It runs your code, owns the call stack and runs the promise microtask queue.',
  libuv: 'libuv\nThe C library behind the event loop. It manages timers, the poll phase, the thread pool and OS-level I/O.',
  pool: 'Thread pool\n4 background threads for file system, DNS and crypto work.',
  os: 'OS kernel\nHandles network sockets with epoll (Linux), kqueue (macOS) or IOCP (Windows).'
};
const CHIP_TIPS = {
  tick: ['process.nextTick callback', 'Waiting in the nextTick queue. It runs as soon as the call stack is empty, before promise callbacks.'],
  micro: ['Promise microtask', 'Waiting in the microtask queue. It runs after the nextTick queue is empty and before the event loop moves on.'],
  timers: ['Timer', 'Created by setTimeout or setInterval. It waits in the timers heap, sorted by due time, and runs in the timers phase.'],
  imm: ['setImmediate callback', 'Waiting in the check queue. It runs in the check phase, right after poll.'],
  poll: ['Finished I/O', 'A thread-pool job or socket event is done. Its callback runs in the poll phase, on the main thread.'],
  close: ['Close callback', 'Runs in the close callbacks phase.'],
  pending: ['Pending callback', 'Runs in the pending callbacks phase.'],
  wait: ['Waiting job', 'All 4 thread-pool threads are busy, so this job waits for one to become free.'],
  os: ['Open socket', 'Watched by the OS poller. An open socket keeps the process alive.']
};

// ---------- keyed DOM reconcile (smooth enter / leave) ----------
function reconcile(box, items, animate, emptyText) {
  const want = new Set(items.map(i => String(i.id)));
  [...box.children].forEach((el) => {
    if (!el.dataset.id || el.dataset.leaving) return;
    if (!want.has(el.dataset.id)) {
      if (animate) { el.dataset.leaving = '1'; el.classList.add('leaving'); setTimeout(() => el.remove(), 380); }
      else el.remove();
    }
  });
  let prev = null;
  items.forEach((it) => {
    let el = [...box.children].find(c => c.dataset.id === String(it.id) && !c.dataset.leaving);
    if (!el) {
      el = document.createElement('div');
      el.dataset.id = it.id;
      el.className = it.cls + (animate ? ' enter' : '');
      el.style.setProperty('--c', it.c.charAt(0) === '#' ? it.c : 'var(' + it.c + ')');
    }
    if (el._h !== it.html) { el.innerHTML = it.html; el._h = it.html; }
    el.dataset.tip = it.tip || '';
    if (!it.tip) delete el.dataset.tip;
    if (it.line) el.dataset.line = it.line; else delete el.dataset.line;
    el.classList.toggle('next', !!it.next); el.classList.toggle('top', !!it.top);
    let a = prev ? prev.nextSibling : box.firstChild;
    while (a && a.dataset && a.dataset.leaving) a = a.nextSibling;
    if (a !== el) box.insertBefore(el, a);
    prev = el;
  });
  const note = [...box.children].find(c => c.classList.contains('empty-note'));
  if (!items.length && !note) { const n = document.createElement('span'); n.className = 'empty-note'; n.textContent = emptyText || 'empty'; box.appendChild(n); }
  if (items.length && note) note.remove();
}
function chipItems(list, kind, color, extraFn, firstNext) {
  const tt = CHIP_TIPS[kind];
  return list.map((it, i) => {
    const m = /^(.*?)(?: · L(\d+))?$/.exec(it.label);
    const line = m[2] ? +m[2] : 0;
    const src = line ? (ta.value.split('\n')[line - 1] || '').trim() : '';
    const extra = extraFn ? extraFn(it) : '';
    return {
      id: it.id, c: color, cls: 'chip', line, next: firstNext && i === 0,
      html: esc(m[1]) + (line ? '<small>defined on line ' + line + '</small>' : '') + (extra ? '<small>' + esc(extra) + '</small>' : ''),
      tip: tt[0] + '\n' + tt[1] + (extra ? '\n' + extra : '') + (src ? '\nCode: ' + src + '  (line ' + line + ')' : '')
    };
  });
}

// ---------- static parts ----------
function buildStatic() {
  $('arch').innerHTML = LAYERS.map((l, i) =>
    '<div class="layer" data-layer="' + l.k + '" data-tip="' + esc(LAYER_TIPS[l.k]) + '" style="--c:var(' + l.c + ')"><b>' + l.t + '</b>' + l.s + '</div>' + (i < LAYERS.length - 1 ? '<span class="arr">›</span>' : '')).join('');
  $('phases').innerHTML = PHASES.map((p) =>
    '<div class="phase" data-phase="' + p.k + '"' + (p.q ? ' data-box="' + p.q + '"' : '') + ' data-tip="' + esc(PHASE_TIPS[p.k]) + '" style="--c:var(' + p.c + ')"><h4><span class="dot"></span>' + p.t + '</h4><p>' + p.s +
    '</p><div class="queue" id="q-' + p.k + '"></div></div>').join('');
}

// ---------- rendering of one step ----------
let lastStep = null;
function render(st, animate) {
  const on = new Set(st.layers || []);
  if (st.stack.length) on.add('js');
  document.querySelectorAll('[data-layer]').forEach(el => el.classList.toggle('on', on.has(el.dataset.layer)));
  // call stack: bottom to top
  const sItems = st.stack.map((f, i) => {
    const top = i === st.stack.length - 1;
    const label = f.gec ? f.name : f.pseudo ? f.name : f.name + '()';
    const sub = f.gec ? '<small>runs once, top to bottom</small>' : f.pseudo ? '<small>built-in</small>' :
      (f.tag === 'resumed' ? '<small>resumed after await</small>' : '') + (f.cur ? '<small>line ' + f.cur + '</small>' : '');
    const tip = f.gec ? 'Global Execution Context\nYour file runs here first, from top to bottom. When it ends the stack is empty and the event loop starts.' :
      f.pseudo ? 'Built-in call\nPart of Node.js itself, not your code.' :
        'Stack frame: ' + f.name + '()\nThis function is running now' + (top ? ' (top of the stack, the one that is executing).' : ' and is waiting for the function above it to return.') + '\nCode: ' + ((ta.value.split('\n')[(f.cur || f.line || 1) - 1] || '').trim());
    return { id: f.id || ('p-' + f.name), c: '--stack', cls: 'frame' + (f.gec ? ' gec' : '') + (f.pseudo ? ' pseudo' : ''), html: esc(label) + sub, tip, line: f.gec || f.pseudo ? 0 : (f.cur || f.line), top };
  });
  reconcile($('stackQ'), sItems, animate, 'empty: nothing is running');
  $('tagStack').textContent = st.stack.length ? st.stack.length + ' deep' : 'idle';
  reconcile($('tickQ'), chipItems(st.tick, 'tick', '--tick', null, true), animate, 'empty');
  reconcile($('microQ'), chipItems(st.micro, 'micro', '--micro', null, true), animate, 'empty');
  reconcile($('waitQ'), chipItems(st.waiting, 'wait', '--pool'), animate, 'none');
  reconcile($('osQ'), chipItems(st.os, 'os', '--os'), animate, 'no open sockets');
  // pool lanes
  $('lanes').innerHTML = st.workers.map((w, i) => {
    if (!w) return '<div class="lane"><span class="nm">thread ' + (i + 1) + '</span><div class="bar" data-tip="Thread ' + (i + 1) + '\nIdle. It is waiting for libuv to give it a job."><span style="color:#4b5a6d">idle</span></div></div>';
    const pct = Math.max(0, Math.min(100, ((st.now - w.start) / Math.max(1, w.end - w.start)) * 100));
    return '<div class="lane"><span class="nm">thread ' + (i + 1) + '</span><div class="bar" data-tip="Thread ' + (i + 1) + ' is busy\nIt is doing ' + esc(w.label) + ' off the main thread. When it finishes, the callback goes to the poll queue."><i style="width:' + pct + '%"></i><span>' + esc(w.label) + ' · ' + Math.max(0, Math.round(w.end - st.now)) + 'ms left</span></div></div>';
  }).join('');
  // phases
  const nowI = Math.floor(st.now);
  const qmap = { pending: st.pending, poll: st.poll, imm: st.imm, close: st.close };
  PHASES.forEach((p) => {
    document.querySelector('[data-phase="' + p.k + '"]').classList.toggle('active', st.phase === p.k);
    const q = $('q-' + p.k);
    if (p.k === 'idle') { if (!q.firstChild) q.innerHTML = '<span class="empty-note">nothing from your code</span>'; return; }
    if (p.k === 'timers') {
      reconcile(q, chipItems(st.timers, 'timers', '--timers', (t) => (t.repeat ? 'repeats every ' + t.delay + 'ms, ' : '') + 'due at ' + t.at + 'ms' + (t.at > nowI ? ' (in ' + (t.at - nowI) + 'ms)' : ' (due now)')), animate, 'no timers');
      return;
    }
    reconcile(q, chipItems(qmap[p.q], p.q, p.c, null, true), animate, 'queue empty');
  });
  const names = { main: 'main script', pending: 'pending callbacks', idle: 'idle, prepare', poll: 'poll', check: 'check', close: 'close callbacks', timers: 'timers', exit: 'exit' };
  $('phaseName').textContent = names[st.phase] || st.phase;
  $('iter').textContent = $('iter2').textContent = st.iter;
  $('clk').textContent = st.now + 'ms';
  const topf = st.stack.filter(f => !f.pseudo).slice(-1)[0];
  setLine(topf && !topf.gec ? (topf.cur || st.line) : (topf ? st.line : 0), topf ? (topf.gec ? 'main script' : topf.name + '()') : '');
  renderReqs(st);
  lastStep = st;
}
function fillTerm(box, out, count, animate) {
  if (box._n === undefined || count < box._n || !animate || count - box._n > 3) {
    box.innerHTML = count ? out.slice(0, count).map(o => '<div class="' + (o.kind === 'error' ? 'err' : '') + '">' + esc(o.text) + '</div>').join('') : '<div class="empty">(no output yet)</div>';
  } else {
    const em = box.querySelector('.empty'); if (em) em.remove();
    for (let i = box._n; i < count; i++) {
      const d = document.createElement('div');
      d.className = (out[i].kind === 'error' ? 'err ' : '') + 'new'; d.textContent = out[i].text;
      box.appendChild(d);
    }
  }
  box._n = count;
  box.scrollTop = box.scrollHeight;
}
function renderConsole(count, animate) {
  fillTerm($('console'), CUR.out, count, animate);
  fillTerm($('stageOut'), CUR.out, count, animate);
}
function fly(from, to, label) {
  const a = document.querySelector('[data-box="' + from + '"]'), b = document.querySelector('[data-box="' + to + '"]');
  if (!a || !b || matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'flychip';
  el.style.setProperty('--c', 'var(' + (FLY_COLOR[to === 'stack' ? from : to] || '--stack') + ')');
  el.textContent = label.replace(/ · L\d+$/, '').slice(0, 40);
  el.style.left = '0px'; el.style.top = '0px';
  document.body.appendChild(el);
  const x0 = ra.left + ra.width / 2 - 60, y0 = ra.top + Math.min(ra.height / 2, 60);
  const x1 = rb.left + rb.width / 2 - 60, y1 = rb.top + Math.min(rb.height / 2, 60);
  const dur = Math.max(300, 700 / SPEEDS[+$('speed').value]);
  const an = el.animate([{ transform: 'translate(' + x0 + 'px,' + y0 + 'px) scale(.9)', opacity: .95 }, { transform: 'translate(' + x1 + 'px,' + y1 + 'px) scale(1)', opacity: .9 }], { duration: dur, easing: 'ease-in-out' });
  an.onfinish = () => el.remove();
}

// ---------- libuv request tracker ----------
const POOL_STAGES = ['Your code calls the API', 'Waits for a free worker thread', 'A worker thread does the blocking work', 'Done: callback queued for the poll phase', 'Poll phase runs your callback'];
const POOL_SAY = ['', "All 4 threads are busy, so libuv keeps the request in its work queue.", 'A worker thread is doing the blocking work right now. Your JavaScript keeps running on the main thread.', 'The worker finished and woke the event loop. The result waits in the poll queue until the loop reaches the poll phase.', 'The poll phase took the result and is running your callback on the call stack.'];
const OS_STAGES = ['Socket registered with the OS poller', 'Kernel waits for network data (no thread used)', 'Kernel reports the socket is ready', 'Poll phase runs your callback'];
const OS_SAY = ['', 'libuv asked epoll / kqueue / IOCP to watch this socket. Nothing blocks.', 'Data arrived. The kernel told libuv, which queued the callback for the poll phase.', 'The poll phase is running your callback on the call stack.'];
const REQ_EMPTY = '<div class="reqempty"><b>Nothing is waiting on libuv right now.</b> When your code calls <b>fs.readFile</b>, <b>crypto.pbkdf2</b>, <b>dns.lookup</b> or opens a socket, Node hands a request to libuv and it shows up here. libuv then (1) accepts the request, (2) runs the blocking work on one of 4 thread-pool threads, or asks the OS to watch the socket, (3) collects the result and (4) queues your callback for the poll phase so it runs on the main thread. Try example 2 or 5.</div>';
function renderReqs(st) {
  const box = $('reqList');
  if (!st.reqs.length) { if (box._e !== 1) { box.innerHTML = REQ_EMPTY; box._e = 1; } return; }
  box._e = 0;
  box.innerHTML = st.reqs.map((r) => {
    const stages = r.kind === 'os' ? OS_STAGES : POOL_STAGES, say = r.kind === 'os' ? OS_SAY : POOL_SAY;
    return '<div class="reqrow" data-tip="libuv request\nThis is one async operation that libuv is handling for your code. The highlighted step is where it is now."><b>' + esc(r.label) + '</b><span class="k">' + (r.kind === 'os' ? 'handled by the OS poller' : 'handled by the thread pool') + '</span>' +
      '<div class="pipe">' + stages.map((s, i) => '<div class="stg' + (i < r.stage ? ' done' : i === r.stage ? ' now' : '') + '">' + (i + 1) + '. ' + esc(s) + '</div>').join('') + '</div>' +
      '<div class="note" style="margin-top:6px">' + esc(say[r.stage] || '') + '</div></div>';
  }).join('');
}

// ---------- "what runs, in order" and "every step" ----------
const SRC_NAME = { tick: 'process.nextTick queue', micro: 'promise microtask queue', timers: 'timers phase', imm: 'check phase (setImmediate)', poll: 'poll phase (finished I/O)', close: 'close callbacks phase', pending: 'pending callbacks phase' };
let ORDER = [];
function buildOrder() {
  ORDER = [];
  let prevOut = 0, prevIter = 0, n = 0;
  CUR.steps.forEach((st, i) => {
    if (i === 0) { ORDER.push({ i, t: 'task', n: ++n, text: 'Main script starts on the Global Execution Context', src: 'runs top to bottom, all synchronous' }); }
    else if (st.desc.startsWith('Main script finished')) ORDER.push({ i, t: 'sep', text: 'Main script finished. Call stack is empty. Now: nextTick queue, then microtasks.' });
    else if (st.kind === 'phase' && st.phase === 'pending' && st.iter !== prevIter) { prevIter = st.iter; ORDER.push({ i, t: 'sep', text: 'Event loop iteration #' + st.iter + ' starts' }); }
    else if (st.kind === 'wait') ORDER.push({ i, t: 'sep', text: 'Poll phase: nothing ready, the loop sleeps until the next timer or I/O result' });
    else if (st.kind === 'deq' && st.fly && st.fly.to === 'stack') {
      const m = /^(.*?)(?: · L(\d+))?$/.exec(st.fly.label);
      ORDER.push({ i, t: 'task', n: ++n, text: 'Runs: ' + m[1], src: 'from the ' + (SRC_NAME[st.fly.from] || st.fly.from) + (m[2] ? ', code on line ' + m[2] : ''), line: m[2] ? +m[2] : 0 });
    }
    if (st.outCount > prevOut) {
      for (let k = prevOut; k < st.outCount; k++) ORDER.push({ i, t: 'out', text: CUR.out[k].text, err: CUR.out[k].kind === 'error' });
      prevOut = st.outCount;
    }
  });
}
function renderDock(idx, animate) {
  let cur = -1, html = '';
  ORDER.forEach((e, k) => { if (e.i <= idx) cur = k; });
  for (let k = 0; k <= cur; k++) {
    const e = ORDER[k];
    const c = k === cur || (k < ORDER.length && ORDER[k].i <= idx && (k === cur)) ? ' cur' : '';
    if (e.t === 'sep') html += '<div class="ro sep" data-i="' + e.i + '">' + esc(e.text) + '</div>';
    else if (e.t === 'out') html += '<div class="ro out' + (e.err ? ' err' : '') + c + '" data-i="' + e.i + '">prints → ' + esc(e.text) + '</div>';
    else html += '<div class="ro' + c + '" data-i="' + e.i + '" data-tip="Click to jump to this moment."><span class="no">#' + e.n + '</span><span>' + esc(e.text) + ' <span class="src">(' + esc(e.src) + ')</span></span></div>';
  }
  const ob = $('dockOrder');
  ob.innerHTML = html || '<div class="ro sm">Press Run or Step. Each callback that runs is listed here in order, with the text it printed.</div>';
  if (animate) ob.scrollTop = ob.scrollHeight;
  // every step
  const from = Math.max(0, idx - 120);
  let h2 = '';
  for (let i = from; i <= idx; i++) {
    const st = CUR.steps[i];
    if (st) h2 += '<div class="ro sm' + (i === idx ? ' cur' : '') + (st.kind === 'error' ? ' err' : '') + '" data-i="' + i + '"><span class="no">' + (i + 1) + '</span><span>' + esc(st.desc) + '</span></div>';
  }
  const sb = $('dockSteps');
  sb.innerHTML = h2;
  if (animate) sb.scrollTop = sb.scrollHeight;
}
['dockOrder', 'dockSteps'].forEach((id) => $(id).addEventListener('click', (e) => {
  const r = e.target.closest('.ro[data-i]');
  if (r) { pause(); show(+r.dataset.i, false, false); }
}));
document.querySelectorAll('.dt').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.dt').forEach(x => x.classList.toggle('on', x === b));
  $('dockOrder').hidden = b.dataset.dt !== 'order';
  $('dockSteps').hidden = b.dataset.dt !== 'steps';
}));

// ---------- state & playback ----------
let CUR = { steps: [], out: [], reason: 'done', exitCode: 0 };
let idx = 0, timer = null, stale = true;

function setStale(v) { stale = v; $('stale').hidden = !v || !CUR.steps.length; }
function compile() {
  const res = Sim.run(ta.value, { mainCost: +$('race').value });
  CUR = res; idx = 0; lastStep = null; setStale(false);
  $('console')._n = undefined; $('stageOut')._n = undefined;
  buildOrder();
  $('scrub').max = Math.max(0, CUR.steps.length - 1);
  $('exitInfo').textContent = '';
  if (res.reason === 'syntax') {
    $('narr').className = 'error';
    $('narrN').textContent = 'syntax';
    $('narrT').textContent = 'Syntax error' + (res.error.line ? ' on line ' + res.error.line : '') + ': ' + res.error.message + '. Fix the code and press Run again.';
    if (res.error.line) setLine(res.error.line);
    renderConsole(0, false); renderDock(0, false);
    $('count').textContent = '0 / 0';
    return false;
  }
  return true;
}
function show(i, animate, flyIt) {
  if (!CUR.steps.length) return;
  idx = Math.max(0, Math.min(CUR.steps.length - 1, i));
  const st = CUR.steps[idx];
  render(st, animate);
  if (flyIt && st.fly) fly(st.fly.from, st.fly.to, st.fly.label);
  renderConsole(st.outCount, animate);
  renderDock(idx, animate);
  const last = idx === CUR.steps.length - 1;
  $('narr').className = st.kind === 'error' ? 'error' : '';
  $('narrN').textContent = (idx + 1) + ' / ' + CUR.steps.length;
  let txt = st.desc;
  if (last) {
    const why = { 'step-limit': ' Simulation stopped: more than 6000 steps (probably an endless loop or interval).', 'infinite-loop': ' Simulation stopped: the code looped for too long without finishing.', crash: ' The process crashed (exit code 1).', waiting: ' (A real server would keep running.)' }[CUR.reason];
    if (why) txt += why;
    $('exitInfo').textContent = CUR.reason === 'done' || CUR.reason === 'exit' ? 'exited with code ' + CUR.exitCode : '';
  } else $('exitInfo').textContent = '';
  $('narrT').textContent = txt;
  $('scrub').value = idx;
  $('count').textContent = (idx + 1) + ' / ' + CUR.steps.length;
  $('btnPrev').disabled = idx === 0;
  $('btnNext').disabled = false;
}
function stepMs() { return 900 / SPEEDS[+$('speed').value]; }
function play() {
  if (!CUR.steps.length || stale) { if (!compile()) return; show(0, false, false); }
  if (idx >= CUR.steps.length - 1) show(0, false, false);
  clearInterval(timer);
  $('btnPlay').disabled = true; $('btnPause').disabled = false;
  const tick = () => {
    if (idx >= CUR.steps.length - 1) { pause(); return; }
    show(idx + 1, true, true);
    timer = setTimeout(tick, stepMs());
  };
  timer = setTimeout(tick, 250);
}
function pause() {
  clearTimeout(timer); timer = null;
  $('btnPlay').disabled = false; $('btnPause').disabled = true;
  $('btnPlay').textContent = '▶ Play';
}
function stepFwd() {
  pause();
  if (!CUR.steps.length || stale) { if (!compile()) return; show(0, false, false); return; }
  show(idx + 1, true, true);
}
function stepBack() { pause(); show(idx - 1, false, false); }
function reset() {
  pause();
  if (!CUR.steps.length || stale) { if (!compile()) return; }
  show(0, false, false);
  $('btnPlay').textContent = '▶ Run';
}

// ---------- wiring ----------
$('btnPlay').onclick = play;
$('btnPause').onclick = pause;
$('btnNext').onclick = stepFwd;
$('btnPrev').onclick = stepBack;
$('btnReset').onclick = reset;
$('scrub').oninput = (e) => { pause(); show(+e.target.value, false, false); };
$('speed').oninput = () => { $('speedLbl').textContent = SPEEDS[+$('speed').value] + 'x'; };
$('race').onchange = () => { pause(); compile() && show(0, false, false); };
ta.addEventListener('input', () => {
  paintEditor(); setStale(true); pause();
  $('btnPlay').textContent = '▶ Run';
});
$('btnClose').onclick = () => $('drawer').classList.add('closed');
$('drawerTab').onclick = () => $('drawer').classList.remove('closed');
$('btnLearn').onclick = () => $('learn').classList.add('open');
$('learnClose').onclick = () => $('learn').classList.remove('open');
$('learn').onclick = (e) => { if (e.target.id === 'learn') $('learn').classList.remove('open'); };
document.addEventListener('keydown', (e) => {
  if (!$('view1').hidden === false) return;
  if (e.target === ta || e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;
  if (e.key === 'Escape') $('learn').classList.remove('open');
  else if (e.key === ' ') { e.preventDefault(); timer ? pause() : play(); }
  else if (e.key === 'ArrowRight') stepFwd();
  else if (e.key === 'ArrowLeft') stepBack();
});
$('example').innerHTML = EXAMPLES.map((e, i) => '<option value="' + i + '">' + esc(e.title) + '</option>').join('');
$('example').onchange = () => {
  pause(); ta.value = EXAMPLES[+$('example').value].code; curLine = 0; paintEditor();
  $('btnPlay').textContent = '▶ Run';
  if (compile()) show(0, false, false);
};

// ---------- tabs ----------
function showTab(n) {
  pause();
  [1, 2, 3].forEach(i => { $('view' + i).hidden = n !== i; $('tab' + i).classList.toggle('on', n === i); });
  $('clockBox').style.visibility = n === 1 ? 'visible' : 'hidden';
  if (window.HttpTab) n === 2 ? HttpTab.show() : HttpTab.hide();
  if (window.FsTab) n === 3 ? FsTab.show() : FsTab.hide();
}
$('tab1').onclick = () => showTab(1);
$('tab2').onclick = () => showTab(2);
$('tab3').onclick = () => showTab(3);

// ---------- "How it works" ----------
$('learnBody').innerHTML = [
  '<p>This page runs your code against a model of Node.js built from the official Node.js and libuv documentation. Your functions really execute; the queues, timers, thread pool and event loop around them are simulated with a virtual clock so you can pause and rewind.</p>',
  '<h3>1. The main script</h3><p>Node loads your file as a CommonJS module and runs it top to bottom on the call stack. This is the global execution context. When it finishes the stack is empty.</p>',
  '<h3>2. Between every callback: nextTick, then microtasks</h3><ol><li><code>process.nextTick</code> callbacks run first, until that queue is empty.</li><li>Promise jobs (<code>.then</code>, <code>await</code>, <code>queueMicrotask</code>) run next, until that queue is empty.</li><li>If a microtask scheduled a new nextTick, go back to step 1.</li></ol><p>This happens after the main script and after every single callback from the loop. A callback that keeps adding nextTicks or microtasks starves the loop.</p>',
  '<h3>3. The event loop phases (libuv 1.45+, Node 20+)</h3><ol><li><b>Pending callbacks</b>: I/O callbacks deferred from the last iteration.</li><li><b>Idle, prepare</b>: internal only.</li><li><b>Poll</b>: run callbacks for finished I/O. If nothing is queued and no setImmediate is waiting, Node sleeps here until the next timer or I/O result.</li><li><b>Check</b>: <code>setImmediate</code> callbacks. Ones added during this phase wait for the next iteration.</li><li><b>Close callbacks</b>: for example <code>socket.destroy()</code> emitting "close".</li><li><b>Timers</b>: due <code>setTimeout</code> and <code>setInterval</code> callbacks. libuv also runs due timers once before the first iteration.</li></ol><p>Older diagrams start the loop at timers. Since libuv 1.45 timers run after poll instead of before it, so the lap shown here starts at pending callbacks.</p>',
  '<h3>4. Who does the waiting?</h3><p>Network I/O is handled by the operating system (epoll, kqueue, IOCP) on the loop thread. File system calls, <code>dns.lookup</code> and crypto such as <code>pbkdf2</code> have no async OS primitive, so libuv runs them in a thread pool of 4 threads. When a job finishes, its callback is queued for the poll phase and runs on the main thread. Only 4 jobs run at once; the rest wait in the thread-pool queue.</p>',
  '<h3>5. setTimeout(0) vs setImmediate</h3><p>From the main script the order depends on how fast the process starts, so the real answer varies by machine. Use the "Startup speed" setting in the code panel to see both. Inside an I/O callback, setImmediate always wins because the check phase comes right after poll.</p>',
  '<h3>Simulator notes</h3><ul><li><code>Date.now()</code> and <code>performance.now()</code> use a virtual clock and each call costs 1ms, so busy-wait loops finish.</li><li>File reads, hashing and DNS take fixed virtual times. Files <code>data.txt</code>, <code>config.json</code> and <code>notes.md</code> exist in a virtual disk; writes work too.</li><li>Available modules: fs, fs/promises, util, events, crypto, dns, net, timers, timers/promises.</li><li><code>server.simulateClient(ms, text)</code> is a teaching helper, not a real Node API.</li><li>Not supported: <code>for await</code>, async generators, real network access, worker threads.</li></ul>',
  '<p class="note">Sources: <a href="https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick" target="_blank" rel="noopener">Node.js: The event loop, timers and process.nextTick()</a> and <a href="https://docs.libuv.org/en/v1.x/design.html" target="_blank" rel="noopener">libuv design overview</a>.</p>'
].join('');

// ---------- init ----------
buildStatic();
ta.value = EXAMPLES[0].code;
paintEditor();
if (compile()) show(0, false, false);
if (innerWidth < 900) $('drawer').classList.add('closed');

// ---------- Tab 2: a small model of a Node.js HTTP server handling requests ----------
const HCOL = ['#ff7a8a', '#5cb8ff', '#4fd6a8', '#f2b24a', '#b79cff', '#ff9f5a', '#38d0e0', '#e6e36a'];
const H_SEND = 110, H_KERNEL = 70, H_ACCEPT = 50, H_RESP = 110;
const H_PARSE = { dur: 50, frames: ['HTTP parser (C++)'], line: 0, title: 'HTTP parsing and the "request" event', note: 'Node\'s C++ HTTP parser (llhttp) turns the raw bytes into a method, a URL and headers, builds the req and res objects and emits the "request" event. That event is what calls your handler. All of this runs on the main thread.' };
const HSCN = {
  sync: {
    title: '1. Simple handler (all synchronous)',
    code: "const http = require('http');\n\nconst server = http.createServer((req, res) => {\n  console.log('request', req.url);\n  res.end('hello');\n});\n\nserver.listen(3000);",
    first: [
      { dur: 60, frames: ['handler(req, res)'], line: 4, log: 'request {url}', title: 'Your handler runs', note: 'The "request" event calls your handler. It is pushed on the call stack and console.log prints to the terminal.' },
      { dur: 60, frames: ['handler(req, res)', 'res.end()'], line: 5, end: 'respond', title: 'res.end() sends the response', note: 'res.end() writes the response bytes into the socket. The handler then returns, so the call stack empties. No thread pool was needed for any of this.' }
    ]
  },
  file: {
    title: '2. Handler that reads a file (fs.readFile)',
    code: "const http = require('http');\nconst fs = require('fs');\n\nconst server = http.createServer((req, res) => {\n  console.log('request', req.url);\n  fs.readFile('data.txt', (err, data) => {\n    console.log('file read for', req.url);\n    res.end(data);\n  });\n});\n\nserver.listen(3000);",
    first: [
      { dur: 60, frames: ['handler(req, res)'], line: 5, log: 'request {url}', title: 'Your handler runs', note: 'The "request" event calls your handler on the call stack. It logs the request.' },
      { dur: 60, frames: ['handler(req, res)', 'fs.readFile()'], line: 6, end: { pool: 160 }, title: 'fs.readFile hands work to libuv', note: 'fs.readFile gives the blocking file read to a libuv thread-pool thread. The handler returns right away, so the main thread is free to serve other requests.' }
    ],
    cb: [
      { dur: 60, frames: ['readFile callback'], line: 7, log: 'file read for {url}', title: 'Your readFile callback runs', note: 'The thread finished and libuv ran the callback back on the main thread, in the poll phase.' },
      { dur: 60, frames: ['readFile callback', 'res.end()'], line: 8, end: 'respond', title: 'res.end() sends the file', note: 'res.end() writes the file contents into the socket.' }
    ]
  },
  timer: {
    title: '3. Handler that waits (setTimeout as a fake database)',
    code: "const http = require('http');\n\nconst server = http.createServer((req, res) => {\n  console.log('request', req.url);\n  setTimeout(() => {      // pretend: database query\n    console.log('db answered', req.url);\n    res.end('rows');\n  }, 150);\n});\n\nserver.listen(3000);",
    first: [
      { dur: 60, frames: ['handler(req, res)'], line: 4, log: 'request {url}', title: 'Your handler runs', note: 'The "request" event calls your handler on the call stack. It logs the request.' },
      { dur: 60, frames: ['handler(req, res)', 'setTimeout()'], line: 5, end: { timer: 160 }, title: 'setTimeout registers a timer', note: 'setTimeout stores a timer inside Node. The handler returns, so other requests can be served while this one waits.' }
    ],
    cb: [
      { dur: 60, frames: ['timer callback'], line: 6, log: 'db answered {url}', title: 'The timer callback runs', note: 'The timer is due. The event loop runs its callback on the main thread, in the timers phase.' },
      { dur: 60, frames: ['timer callback', 'res.end()'], line: 7, end: 'respond', title: 'res.end() sends the answer', note: 'res.end() writes the answer into the socket.' }
    ]
  },
  block: {
    title: '4. Handler that blocks the event loop (CPU loop)',
    code: "const http = require('http');\n\nconst server = http.createServer((req, res) => {\n  console.log('request', req.url);\n  const end = Date.now() + 300;\n  while (Date.now() < end) {}   // CPU work\n  res.end('done');\n});\n\nserver.listen(3000);",
    first: [
      { dur: 60, frames: ['handler(req, res)'], line: 4, log: 'request {url}', title: 'Your handler runs', note: 'The "request" event calls your handler on the call stack. It logs the request.' },
      { dur: 240, frames: ['handler(req, res)', 'while loop (blocking)'], line: 6, block: true, title: 'A CPU loop blocks the main thread', note: 'This loop keeps the single main thread busy. The event loop cannot run, so Node cannot accept new connections or read waiting data. Other browsers wait, even though the OS already received their requests.' },
      { dur: 60, frames: ['handler(req, res)', 'res.end()'], line: 7, end: 'respond', title: 'Finally the response is sent', note: 'The loop ends and res.end() sends the response. Only now can the event loop continue with the next request.' }
    ]
  }
};

class HttpSim {
  constructor(key) { this.reset(key || 'sync'); }
  reset(key) {
    this.key = key; this.scn = HSCN[key]; this.t = 0; this.nid = 0; this.reqs = []; this.arrivals = [0, 150, 300];
    this.ready = []; this.cur = null; this.pool = [null, null, null, null]; this.wait = []; this.timers = [];
    this.out = []; this.log = []; this.mile = false; this.focus = 1;
    this.say('Press Play. Three browsers will send a request to your server. The animation pauses at every step of request #1 so you can read what is happening.', null, 'Start');
  }
  send() { this.arrivals.push(this.t + 1); }
  say(text, r, title) {
    this.log.push({ t: this.t, text, req: r ? r.id : 0, color: r ? r.color : null, title: title || '' });
    if (title && r && r.id === this.focus) this.mile = true;
  }
  tick() {
    this.t++;
    while (this.arrivals.length && this.arrivals[0] <= this.t) {
      this.arrivals.shift();
      const id = ++this.nid;
      const r = { id, url: '/' + id, color: HCOL[(id - 1) % HCOL.length], stage: 'sending', st: this.t, t0: this.t };
      this.reqs.push(r);
      this.say('Browser #' + id + ' opens a TCP connection to port 3000 and sends the bytes of "GET ' + r.url + ' HTTP/1.1". They travel over the network. Your Node.js process knows nothing about this yet.', r, 'The browser sends the request');
    }
    for (const r of this.reqs) {
      if (r.stage === 'sending' && this.t - r.st >= H_SEND) {
        r.stage = 'kernel'; r.st = this.t; r.waitSaid = false;
        this.say('The OS kernel finishes the TCP handshake and puts the new connection in the listening socket\'s accept queue (the "backlog"). No JavaScript has run and no thread was used. The connection waits here until Node calls accept().', r, 'The OS kernel accepts the connection');
      } else if (r.stage === 'kernel' && this.t - r.st >= H_KERNEL) {
        if (!this.cur) {
          r.stage = 'accept'; r.st = this.t;
          this.say('The event loop is in its poll phase. epoll_wait reports that the listening socket is readable, so libuv calls accept() and Node emits "connection". Your handler has not run yet.', r, 'libuv accepts the connection (poll phase)');
        } else if (!r.waitSaid) {
          r.waitSaid = true;
          this.say('The main thread is busy running JavaScript, so the event loop cannot reach its poll phase. accept() is not called, and the connection keeps waiting in the kernel accept queue.', r, 'Waiting: the main thread is busy');
        }
      } else if (r.stage === 'accept' && this.t - r.st >= H_ACCEPT) {
        r.stage = 'ready'; r.st = this.t; this.ready.push({ r, kind: 'first' });
        this.say('The request bytes are readable. epoll reports the new socket as ready, and libuv reads them into a buffer. Until now the bytes sat in the kernel\'s socket buffer: libuv does not keep its own copy. If the main thread is busy, this step waits.', r, 'The request bytes are ready to read');
      } else if (r.stage === 'responding' && this.t - r.st >= H_RESP) {
        r.stage = 'done'; r.st = this.t;
        this.say('The browser received the response for request #' + r.id + ' after ' + (this.t - r.t0) + 'ms (virtual time).', r, 'The browser gets the response');
      }
    }
    this.reqs = this.reqs.filter(r => !(r.stage === 'done' && this.t - r.st > 300));
    this.pool.forEach((w, i) => {
      if (w && this.t >= w.end) {
        this.pool[i] = null; w.r.stage = 'ready2'; w.r.st = this.t; this.ready.push({ r: w.r, kind: 'cb' });
        this.say('The thread-pool thread finished the file read and woke the event loop. In its poll phase the loop will run the callback on the main thread, as soon as it is free.', w.r, 'The worker thread is done');
        const nx = this.wait.shift();
        if (nx) this.pool[i] = { r: nx.r, end: this.t + nx.dur };
      }
    });
    this.timers = this.timers.filter((tm) => {
      if (this.t < tm.at) return true;
      tm.r.stage = 'ready2'; tm.r.st = this.t; this.ready.push({ r: tm.r, kind: 'cb' });
      this.say('The timer is due. In the timers phase the event loop will run its callback as soon as the main thread is free.', tm.r, 'The timer is due');
      return false;
    });
    if (!this.cur && this.ready.length) {
      const j = this.ready.shift();
      const segs = j.kind === 'first' ? [H_PARSE].concat(this.scn.first) : this.scn.cb;
      this.cur = { r: j.r, segs, i: 0, segT: 0, kind: j.kind };
      j.r.stage = 'run'; j.r.st = this.t;
      this.enterSeg();
    }
    if (this.cur) {
      this.cur.segT++;
      if (this.cur.segT >= this.cur.segs[this.cur.i].dur) this.finishSeg();
    }
  }
  enterSeg() {
    const c = this.cur, seg = c.segs[c.i];
    if (seg.note) this.say(seg.note, c.r, seg.title);
    if (seg.log) this.out.push({ t: this.t, id: c.r.id, color: c.r.color, text: seg.log.replace('{url}', c.r.url) });
  }
  finishSeg() {
    const c = this.cur, seg = c.segs[c.i];
    c.i++; c.segT = 0;
    if (c.i < c.segs.length) { this.enterSeg(); return; }
    this.cur = null;
    const e = seg.end;
    if (e === 'respond') {
      c.r.stage = 'responding'; c.r.st = this.t;
      this.say('The response bytes leave the socket, pass through the kernel and travel back over the network to the browser.', c.r, 'The response travels back');
    } else if (e && e.pool) {
      c.r.stage = 'async'; c.r.how = 'pool'; c.r.st = this.t;
      const i = this.pool.indexOf(null);
      if (i >= 0) this.pool[i] = { r: c.r, end: this.t + e.pool }; else this.wait.push({ r: c.r, dur: e.pool });
      this.say('The handler returned, so the call stack is empty and the main thread can serve other requests. Meanwhile a libuv thread-pool thread reads the file.', c.r, 'Waiting for the thread pool');
    } else if (e && e.timer) {
      c.r.stage = 'async'; c.r.how = 'timer'; c.r.st = this.t;
      this.timers.push({ r: c.r, at: this.t + e.timer });
      this.say('The handler returned, so the call stack is empty. The timer waits in Node while other requests can run.', c.r, 'Waiting for the timer');
    }
  }
}

// ---------- Tab 2 view ----------
const HV = { sim: null, playing: false, last: 0, acc: 0, built: false, outN: 0, logN: 0, dots: new Map(), key: '' };
const hq = (id) => document.getElementById(id);
function hbox(id, x, y, w, h, title, sub, color, tip, extra) {
  return '<div class="hb" id="' + id + '" style="left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px;--c:' + color + '" data-tip="' + esc(tip) + '"><div class="ht"><span class="dot"></span>' + title + '<span class="sub">' + sub + '</span></div>' + (extra || '') + '</div>';
}
function buildHttp() {
  const v = $('view2');
  v.innerHTML =
    '<div class="toolbar"><div class="ctl">' +
    '<button class="btn primary" id="hPlay" data-tip="Start the animation. Three browsers send a request to the server.">▶ Play</button>' +
    '<button class="btn" id="hPause" disabled data-tip="Pause the animation.">⏸ Pause</button>' +
    '<button class="btn" id="hNext" data-tip="Continue to the next step of request #1, then pause again.">⏭ Next step</button>' +
    '<button class="btn" id="hSend" data-tip="Send one more request from a new browser right now.">+ Send a request</button>' +
    '<button class="btn" id="hReset" data-tip="Clear everything and start again.">↺ Reset</button></div>' +
    '<label class="ctl" data-tip="When on, the animation pauses at every step of request #1 and explains it. Turn it off to watch everything run freely."><input type="checkbox" id="hGuided" checked> Pause at each step</label>' +
    '<div class="ctl speed"><label for="hSpeed">Speed</label><input type="range" id="hSpeed" min="0" max="5" step="1" value="2"><span id="hSpeedLbl">1x</span></div>' +
    '<div class="ctl"><label for="hScn">Server code</label><select id="hScn"></select></div></div>' +
    '<div id="hNarr" class="h-narr"><span class="n" id="hNarrT">Start</span><p id="hNarrP"></p></div>' +
    '<div class="h-main"><aside class="h-code"><h3>Your server code</h3><div class="h-codebox"><div class="gutter" id="hGut"></div><div class="h-lines" id="hLines"></div><div class="bar-run" id="hBar"><span id="hBarTag"></span></div></div>' +
    '<h3>What happened, in order</h3><div class="dockbody" id="hLog"></div></aside>' +
    '<div class="h-stagewrap" id="hWrap"><div class="h-stage" id="hStage">' +
    '<svg class="h-svg" viewBox="0 0 1000 660" width="1000" height="660"><defs><marker id="ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#8b9bb0"/></marker></defs>' +
    '<g stroke="#5b6b80" stroke-width="2" fill="none" marker-end="url(#ah)"><path d="M150 125H190"/><path d="M295 210V230"/><path d="M400 300H420V170H440"/><path d="M570 290V310"/><path d="M860 290V310"/><path d="M440 400H400" /><path d="M905 40V12H75V40" stroke-dasharray="5 4"/></g></svg>' +
    '<span class="h-n" style="left:158px;top:106px" data-tip="Step 1\nThe browser opens a TCP connection and sends the HTTP request over the network.">1</span>' +
    '<span class="h-n" style="left:300px;top:212px" data-tip="Step 2\nlibuv asks the OS (epoll / kqueue / IOCP) which sockets are readable. The kernel says: this one has data.">2</span>' +
    '<span class="h-n" style="left:404px;top:226px" data-tip="Step 3\nWhen the main thread is free, Node takes the callback from the poll queue and runs it.">3</span>' +
    '<span class="h-n" style="left:575px;top:292px" data-tip="Step 4\nIf your handler starts async work (fs.readFile), libuv does it on a thread-pool thread.">4</span>' +
    '<span class="h-n" style="left:865px;top:292px" data-tip="Step 4\nIf your handler uses a timer, libuv keeps it and wakes the loop when it is due.">4</span>' +
    '<span class="h-n" style="left:408px;top:382px" data-tip="Step 5\nWhen the work is done, the result goes back to the poll queue. Then it is picked up like a new request callback.">5</span>' +
    '<span class="h-n" style="left:480px;top:-2px" data-tip="Step 6\nres.end() writes the response into the socket. The kernel sends it back to the browser.">6 response</span>' +
    hbox('hbClients', 0, 40, 150, 430, 'Browsers', 'clients', '#9aa7ff', 'Browsers (clients)\nEach circle is one HTTP request from a different user. They all talk to the same single Node.js process.') +
    hbox('hbKernel', 190, 40, 210, 170, 'OS kernel', 'accept queue (backlog)', '#9aa7ff', 'OS kernel\nThe operating system completes TCP connections and keeps them in the accept queue, and buffers incoming bytes in each socket. This happens without any JavaScript. If the main thread is busy, connections simply wait here.') +
    hbox('hbPoll', 190, 230, 210, 240, 'libuv poll phase', 'epoll: which sockets are ready?', '#4fd6a8', 'libuv poll phase\nlibuv asks the OS (epoll_wait) which sockets are ready, then runs their callbacks on the main thread. libuv does not store your requests: unread data stays in the kernel socket buffer. The circles here show sockets that are ready and waiting for the main thread.') +
    hbox('hbMain', 440, 40, 550, 250, 'Node.js main thread', 'V8 + event loop, one at a time', '#f2b24a', 'Main thread\nOnly one function runs at a time. This single thread runs your handlers and the event loop.', '<div class="queue col h-stack" id="hStack"></div><div class="h-status" id="hStatus"></div>') +
    hbox('hbPool', 440, 310, 270, 170, 'libuv thread pool', '4 threads', '#38d0e0', 'Thread pool\nFile reads, DNS and crypto are done here, outside the main thread, so they do not block other requests.', '<div id="hLanes" class="h-lanes"></div>') +
    hbox('hbTimers', 730, 310, 260, 170, 'Timers', 'setTimeout', '#5cb8ff', 'Timers\nsetTimeout and setInterval callbacks wait here until they are due.', '<div id="hTimers" class="h-timers"></div>') +
    hbox('hbTerm', 190, 490, 800, 160, 'Terminal output', 'console.log', '#4fd6a8', 'Terminal output\nWhatever your handlers print with console.log appears here, tagged with the request that printed it.', '<div class="termbox h-term" id="hTerm"></div>') +
    '<div id="hDots"></div></div></div></div>';
  $('hScn').innerHTML = Object.keys(HSCN).map(k => '<option value="' + k + '">' + esc(HSCN[k].title) + '</option>').join('');
  HV.sim = new HttpSim('sync');
  HV.built = true;
  $('hPlay').onclick = hPlay; $('hPause').onclick = hPause;
  $('hNext').onclick = () => { HV.sim.mile = false; if (!HV.playing) hPlay(); };
  $('hSend').onclick = () => { HV.sim.send(); if (!HV.playing) hPlay(); };
  $('hReset').onclick = () => { hPause(); HV.sim.reset(HV.sim.key); HV.outN = 0; HV.logN = 0; HV.stepNo = 0; HV.dots.forEach(d => d.remove()); HV.dots.clear(); $('hTerm').innerHTML = ''; $('hLog').innerHTML = ''; hDraw(); };
  $('hSpeed').oninput = () => { $('hSpeedLbl').textContent = SPEEDS[+$('hSpeed').value] + 'x'; };
  $('hScn').onchange = () => { hPause(); HV.sim.reset($('hScn').value); HV.outN = 0; HV.logN = 0; HV.stepNo = 0; HV.dots.forEach(d => d.remove()); HV.dots.clear(); $('hTerm').innerHTML = ''; $('hLog').innerHTML = ''; hDraw(); };
  new ResizeObserver(hFit).observe($('hWrap'));
}
function hFit() {
  const w = $('hWrap'); if (!w || !w.clientWidth) return;
  const s = Math.min(1.15, w.clientWidth / 1000);
  $('hStage').style.transform = 'scale(' + s + ')';
  w.style.height = (660 * s + 4) + 'px';
}
function hPlay() {
  if (HV.sim) HV.sim.mile = false;
  HV.playing = true; HV.last = performance.now();
  $('hPlay').disabled = true; $('hPause').disabled = false;
  requestAnimationFrame(hLoop);
}
function hPause() { HV.playing = false; if ($('hPlay')) { $('hPlay').disabled = false; $('hPause').disabled = true; $('hPlay').textContent = '▶ Play'; } }
function hLoop(ts) {
  if (!HV.playing) return;
  const dt = Math.min(100, ts - HV.last); HV.last = ts;
  HV.acc += dt / 1000 * 40 * SPEEDS[+$('hSpeed').value];
  let n = 0;
  let stop = false;
  while (HV.acc >= 1 && n++ < 40) { HV.sim.tick(); HV.acc -= 1; if ($('hGuided').checked && HV.sim.mile) { stop = true; break; } }
  hDraw();
  if (stop) { HV.acc = 0; hPause(); $('hPlay').textContent = '▶ Continue'; return; }
  requestAnimationFrame(hLoop);
}

// ---------- drawing ----------
const H_STAGE_TXT = {
  sending: 'travelling over the network to your server', kernel: 'waiting in the OS kernel accept queue. Node has not called accept() yet',
  accept: 'being accepted by libuv in the poll phase',
  ready: 'socket is readable. It waits for the main thread to be free to read and parse it', run: 'running on the main thread right now',
  ready2: 'its async result is back: the callback waits in the poll queue for the main thread', responding: 'the response is travelling back to the browser', done: 'finished'
};
function hClient(r) { return [96, 80 + ((r.id - 1) % 9) * 40]; }
function hSlot(base, k, cols, dx, dy, x0, y0) { return [x0 + (k % cols) * dx, y0 + Math.floor(k / cols) * dy]; }
function hPath(pts, p) {
  let len = 0; const seg = [];
  for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(d); len += d; }
  let at = p * len;
  for (let i = 0; i < seg.length; i++) {
    if (at <= seg[i] || i === seg.length - 1) { const f = seg[i] ? Math.min(1, at / seg[i]) : 1; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f]; }
    at -= seg[i];
  }
  return pts[pts.length - 1];
}
function hDotPos(r, sim, ix) {
  const c = hClient(r);
  switch (r.stage) {
    case 'sending': { const k = ix.kernel.length; const t = hSlot(0, k, 4, 46, 44, 204, 108); const p = Math.min(1, (sim.t - r.st) / H_SEND); return [c[0] + (t[0] - c[0]) * p, c[1] + (t[1] - c[1]) * p, 1]; }
    case 'kernel': return hSlot(0, ix.kernel.indexOf(r), 4, 46, 44, 204, 108).concat(1);
    case 'accept': return hSlot(0, sim.ready.length + ix.accept.indexOf(r), 4, 46, 44, 204, 300).concat(1);
    case 'ready': case 'ready2': return hSlot(0, sim.ready.findIndex(j => j.r === r), 4, 46, 44, 204, 300).concat(1);
    case 'run': return [900, 48, 1];
    case 'async': {
      if (r.how === 'pool') { const lane = sim.pool.findIndex(w => w && w.r === r); if (lane >= 0) return [452, 350 + lane * 30, 1]; const k = sim.wait.findIndex(w => w.r === r); return [620 + (k % 3) * 34, 350, 1]; }
      return hSlot(0, sim.timers.findIndex(t => t.r === r), 5, 48, 44, 746, 356).concat(1);
    }
    case 'responding': { const p = Math.min(1, (sim.t - r.st) / H_RESP); const q = hPath([[900, 48], [900, 6], [96, 6], [c[0], c[1]]], p); return [q[0], q[1], 1]; }
    default: return [c[0], c[1], Math.max(0, 1 - (sim.t - r.st) / 450)];
  }
}
function hDraw() {
  const sim = HV.sim; if (!sim) return;
  // code panel
  if (HV.key !== sim.key) {
    HV.key = sim.key;
    const lines = highlightLines(sim.scn.code);
    $('hLines').innerHTML = lines.map(h => '<div>' + (h || ' ') + '</div>').join('');
    $('hGut').innerHTML = lines.map((_, i) => '<div>' + (i + 1) + '</div>').join('');
    $('hScn').value = sim.key;
  }
  const cur = sim.cur, seg = cur ? cur.segs[cur.i] : null;
  const bar = $('hBar');
  bar.style.opacity = seg && seg.line ? 1 : 0;
  if (seg && seg.line) bar.style.top = (10 + (seg.line - 1) * 20) + 'px';
  $('hBarTag').textContent = cur ? 'request #' + cur.r.id : '';
  // call stack
  const items = [];
  if (cur) {
    const base = cur.kind === 'first' && seg.frames[0] !== H_PARSE.frames[0] ? 'Node: emit("request")' : (cur.kind === 'cb' ? 'Node: poll phase callback' : null);
    if (base) items.push({ id: cur.r.id + '-base', c: cur.r.color, cls: 'frame pseudo', html: esc(base) + '<small>Node internals</small>', tip: 'Node internals\nNode itself calls your function. You never see this frame in your own code.' });
    seg.frames.forEach((f, d) => items.push({ id: cur.r.id + '-' + d + '-' + f, c: cur.r.color, cls: 'frame', html: esc(f) + '<small>request #' + cur.r.id + '</small>', tip: 'Stack frame: ' + f + '\nRunning for request #' + cur.r.id + '. Only the top frame executes; the ones below wait for it to return.', top: d === seg.frames.length - 1 }));
  }
  reconcile($('hStack'), items, true, 'empty: the main thread is idle');
  $('hbMain').classList.toggle('hot', !!cur);
  $('hStatus').innerHTML = cur
    ? '<b>Event loop: running JavaScript</b>Request #' + cur.r.id + ' is on the call stack. Nothing else can run until it returns.' + (sim.ready.length ? '<span class="warn">' + sim.ready.length + ' request' + (sim.ready.length > 1 ? 's are' : ' is') + ' waiting in the poll queue.</span>' : '')
    : '<b>Event loop: sleeping in the poll phase</b>No JavaScript is running, so the thread uses no CPU. It wakes up when the OS reports a socket, a thread finishes or a timer is due.';
  // dots
  const ix = { kernel: sim.reqs.filter(r => r.stage === 'kernel').sort((a, b) => a.st - b.st), accept: sim.reqs.filter(r => r.stage === 'accept').sort((a, b) => a.st - b.st) };
  const alive = new Set();
  sim.reqs.forEach((r) => {
    alive.add(r.id);
    let d = HV.dots.get(r.id);
    if (!d) {
      d = document.createElement('div'); d.className = 'hdot'; d.style.setProperty('--c', r.color);
      d.textContent = '#' + r.id; $('hDots').appendChild(d); HV.dots.set(r.id, d);
      const p0 = hClient(r); d.style.transform = 'translate(' + p0[0] + 'px,' + p0[1] + 'px)'; d.style.opacity = 0;
      void d.offsetWidth;
    }
    const pos = hDotPos(r, sim, ix);
    d.style.transform = 'translate(' + pos[0] + 'px,' + pos[1] + 'px)';
    d.style.opacity = pos[2];
    d.classList.toggle('cb', r.stage === 'ready2' || (r.stage === 'run' && cur && cur.kind === 'cb'));
    d.classList.toggle('ok', r.stage === 'done');
    const tip = 'Request #' + r.id + '  GET ' + r.url + '\nNow: ' + (r.stage === 'async' ? (r.how === 'pool' ? 'waiting for a thread-pool thread to finish the file read' : 'waiting for its timer') : H_STAGE_TXT[r.stage]);
    if (d.dataset.tip !== tip) d.dataset.tip = tip;
  });
  HV.dots.forEach((d, id) => { if (!alive.has(id)) { d.remove(); HV.dots.delete(id); } });
  // pool lanes and timers
  $('hLanes').innerHTML = sim.pool.map((w, i) => '<div class="lane"><span class="nm">thread ' + (i + 1) + '</span><div class="bar"><span' + (w ? '' : ' style="color:#4b5a6d"') + '>' + (w ? 'reading file for #' + w.r.id : 'idle') + '</span></div></div>').join('');
  $('hTimers').innerHTML = sim.timers.length ? sim.timers.map(tm => '<div class="chip" style="--c:#5cb8ff">timer for #' + tm.r.id + '<small>due in ' + Math.max(0, tm.at - sim.t) + 'ms</small></div>').join('') : '<span class="empty-note">no timers</span>';
  // terminal output with a flying line
  while (HV.outN < sim.out.length) {
    const o = sim.out[HV.outN++];
    const t = $('hTerm');
    const row = document.createElement('div'); row.className = 'new';
    row.innerHTML = '<span style="color:' + o.color + '">[#' + o.id + ']</span> ' + esc(o.text);
    t.appendChild(row); t.scrollTop = t.scrollHeight;
    hFly($('hbMain'), $('hbTerm'), '#' + o.id + ' ' + o.text, o.color);
  }
  // text log
  const lg = $('hLog');
  while (HV.logN < sim.log.length) {
    const e = sim.log[HV.logN++];
    const row = document.createElement('div'); row.className = 'ro sm';
    row.innerHTML = '<span class="no" style="min-width:52px">' + e.t + 'ms</span><span>' + (e.req ? '<b style="color:' + e.color + '">#' + e.req + '</b> ' : '') + esc(e.text) + '</span>';
    lg.appendChild(row); lg.scrollTop = lg.scrollHeight;
    if (e.title && e.req === 1) HV.stepNo = (HV.stepNo || 0) + 1;
    $('hNarrP').innerHTML = (e.title ? '<b>' + (e.req === 1 ? 'Step ' + HV.stepNo + ' · ' : '') + esc(e.title) + '</b><br>' : '') + esc(e.text);
    $('hNarrT').textContent = e.t + 'ms';
  }
}
function hFly(a, b, label, color) {
  if (matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  if (!ra.width || !rb.width) return;
  const el = document.createElement('div'); el.className = 'flychip'; el.style.setProperty('--c', color);
  el.textContent = label.slice(0, 36); el.style.left = '0px'; el.style.top = '0px'; document.body.appendChild(el);
  const x0 = ra.left + 40, y0 = ra.top + ra.height * .5, x1 = rb.left + rb.width * .3, y1 = rb.top + 60;
  const dur = Math.max(300, 700 / SPEEDS[+$('hSpeed').value]);
  el.animate([{ transform: 'translate(' + x0 + 'px,' + y0 + 'px)', opacity: 1 }, { transform: 'translate(' + x1 + 'px,' + y1 + 'px)', opacity: .9 }], { duration: dur, easing: 'ease-in-out' }).onfinish = () => el.remove();
}
window.HttpTab = {
  show() { if (!HV.built) buildHttp(); hFit(); hDraw(); setTimeout(hFit, 50); },
  hide() { hPause(); }
};

// ---------- Tab 3: what happens when your code calls fs ----------
const FS_BOXES = [
  { id: 'js', x: 20, y: 30, t: 'Your JavaScript', s: 'main thread, call stack', c: '#f2b24a', tip: 'Your JavaScript\nRuns on the single main thread. It calls fs.readFile like any other function.' },
  { id: 'fs', x: 270, y: 30, t: 'Node fs module', s: 'lib/fs.js (JavaScript)', c: '#ff7a8a', tip: 'Node fs module\nJavaScript code inside Node. It checks your arguments and remembers your callback.' },
  { id: 'bind', x: 520, y: 30, t: 'C++ binding', s: 'node_fs.cc', c: '#b79cff', tip: 'C++ binding\nGlue between JavaScript and libuv. It builds a libuv file request from your call.' },
  { id: 'uv', x: 770, y: 30, t: 'libuv work queue', s: 'uv_fs_t request waits here', c: '#4fd6a8', tip: 'libuv work queue\nRequests wait here until a thread-pool worker is free.' },
  { id: 'pool', x: 770, y: 250, t: 'Thread-pool worker', s: '1 of 4 background threads', c: '#38d0e0', tip: 'Thread-pool worker\nA background thread. It can wait for the disk without blocking your JavaScript.' },
  { id: 'disk', x: 520, y: 250, t: 'Kernel and disk', s: 'open / read / close syscalls', c: '#9aa7ff', tip: 'Kernel and disk\nThe operating system talks to the file system. These system calls block the thread that makes them.' },
  { id: 'loop', x: 270, y: 250, t: 'Event loop: poll phase', s: 'collects finished work', c: '#4fd6a8', tip: 'Event loop, poll phase\nWhen a worker finishes it wakes the loop. The poll phase takes the result and runs the matching callback.' },
  { id: 'cb', x: 20, y: 250, t: 'Your callback', s: 'runs on the call stack', c: '#f2b24a', tip: 'Your callback\nThe function you passed in. It runs on the main thread, like any other JavaScript.' }
];
const FS_VARIANTS = {
  callback: {
    title: 'fs.readFile with a callback',
    code: "const fs = require('fs');\n\nfs.readFile('data.txt', 'utf8', (err, text) => {\n  console.log(text);\n});\n\nconsole.log('main thread keeps going');",
    steps: [
      { box: 'js', line: 3, main: 'busy: running readFile()', worker: 'idle', t: '1. Your code calls fs.readFile', d: 'The call is pushed on the call stack. Nothing has been read yet.' },
      { box: 'fs', line: 3, main: 'busy', worker: 'idle', t: '2. The fs module prepares the request', d: 'lib/fs.js checks your arguments and creates a request object that remembers your callback. A real readFile is made of four file operations: open, fstat, read and close.' },
      { box: 'bind', line: 3, main: 'busy', worker: 'idle', t: '3. The C++ binding creates a libuv request', d: 'The binding turns the call into a libuv file request (uv_fs_open first). It does not touch the disk.' },
      { box: 'uv', line: 7, main: 'free: next line runs', worker: 'idle', out: 'main thread keeps going', t: '4. libuv queues the request, readFile returns', d: 'The request waits in libuv\'s work queue. readFile returns at once, the stack empties and line 7 runs. The main thread never waits for the disk.' },
      { box: 'pool', line: 7, main: 'free', worker: 'busy: picked up the request', t: '5. A free worker thread takes it', d: 'The thread pool has 4 threads by default. If all are busy, the request waits its turn in the queue.' },
      { box: 'disk', line: 7, main: 'free', worker: 'busy: blocked in a syscall', t: '6. The worker makes the blocking system call', d: 'The worker calls open(), read() and so on. It waits for the disk, but only this background thread waits. Your JavaScript keeps running.' },
      { box: 'loop', line: 7, main: 'free: event loop reaches poll', worker: 'idle again', t: '7. The result comes back through the poll phase', d: 'The worker tells the event loop it is done. When the loop reaches the poll phase it takes the result. For readFile, steps 3 to 7 repeat for fstat, read and close, so one readFile is about four trips through the loop.' },
      { box: 'cb', line: 4, main: 'busy: running your callback', worker: 'idle', out: 'Hello from data.txt', t: '8. Your callback runs', d: 'After the last operation, fs.js calls callback(err, data) on the call stack. Now console.log prints the file contents.' }
    ]
  },
  promises: {
    title: 'fs.promises with async / await',
    code: "const fsp = require('fs/promises');\n\nasync function main() {\n  const text = await fsp.readFile('data.txt', 'utf8');\n  console.log(text);\n}\n\nmain();\nconsole.log('main thread keeps going');",
    steps: [
      { box: 'js', line: 8, main: 'busy: main() runs to the await', worker: 'idle', t: '1. main() calls fsp.readFile', d: 'main() runs until it reaches await. fsp.readFile returns a pending Promise straight away.' },
      { box: 'fs', line: 4, main: 'busy', worker: 'idle', t: '2. The fs module creates the Promise and the request', d: 'The same file operations as the callback version (open, fstat, read, close), but the request resolves a Promise instead of calling your function.' },
      { box: 'bind', line: 4, main: 'busy', worker: 'idle', t: '3. The C++ binding creates a libuv request', d: 'A libuv file request is built, just like before.' },
      { box: 'uv', line: 9, main: 'free: await pauses main(), line 9 runs', worker: 'idle', out: 'main thread keeps going', t: '4. await pauses main(), the stack empties', d: 'main() is paused at the await and leaves the call stack. The script continues with line 9 and prints. The request waits in the libuv queue.' },
      { box: 'pool', line: 9, main: 'free', worker: 'busy: picked up the request', t: '5. A free worker thread takes it', d: 'Exactly like the callback version: one of the 4 threads picks it up.' },
      { box: 'disk', line: 9, main: 'free', worker: 'busy: blocked in a syscall', t: '6. The worker makes the blocking system call', d: 'Only the worker waits for the disk.' },
      { box: 'loop', line: 9, main: 'free: event loop reaches poll', worker: 'idle again', t: '7. The poll phase resolves the Promise', d: 'When all four operations are done, the poll phase resolves the Promise. That queues a microtask: the rest of main() after the await.' },
      { box: 'cb', line: 5, main: 'busy: main() resumes', worker: 'idle', out: 'Hello from data.txt', t: '8. The microtask resumes main()', d: 'Microtasks run as soon as the poll callback finishes, before the loop moves on. main() continues after the await and prints the file.' }
    ]
  },
  sync: {
    title: 'fs.readFileSync (blocking)',
    code: "const fs = require('fs');\n\nconst text = fs.readFileSync('data.txt', 'utf8');\nconsole.log(text);\nconsole.log('runs only after the read finished');",
    steps: [
      { box: 'js', line: 3, main: 'busy: running readFileSync()', worker: 'idle', t: '1. Your code calls fs.readFileSync', d: 'The call is pushed on the call stack.' },
      { box: 'fs', line: 3, main: 'busy', worker: 'idle', t: '2. The fs module checks the arguments', d: 'Same JavaScript layer as before, but no callback or Promise is created.' },
      { box: 'bind', line: 3, main: 'busy', worker: 'idle', t: '3. The C++ binding runs the file operation itself', d: 'The synchronous binding calls libuv in a blocking way. There is no queue and no thread pool.' },
      { box: 'disk', line: 3, main: 'BLOCKED: waiting for the disk', worker: 'idle (not used)', t: '4. The main thread makes the system calls itself', d: 'The same thread that runs your JavaScript waits for the disk. While it waits, no timer fires, no request is accepted, no callback runs. The whole process is frozen.' },
      { box: 'js', line: 4, main: 'busy: back in your code', worker: 'idle', out: 'Hello from data.txt', t: '5. The data is returned directly', d: 'readFileSync returns the contents as its result. The next line runs immediately.' },
      { box: 'js', line: 5, main: 'busy', worker: 'idle', out: 'runs only after the read finished', t: '6. The script continues', d: 'Use sync calls only at startup. In a server, every request would wait behind the disk.' }
    ]
  }
};
const FV = { built: false, key: 'callback', i: 0, timer: null };
function fsBuild() {
  const v = $('view3');
  v.innerHTML =
    '<div class="toolbar"><div class="ctl"><button class="btn primary" id="fPlay" data-tip="Play through the steps automatically.">▶ Play</button><button class="btn" id="fPrev" data-tip="Previous step.">⏮ Back</button><button class="btn" id="fNext" data-tip="Next step.">⏭ Next</button><button class="btn" id="fReset" data-tip="Start again.">↺ Reset</button></div>' +
    '<div class="ctl"><label for="fVar">API style</label><select id="fVar"></select></div></div>' +
    '<div class="h-narr"><span class="n" id="fNum">1 / 1</span><p id="fTitle"></p></div>' +
    '<div class="h-main"><aside class="h-code"><h3>Your code</h3><div class="h-codebox"><div class="gutter" id="fGut"></div><div class="h-lines" id="fLines"></div><div class="bar-run" id="fBar"></div></div>' +
    '<h3>Output</h3><div class="termbox" id="fOut"></div></aside>' +
    '<div class="h-stagewrap" id="fWrap"><div class="h-stage" id="fStage" style="height:440px"><svg class="h-svg" viewBox="0 0 1000 440" width="1000" height="440"><defs><marker id="fah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#8b9bb0"/></marker></defs>' +
    '<g stroke="#5b6b80" stroke-width="2" fill="none" marker-end="url(#fah)"><path d="M220 80H270"/><path d="M470 80H520"/><path d="M720 80H770"/><path d="M870 150V250"/><path d="M770 310H720"/><path d="M520 310H470" stroke-dasharray="5 4"/><path d="M270 310H220"/></g></svg>' +
    FS_BOXES.map(b => '<div class="hb" id="fb-' + b.id + '" style="left:' + b.x + 'px;top:' + b.y + 'px;width:200px;height:120px;--c:' + b.c + '" data-tip="' + esc(b.tip) + '"><div class="ht"><span class="dot"></span>' + b.t + '</div><div class="note" style="padding:0 12px">' + b.s + '</div></div>').join('') +
    '<div class="hdot" id="fTok" style="--c:#fff;width:40px;height:40px;line-height:40px;font-size:11px;color:#0d1319">fs</div>' +
    '<div class="fs-badges"><div class="hb" style="position:static;--c:#f2b24a" data-tip="Main thread\nThe one thread that runs your JavaScript."><div class="ht">Main thread</div><div class="note" id="fMain" style="padding:0 12px 10px"></div></div><div class="hb" style="position:static;--c:#38d0e0" data-tip="Worker thread\nA libuv background thread."><div class="ht">Worker thread</div><div class="note" id="fWork" style="padding:0 12px 10px"></div></div></div>' +
    '</div></div></div>' +
    '<div class="fs-notes"><b>Things to remember:</b> file system calls are not async at the OS level, so libuv runs them on 4 background threads. Your callback always runs back on the main thread, in the poll phase. Network sockets are different: the OS watches them and no thread is used.</div>';
  $('fVar').innerHTML = Object.keys(FS_VARIANTS).map(k => '<option value="' + k + '">' + esc(FS_VARIANTS[k].title) + '</option>').join('');
  $('fPlay').onclick = () => { if (FV.timer) fsStop(); else { if (FV.i >= FS_VARIANTS[FV.key].steps.length - 1) FV.i = 0; fsDraw(); FV.timer = setInterval(() => { if (FV.i >= FS_VARIANTS[FV.key].steps.length - 1) fsStop(); else { FV.i++; fsDraw(); } }, 3200); $('fPlay').textContent = '⏸ Pause'; } };
  $('fNext').onclick = () => { fsStop(); FV.i = Math.min(FV.i + 1, FS_VARIANTS[FV.key].steps.length - 1); fsDraw(); };
  $('fPrev').onclick = () => { fsStop(); FV.i = Math.max(0, FV.i - 1); fsDraw(); };
  $('fReset').onclick = () => { fsStop(); FV.i = 0; fsDraw(); };
  $('fVar').onchange = () => { fsStop(); FV.key = $('fVar').value; FV.i = 0; FV.codeKey = ''; fsDraw(); };
  new ResizeObserver(fsFit).observe($('fWrap'));
  FV.built = true;
}
function fsStop() { clearInterval(FV.timer); FV.timer = null; if ($('fPlay')) $('fPlay').textContent = '▶ Play'; }
function fsFit() {
  const w = $('fWrap'); if (!w || !w.clientWidth) return;
  const s = Math.min(1.15, w.clientWidth / 1000);
  $('fStage').style.transform = 'scale(' + s + ')'; w.style.height = (470 * s + 4) + 'px';
}
function fsDraw() {
  const V = FS_VARIANTS[FV.key], st = V.steps[FV.i];
  if (FV.codeKey !== FV.key) {
    FV.codeKey = FV.key;
    const lines = highlightLines(V.code);
    $('fLines').innerHTML = lines.map(h => '<div>' + (h || ' ') + '</div>').join('');
    $('fGut').innerHTML = lines.map((_, i) => '<div>' + (i + 1) + '</div>').join('');
  }
  $('fBar').style.top = (10 + (st.line - 1) * 20) + 'px'; $('fBar').style.opacity = 1;
  $('fNum').textContent = (FV.i + 1) + ' / ' + V.steps.length;
  $('fTitle').innerHTML = '<b>' + esc(st.t) + '</b><br>' + esc(st.d);
  const used = new Set(V.steps.map(s => s.box)), seen = new Set(V.steps.slice(0, FV.i + 1).map(s => s.box));
  FS_BOXES.forEach((b) => { const el = $('fb-' + b.id); el.classList.toggle('hot', b.id === st.box); el.style.opacity = used.has(b.id) ? (seen.has(b.id) ? 1 : .55) : .3; });
  const b = FS_BOXES.find(x => x.id === st.box);
  $('fTok').style.transform = 'translate(' + (b.x + 80) + 'px,' + (b.y + 70) + 'px)';
  $('fMain').textContent = st.main; $('fWork').textContent = st.worker;
  $('fOut').innerHTML = V.steps.slice(0, FV.i + 1).filter(s => s.out).map(s => '<div>' + esc(s.out) + '</div>').join('') || '<div class="empty">(nothing printed yet)</div>';
}
window.FsTab = { show() { if (!FV.built) fsBuild(); fsFit(); fsDraw(); setTimeout(fsFit, 50); }, hide() { fsStop(); } };

}
