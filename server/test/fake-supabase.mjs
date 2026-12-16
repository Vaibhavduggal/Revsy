// Minimal in-memory stand-in for the parts of @supabase/supabase-js that Revsy uses.
// Enough to drive the real routes in tests without a database. Not a general implementation.

const WA_STEPS = ['idle', 'awaiting_sentiment', 'awaiting_single_reply', 'awaiting_happy_detail', 'awaiting_complaint', 'done', 'opted_out'];

function likeToRegex(pattern) {
  const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${esc}$`);
}

class Query {
  constructor(store, table) {
    this.store = store;
    this.table = table;
    this.filters = [];
    this.op = 'select';
    this.payload = null;
    this.returning = false;
    this.countMode = null;
    this.head = false;
    this.orders = [];
    this.lim = null;
    this.rng = null;
    this.mode = 'many';
  }
  rows() { return (this.store.tables[this.table] ||= []); }
  select(_cols, opts = {}) {
    if (this.op !== 'select') this.returning = true;
    if (opts.count) this.countMode = opts.count;
    if (opts.head) this.head = true;
    return this;
  }
  insert(payload) { this.op = 'insert'; this.payload = payload; return this; }
  update(payload) { this.op = 'update'; this.payload = payload; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c, v) { this.filters.push((r) => r[c] === v); return this; }
  neq(c, v) { this.filters.push((r) => r[c] !== v); return this; }
  in(c, vs) { this.filters.push((r) => vs.includes(r[c])); return this; }
  like(c, p) { const re = likeToRegex(p); this.filters.push((r) => re.test(String(r[c] ?? ''))); return this; }
  lte(c, v) { this.filters.push((r) => r[c] != null && r[c] <= v); return this; }
  gte(c, v) { this.filters.push((r) => r[c] != null && r[c] >= v); return this; }
  order(c, { ascending = true } = {}) { this.orders.push([c, ascending]); return this; }
  limit(n) { this.lim = n; return this; }
  range(a, b) { this.rng = [a, b]; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  match() { return this.rows().filter((r) => this.filters.every((f) => f(r))); }
  check(row) {
    if (this.table === 'customers' && row.wa_step != null && !this.store.waSteps.includes(row.wa_step)) {
      return { message: `new row violates check constraint "customers_wa_step_check" (${row.wa_step})` };
    }
    return null;
  }
  exec() {
    let data;
    if (this.op === 'insert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      for (const r of list) { const err = this.check(r); if (err) return { data: null, error: err }; }
      for (const r of list) {
        const pk = this.table === 'sessions' || this.table === 'admin_sessions' ? 'token' : 'id';
        if (this.rows().some((x) => x[pk] === r[pk])) return { data: null, error: { message: 'duplicate key' } };
      }
      this.rows().push(...list.map((r) => ({ ...r })));
      data = this.returning ? list : null;
    } else if (this.op === 'update') {
      const hits = this.match();
      for (const r of hits) { const err = this.check({ ...r, ...this.payload }); if (err) return { data: null, error: err }; }
      hits.forEach((r) => Object.assign(r, this.payload));
      data = this.returning ? hits.map((r) => ({ ...r })) : null;
    } else if (this.op === 'delete') {
      const hits = new Set(this.match());
      this.store.tables[this.table] = this.rows().filter((r) => !hits.has(r));
      data = null;
    } else {
      data = this.match().map((r) => ({ ...r }));
      for (const [c, asc] of [...this.orders].reverse()) {
        data.sort((a, b) => {
          const x = a[c]; const y = b[c];
          if (x == null && y == null) return 0;
          if (x == null) return 1;
          if (y == null) return -1;
          return (x < y ? -1 : x > y ? 1 : 0) * (asc ? 1 : -1);
        });
      }
      const count = data.length;
      if (this.rng) data = data.slice(this.rng[0], this.rng[1] + 1);
      if (this.lim != null) data = data.slice(0, this.lim);
      if (this.head) return { data: null, count, error: null };
      if (this.countMode) return this.finish(data, count);
    }
    return this.finish(data);
  }
  finish(data, count) {
    if (this.mode === 'single') {
      if (!data || data.length !== 1) return { data: null, error: { message: 'not single' }, count };
      return { data: data[0], error: null, count };
    }
    if (this.mode === 'maybe') {
      if (data && data.length > 1) return { data: null, error: { message: 'multiple rows' }, count };
      return { data: data?.[0] || null, error: null, count };
    }
    return { data, error: null, count };
  }
  then(resolve, reject) { try { resolve(this.exec()); } catch (e) { reject(e); } }
}

export function createFakeSupabase({ waSteps = WA_STEPS } = {}) {
  const store = { tables: {}, waSteps };
  return {
    store,
    from: (t) => new Query(store, t),
    rpc: () => Promise.resolve({ data: null, error: { message: 'function does not exist' } }),
  };
}
