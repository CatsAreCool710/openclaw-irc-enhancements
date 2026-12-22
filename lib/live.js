// OpenClaw can load a plugin more than once in one process (a few seconds after startup, say) and then
// retire one of the copies: its api throws `Plugin "x" runtime is no longer active` from then on, and
// each copy has its own games in memory. So the newest copy owns everything: hooks and tools of every
// copy answer from the newest one, and a background turn starts through whichever copy still works.
const slot = (id) => (globalThis[Symbol.for(`openclaw.${id}.live`)] ??= { apis: [], fns: new Map() });
const RETIRED = /no longer active/i;

export function liveApi(api, id) {
  const s = slot(id), n = {};
  if (!s.apis.includes(api)) s.apis.push(api);
  const shared = (kind, fn) => {
    const key = `${kind}#${(n[kind] = (n[kind] ?? 0) + 1)}`;
    s.fns.set(key, fn);
    return function (...a) { return (s.fns.get(key) ?? fn).apply(this, a); };
  };
  const mine = {
    on: api.on && ((name, fn, ...rest) => api.on(name, shared(`on:${name}`, fn), ...rest)),
    registerTool: api.registerTool && ((tool, opts) => api.registerTool(typeof tool === "function" ? shared("tool", tool)
      : { ...tool, execute: shared(`tool:${tool.name}`, tool.execute) }, ...(opts === undefined ? [] : [opts]))),
  };
  return new Proxy(api, { get: (t, p) => (p in mine ? mine[p] : Reflect.get(t, p, t)) });
}

// api.runtime.subagent.run through a copy that's still active, newest first
export async function runTurn(id, args) {
  const s = slot(id);
  let last;
  for (const api of [...s.apis].reverse()) {
    try { return await api.runtime.subagent.run(args); } catch (e) {
      if (!RETIRED.test(String(e?.message ?? e))) throw e;
      last = e;
      if (s.apis.length > 1) s.apis = s.apis.filter((x) => x !== api);
    }
  }
  throw last ?? new Error("no active copy of the plugin");
}

// Lists and maps that add-ons add to live in the modules, which every copy shares: put them back the
// way they shipped before loading add-ons again, or everything in them counts twice.
const shipped = new Map();
export function pristine(things) {
  const visit = (x) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) {
      if (!shipped.has(x)) shipped.set(x, x.slice()); else x.splice(0, x.length, ...shipped.get(x));
      return;
    }
    if (Object.getPrototypeOf(x) !== Object.prototype) return;
    if (!shipped.has(x)) shipped.set(x, { ...x });
    else { for (const k of Object.keys(x)) delete x[k]; Object.assign(x, shipped.get(x)); }
    for (const v of Object.values(x)) visit(v); // weather moods hold their own lists
  };
  Object.values(things).forEach(visit);
}
