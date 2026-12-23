// Everything outside the sample app, on one local address: Supabase (a real Postgres behind a small stand-in for its
// sign-in and data addresses), Stripe and Resend. Only what the template and the add-ons call is here; anything else
// answers 501 and is written to `state.unknown`, which the tests check, so a new call cannot pass unnoticed.
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { startPostgres } from '../postgres-helpers.mjs';

const JWT_SECRET = 'real-app-jwt';
export const ANON = 'sb_publishable_realapp';
export const SERVER = 'sb_secret_realapp';

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const lit = (v) => `'${String(v).replaceAll("'", "''")}'`;
const name = (v) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(v)) throw new Error(`odd name ${v}`);
  return `"${v}"`;
};

function sign(user) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated', session_id: randomUUID(), iat: now, exp: now + 3600 })}`;
  return `${head}.${createHmac('sha256', JWT_SECRET).update(head).digest('base64url')}`;
}

// ---- the data address: the part of PostgREST the app uses, turned into SQL that runs under the caller's own role ----

const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
function condition(column, expr) {
  const m = /^(not\.)?([a-z]+)\.(.*)$/s.exec(expr);
  if (!m) throw new Error(`odd filter ${column}=${expr}`);
  const [, not, op, value] = m;
  let sql;
  if (OPS[op]) sql = `${name(column)} ${OPS[op]} ${lit(value)}`;
  else if (op === 'is' && /^(null|true|false)$/.test(value)) sql = `${name(column)} is ${value}`;
  else if (op === 'in') sql = `${name(column)} in (${value.slice(1, -1).split(',').map((v) => lit(v.replace(/^"|"$/g, ''))).join(',') || 'null'})`;
  else throw new Error(`odd filter ${op}`);
  return not ? `not (${sql})` : sql;
}
const NOT_FILTERS = new Set(['select', 'order', 'limit', 'offset', 'columns', 'on_conflict']);
function where(params) {
  const parts = [];
  for (const [key, value] of params) {
    if (NOT_FILTERS.has(key)) continue;
    if (key === 'or') parts.push(`(${value.slice(1, -1).split(',').map((p) => condition(p.slice(0, p.indexOf('.')), p.slice(p.indexOf('.') + 1))).join(' or ')})`);
    else parts.push(condition(key, value));
  }
  return parts.length ? ` where ${parts.join(' and ')}` : '';
}
const columns = (params) => (params.get('select') ?? '*').split(',').map((c) => (c.trim() === '*' ? '*' : name(c.trim()))).join(', ');

function restSql(method, table, params, prefer, body) {
  const t = `public.${name(table)}`;
  if (method === 'GET' || method === 'HEAD') {
    const order = params.get('order')?.split(',').map((o) => { const [c, ...how] = o.split('.'); return `${name(c)}${how.includes('desc') ? ' desc' : ''}`; }).join(', ');
    return `select ${columns(params)} from ${t}${where(params)}${order ? ` order by ${order}` : ''}${params.get('limit') ? ` limit ${Number(params.get('limit'))}` : ' limit 1000'}${params.get('offset') ? ` offset ${Number(params.get('offset'))}` : ''}`;
  }
  const back = prefer.includes('return=representation') ? columns(params) : '1';
  if (method === 'DELETE') return `delete from ${t}${where(params)} returning ${back}`;
  const rows = Array.isArray(body) ? body : [body];
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  if (method === 'PATCH') {
    return `update ${t} set ${cols.map((c) => `${name(c)} = (select j.${name(c)} from json_populate_record(null::${t}, ${lit(JSON.stringify(rows[0]))}) j)`).join(', ')}${where(params)} returning ${back}`;
  }
  const key = params.get('on_conflict')?.split(',').map(name).join(',');
  const conflict = prefer.includes('ignore-duplicates') ? ` on conflict (${key}) do nothing`
    : prefer.includes('merge-duplicates') ? ` on conflict (${key}) do update set ${cols.map((c) => `${name(c)} = excluded.${name(c)}`).join(', ')}` : '';
  return `insert into ${t} (${cols.map(name).join(', ')}) select ${cols.map((c) => `j.${name(c)}`).join(', ')} from json_populate_recordset(null::${t}, ${lit(JSON.stringify(rows))}) j${conflict} returning ${back}`;
}

/** Starts all of it. `migrations` = the app's SQL files in order. */
export async function startOutside({ port, migrations }) {
  const pg = startPostgres();
  const db = pg.database('app');
  db.sql('grant all on all tables in schema auth to service_role; alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;');
  for (const m of migrations) db.sql(m);

  const state = { users: new Map(), tokens: new Map(), emails: [], stripe: [], customers: new Map(), subscriptions: new Map(), checkouts: [], invoices: [], unknown: [] };

  /** One statement as this role. Returns the rows; a database error is thrown as { code, message }. */
  function run(role, sub, statement, wrap = true) {
    const text = `\\set VERBOSITY verbose\nbegin; set local role ${role}; set local "request.jwt.claim.sub" = ${lit(sub ?? '')};\n${wrap ? `with r as (${statement}) select coalesce(json_agg(r), '[]'::json) from r` : statement};\ncommit;`;
    try {
      return JSON.parse(db.sql(text).trim() || 'null');
    } catch (err) {
      const m = /ERROR:\s+([0-9A-Z]{5}): (.*)/.exec(err.message);
      throw m ? { code: m[1], message: m[2] } : err;
    }
  }

  const caller = (req) => {
    const token = req.headers.authorization?.replace(/^Bearer /i, '');
    if (token === SERVER || (!token && req.headers.apikey === SERVER)) return { role: 'service_role' };
    const id = state.tokens.get(token);
    if (id && state.users.has(id)) return { role: 'authenticated', user: state.users.get(id), token };
    return token && token !== ANON ? { bad: true } : { role: 'anon' };
  };
  const publicUser = ({ password: _p, ...u }) => u;

  /** Makes a session for a user, the way a sign-in would. */
  function session(user) {
    const access_token = sign(user);
    state.tokens.set(access_token, user.id);
    return { access_token, refresh_token: randomUUID(), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: publicUser(user) };
  }

  function auth(req, url, body) {
    const route = `${req.method} ${url.pathname.slice('/auth/v1'.length)}`;
    const who = caller(req);
    const admin = /^(GET|PUT|DELETE) \/admin\/users\/([0-9a-f-]{36})$/.exec(route);
    if (route.includes('/admin/') && who.role !== 'service_role') return [403, { msg: 'not admin' }];
    if (route === 'POST /admin/users') {
      if ([...state.users.values()].some((u) => u.email === body.email)) return [422, { code: 'email_exists', error_code: 'email_exists', msg: 'A user with this email address has already been registered' }];
      const user = { id: randomUUID(), aud: 'authenticated', role: 'authenticated', email: body.email, email_confirmed_at: body.email_confirm ? new Date().toISOString() : null, app_metadata: { provider: 'email', ...body.app_metadata }, user_metadata: body.user_metadata ?? {}, password: body.password, created_at: new Date().toISOString() };
      db.sql(`insert into auth.users (id, email, raw_user_meta_data, email_confirmed_at) values (${lit(user.id)}, ${lit(user.email)}, ${lit(JSON.stringify(user.user_metadata))}, now())`);
      state.users.set(user.id, user);
      return [200, publicUser(user)];
    }
    if (admin) {
      const user = state.users.get(admin[2]);
      if (!user) return [404, { code: 'user_not_found', msg: 'User not found' }];
      if (admin[1] === 'PUT') {
        if (body.password) user.password = body.password;
        Object.assign(user.app_metadata, body.app_metadata);
      }
      if (admin[1] === 'DELETE') {
        db.sql(`delete from auth.users where id = ${lit(user.id)}`);
        state.users.delete(user.id);
      }
      return [200, publicUser(user)];
    }
    if (route === 'POST /admin/generate_link') {
      const user = [...state.users.values()].find((u) => u.email === body.email);
      if (!user) return [404, { code: 'user_not_found', msg: 'User not found' }];
      const hashed_token = randomUUID().replaceAll('-', '');
      return [200, { ...publicUser(user), hashed_token, action_link: 'http://x', email_otp: '1', redirect_to: '', verification_type: body.type }];
    }
    if (route === 'GET /user') return who.user ? [200, publicUser(who.user)] : [403, { code: 'bad_jwt', msg: 'invalid JWT' }];
    if (route === 'POST /logout') { state.tokens.delete(who.token); return [204]; }
    if (route === 'GET /settings') return [200, { external: { google: false } }];
    return null;
  }

  function rest(req, url, body) {
    const who = caller(req);
    if (who.bad) return [401, { code: 'PGRST301', message: 'JWT invalid' }];
    const target = url.pathname.slice('/rest/v1/'.length);
    const prefer = req.headers.prefer ?? '';
    try {
      if (target.startsWith('rpc/')) {
        const args = Object.entries(body ?? {}).map(([k, v]) => `${name(k)} => ${typeof v === 'object' ? `${lit(JSON.stringify(v))}::jsonb` : lit(v)}`).join(', ');
        return [200, run(who.role, who.user?.id, `select to_json(public.${name(target.slice(4))}(${args}))`, false)];
      }
      const statement = restSql(req.method, target, url.searchParams, prefer, body);
      const headers = {};
      if (prefer.includes('count=exact')) {
        const n = run(who.role, who.user?.id, `select count(*) as n from public.${name(target)}${where(url.searchParams)}`)[0].n;
        headers['content-range'] = `0-${Math.max(0, n - 1)}/${n}`;
      }
      const rows = run(who.role, who.user?.id, statement);
      if (req.method === 'HEAD') return [200, undefined, headers];
      if (req.method !== 'GET' && !prefer.includes('return=representation')) return [req.method === 'POST' ? 201 : 204, undefined, headers];
      if ((req.headers.accept ?? '').includes('vnd.pgrst.object')) {
        return rows.length === 1 ? [200, rows[0], headers] : [406, { code: 'PGRST116', details: `The result contains ${rows.length} rows`, message: 'JSON object requested, multiple (or no) rows returned' }];
      }
      return [200, rows, headers];
    } catch (err) {
      if (!err.code) throw err;
      return [err.code === '42501' ? 403 : err.code === '23505' ? 409 : 400, { code: err.code, message: err.message }];
    }
  }

  function stripe(req, url, form) {
    const route = `${req.method} ${url.pathname}`;
    state.stripe.push({ route, form });
    const list = (data) => [200, { object: 'list', data, has_more: false }];
    const sub = /^\/v1\/subscriptions\/(\w+)$/.exec(url.pathname)?.[1];
    const customer = /^\/v1\/customers\/(\w+)$/.exec(url.pathname)?.[1];
    if (route === 'GET /v1/prices') return list([{ id: 'price_pro', object: 'price', lookup_key: url.searchParams.get('lookup_keys[0]') }]);
    if (route === 'POST /v1/customers') {
      const made = { id: `cus_${randomUUID().slice(0, 8)}`, object: 'customer', email: form.email };
      state.customers.set(made.id, made);
      return [200, made];
    }
    if (customer) return state.customers.has(customer) ? [200, state.customers.get(customer)] : [404, { error: { code: 'resource_missing', type: 'invalid_request_error', message: 'No such customer' } }];
    if (route === 'GET /v1/subscriptions') return list([...state.subscriptions.values()].filter((s) => s.customer === url.searchParams.get('customer')));
    if (sub) {
      const found = state.subscriptions.get(sub);
      if (!found) return [404, { error: { code: 'resource_missing', type: 'invalid_request_error', message: 'No such subscription' } }];
      if (req.method === 'DELETE') found.status = 'canceled';
      return [200, found];
    }
    if (route === 'GET /v1/checkout/sessions') return list(state.checkouts.filter((c) => c.customer === url.searchParams.get('customer')));
    if (route === 'POST /v1/checkout/sessions') {
      const made = { id: `cs_${state.checkouts.length}`, object: 'checkout.session', status: 'open', customer: form.customer, url: 'https://checkout.stripe.test/pay', client_reference_id: form.client_reference_id, metadata: {} };
      state.checkouts.push(made);
      return [200, made];
    }
    if (route === 'POST /v1/billing_portal/sessions') return [200, { id: 'bps_1', object: 'billing_portal.session', url: 'https://billing.stripe.test/p' }];
    if (route === 'GET /v1/invoices') return list(state.invoices.filter((i) => i.customer === url.searchParams.get('customer')));
    if (route === 'GET /v1/webhook_endpoints' || route === 'GET /v1/billing_portal/configurations') return list([]); // the Health page looks
    if (route === 'POST /v1/refunds') return [200, { id: 're_1', object: 'refund', status: 'succeeded' }];
    return null;
  }

  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    let answer = null;
    try {
      const json = () => (text ? JSON.parse(text) : null);
      if (url.pathname.startsWith('/auth/v1/')) answer = auth(req, url, json());
      else if (url.pathname.startsWith('/rest/v1/')) answer = rest(req, url, json());
      else if (url.pathname.startsWith('/v1/')) answer = stripe(req, url, Object.fromEntries(new URLSearchParams(text)));
      else if (url.pathname === '/domains') answer = [200, { data: [] }];
      else if (url.pathname === '/emails') { state.emails.push(json()); answer = [200, { id: randomUUID() }]; }
    } catch (err) {
      state.unknown.push(`${req.method} ${req.url}: ${err.message}`);
      answer = [500, { message: err.message }];
    }
    if (!answer) {
      state.unknown.push(`${req.method} ${req.url}`);
      answer = [501, { message: 'not in the stand-in' }];
    }
    const [status, body, headers = {}] = answer;
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    state, db, session,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      pg.stop();
    },
  };
}
