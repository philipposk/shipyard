// Reads the SQL in supabase/migrations and returns a list of privacy problems.
// Used by schema-rules.test.mjs (on your real migrations) and schema-rules-checker.test.mjs (on bad examples,
// so the rules themselves are tested). It is a plain-text check, not a SQL parser, so it errs on the side of
// complaining: if it flags something you did on purpose, make the SQL explicit rather than loosening the test.

/**
 * Split SQL into statements. Comments are removed, and the inside of string literals and $$ bodies is blanked,
 * so words in comments and messages never count. Quoted names ("Notes") are kept.
 */
export function statements(sql) {
  const out = [];
  let cur = "";
  const n = sql.length;
  let i = 0;
  const push = () => {
    const s = cur.replace(/\s+/g, " ").trim();
    if (s) out.push(s);
    cur = "";
  };
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === "-" && d === "-") {
      while (i < n && sql[i] !== "\n") i++;
      cur += " ";
    } else if (c === "/" && d === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      cur += " ";
    } else if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      cur += "''";
      i = j + 1;
    } else if (c === "$" && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64))[0];
      const end = sql.indexOf(tag, i + tag.length);
      cur += `${tag}${tag}`;
      i = end === -1 ? n : end + tag.length;
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && !(sql[j] === '"' && sql[j + 1] !== '"')) j += sql[j] === '"' ? 2 : 1;
      cur += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === ";") {
      push();
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  push();
  return out;
}

const NAME = String.raw`(?:"((?:[^"]|"")+)"|([a-z_][a-z0-9_$]*))`;
// optional schema, then the name:  public.notes  "public"."Notes"  notes
const QUALIFIED = String.raw`(?:${NAME}\s*\.\s*)?${NAME}`;

/** [schema|null, name] from the four capture groups of QUALIFIED starting at index `at` of a match. */
function qualified(m, at) {
  const schema = m[at] ?? m[at + 1] ?? null;
  const name = m[at + 2] ?? m[at + 3];
  return [schema ? schema.toLowerCase() : null, String(name).replace(/""/g, '"').toLowerCase()];
}

const isPublicSchema = (schema) => schema === null || schema === "public";

/** What the migrations create: tables and views in the public schema. */
export function relations(sql) {
  const tables = [];
  const views = [];
  for (const st of statements(sql)) {
    let m = new RegExp(`^create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${QUALIFIED}`, "i").exec(st);
    if (m) {
      const [schema, name] = qualified(m, 1);
      if (isPublicSchema(schema)) tables.push(name);
      continue;
    }
    m = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:(?:temp|temporary)\\s+)?(?:recursive\\s+)?(materialized\\s+)?view\\s+(?:if\\s+not\\s+exists\\s+)?${QUALIFIED}`, "i").exec(st);
    if (m) {
      const [schema, name] = qualified(m, 2);
      if (isPublicSchema(schema)) views.push({ name, materialized: Boolean(m[1]), invoker: /\bwith\s*\([^)]*\bsecurity_invoker\s*(?:=\s*)?(?:true|on|1)\b/i.test(st) });
    }
  }
  return { tables: [...new Set(tables)], views };
}


/** Splits on commas that are not inside brackets. */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const c of text) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/**
 * How `column` of `table` is tied to the sign-in user: "cascade" (the row goes with the account), "set null" (the row
 * stays, without the person), "other" (tied, but in a way that blocks deleting the account), "none", or null when the
 * column cannot be found in the migrations.
 */
export function ownerLink(sql, table, column) {
  const col = column.toLowerCase();
  const rules = [];
  let found = false;
  const read = (text) => {
    const ref = /\breferences\s+("?[a-z_][\w$]*"?(?:\s*\.\s*"?[a-z_][\w$]*"?)?)/i.exec(text);
    const target = ref?.[1].replace(/["\s]/g, "").toLowerCase();
    if (!["auth.users", "public.profiles", "profiles"].includes(target)) return;
    rules.push(/\bon\s+delete\s+cascade\b/i.test(text) ? "cascade" : /\bon\s+delete\s+set\s+null\b/i.test(text) ? "set null" : "other");
  };
  const tableRule = (text) => {
    const fk = /\bforeign\s+key\s*\(\s*"?([\w$]+)"?\s*\)/i.exec(text);
    if (fk?.[1].toLowerCase() === col) read(text);
  };
  for (const st of statements(sql)) {
    let m = new RegExp(`^create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${QUALIFIED}\\s*\\(`, "i").exec(st);
    if (m) {
      const [schema, name] = qualified(m, 1);
      if (!isPublicSchema(schema) || name !== table) continue;
      for (const part of splitTop(st.slice(m[0].length, st.lastIndexOf(")")))) {
        if (part.replace(/^"/, "").split(/["\s]/)[0].toLowerCase() === col) {
          found = true;
          read(part);
        } else tableRule(part);
      }
      continue;
    }
    m = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${QUALIFIED}\\s+`, "i").exec(st);
    if (!m) continue;
    const [schema, name] = qualified(m, 1);
    if (!isPublicSchema(schema) || name !== table) continue;
    for (const part of splitTop(st.slice(m[0].length))) {
      const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?"?([\w$]+)"?/i.exec(part);
      if (add?.[1].toLowerCase() === col) {
        found = true;
        read(part);
      } else tableRule(part);
    }
  }
  if (rules.includes("other")) return "other";
  return rules[0] ?? (found ? "none" : null);
}

/**
 * Tables whose rows go with the account, but that "delete my account" does not know about (it needs the list when the
 * app shares its Supabase project with other apps), and storage buckets it does not empty.
 * @param {string} sql all migrations joined @param {{ table: string, ownerColumn?: string }[]} isolation
 * @param {string} preDelete the text of src/lib/account/pre-delete.ts
 */
export function deletionGaps(sql, isolation, preDelete) {
  const problems = [];
  const tables = /ACCOUNT_DATA_TABLES[^=]*=\s*\[([\s\S]*?)\n?\];/.exec(preDelete)?.[1] ?? "";
  const buckets = /USER_FILE_BUCKETS[^=]*=\s*\[([\s\S]*?)\]/.exec(preDelete)?.[1] ?? "";
  for (const { table, ownerColumn } of isolation) {
    if (!ownerColumn || ownerLink(sql, String(table).toLowerCase(), ownerColumn) !== "cascade") continue;
    if (!new RegExp(`table:\\s*["'\`]${table}["'\`]`).test(tables)) {
      problems.push(`add { table: "${table}", column: "${ownerColumn}" } to ACCOUNT_DATA_TABLES in src/lib/account/pre-delete.ts, or "delete my account" leaves those rows behind when the app shares its Supabase project`);
    }
  }
  const text = sql.replace(/--[^\n]*/g, "");
  for (const m of text.matchAll(/\binsert\s+into\s+storage\s*\.\s*buckets\b[^;]*?\bvalues\s*\(\s*'([^']+)'/gi)) {
    if (!new RegExp(`["'\`]${m[1].replace(/[^\w-]/g, ".")}["'\`]`).test(buckets)) {
      problems.push(`add "${m[1]}" to USER_FILE_BUCKETS in src/lib/account/pre-delete.ts, or deleting an account leaves the person's files behind`);
    }
  }
  return problems;
}

/** Roles named after the last ` to ` or ` from `. */
function rolesAfter(st, word) {
  const idx = st.toLowerCase().lastIndexOf(` ${word} `);
  if (idx === -1) return [];
  return st
    .slice(idx + word.length + 2)
    .replace(/\bwith\s+grant\s+option\b/i, "")
    .replace(/\bgranted\s+by\b.*$/i, "")
    .replace(/\bcascade\b|\brestrict\b/gi, "")
    .split(",")
    .map((r) => r.replace(/^\s*group\s+/i, "").replace(/"/g, "").trim().toLowerCase())
    .filter(Boolean);
}

/** Roles a grant is given to, from the text after its last " to ". */
function grantedTo(st) {
  return rolesAfter(st, "to");
}

/** Table names in a grant or revoke, lowercase, public schema only. `["*"]` means every table in public. */
function tablesInPrivilege(st, word) {
  if (new RegExp(`\\bon\\s+all\\s+tables\\s+in\\s+schema\\s+(?:"public"|public)\\b`, "i").test(st)) return ["*"];
  if (/\bon\s+(?:schema|function|procedure|routine|sequence|type|domain)\b/i.test(st)) return [];
  const on = new RegExp(`\\bon\\s+(?:table\\s+)?([\\s\\S]+?)\\s+${word}\\s+`, "i").exec(st);
  if (!on) return [];
  const names = [];
  const re = new RegExp(QUALIFIED, "gi");
  for (const m of on[1].matchAll(re)) {
    const [schema, name] = qualified(m, 1);
    if (name && isPublicSchema(schema)) names.push(name);
  }
  return names;
}

/**
 * Cron schedules in the migrations (including inside `do $$` bodies, which `statements()` blanks).
 * A minute field that is not one number runs more than once an hour.
 * @returns {{ name: string, schedule: string }[]}
 */
function cronJobs(sql) {
  const text = sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const jobs = [];
  const re = /cron\.schedule\w*\s*\(\s*'+\s*([^']*?)\s*'+\s*,\s*'+\s*([^']*?)\s*'+/gi;
  for (const m of text.matchAll(re)) jobs.push({ name: m[1], schedule: m[2] });
  return jobs;
}

/**
 * @param {string} sql        all migrations joined
 * @param {{table: string}[]} isolation  parsed supabase/isolation.json
 * @returns {string[]}        one plain-English line per problem
 */
export function findProblems(sql, isolation = []) {
  const problems = [];
  const sts = statements(sql);
  const { tables, views } = relations(sql);

  // 1. Every table: RLS on, and listed in isolation.json.
  for (const table of tables) {
    const rls = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${QUALIFIED}\\s+enable\\s+row\\s+level\\s+security\\b`, "i");
    const has = sts.some((st) => {
      const m = rls.exec(st);
      if (!m) return false;
      const [schema, name] = qualified(m, 1);
      return isPublicSchema(schema) && name === table;
    });
    if (!has) problems.push(`public.${table} needs: alter table public.${table} enable row level security;`);
    if (!isolation.some((e) => String(e.table).toLowerCase() === table)) {
      problems.push(`add { "table": "${table}", "ownerColumn": "..." } to supabase/isolation.json so verify tests it`);
    }
    const owner = isolation.find((e) => String(e.table).toLowerCase() === table)?.ownerColumn;
    // A column called "id" that points nowhere belongs to a log, not to a person.
    const link = owner ? ownerLink(sql, table, owner) : null;
    if (link === "none" && owner !== "id") {
      problems.push(`public.${table}.${owner} is not tied to the sign-in user, so its rows stay for ever after "delete my account". Write: ${owner} uuid references auth.users on delete cascade`);
    } else if (link === "other") {
      problems.push(`public.${table}.${owner} points at the sign-in user without "on delete cascade", so nobody with rows there can delete their account. Add: on delete cascade`);
    }
  }
  for (const st of sts) {
    if (/^alter\s+table\b.*\b(?:disable|no\s+force)\s+row\s+level\s+security\b/i.test(st)) {
      problems.push(`row level security must never be switched off: ${st.slice(0, 80)}`);
    }
  }

  // 2. Views ignore the privacy rules of their tables unless they run as the person asking.
  for (const v of views) {
    if (v.materialized) {
      problems.push(`public.${v.name} is a materialized view. These can not follow privacy rules, so every signed-in person could read all of it. Use a normal view or a table.`);
    } else if (!v.invoker) {
      problems.push(`public.${v.name} is a view without "with (security_invoker = true)". Without it the view skips the privacy rules of its tables and shows every row.`);
    } else if (!isolation.some((e) => String(e.table).toLowerCase() === v.name)) {
      problems.push(`add { "table": "${v.name}", "ownerColumn": "..." } to supabase/isolation.json so verify tests the view`);
    }
  }
  for (const entry of isolation) {
    const name = String(entry.table).toLowerCase();
    if (!tables.includes(name) && !views.some((v) => v.name === name)) {
      problems.push(`isolation.json lists ${entry.table}, but no migration creates it`);
    }
  }

  // 3. Nothing is opened to visitors who are not signed in.
  for (const st of sts) {
    if (/^(?:alter\s+default\s+privileges\b.*\bgrant\b|grant\b)/i.test(st)) {
      const bad = grantedTo(st).filter((r) => r === "anon" || r === "public");
      if (bad.length > 0) problems.push(`a grant is given to ${bad.join(", ")}, which includes visitors who are not signed in: ${st.slice(0, 90)}`);
    }
    const policy = new RegExp(`^create\\s+policy\\s+${NAME}\\s+on\\s+`, "i").exec(st);
    if (policy) {
      const name = policy[1] ?? policy[2];
      const head = st.replace(/"(?:[^"]|"")*"/g, '"x"').split(/\s+(?:using|with\s+check)\b/i)[0];
      const to = /\bto\s+(.+)$/i.exec(head);
      const roles = to ? to[1].split(",").map((r) => r.replace(/"/g, "").trim().toLowerCase()) : [];
      if (roles.length === 0) {
        problems.push(`policy "${name}" has no "to" part, so it applies to everyone including visitors who are not signed in. Add: to authenticated`);
      } else if (!roles.every((r) => r === "authenticated" || r === "service_role")) {
        problems.push(`policy "${name}" is given to ${roles.join(", ")}. Policies may only name authenticated (or service_role)`);
      }
      // A rule that is just "true" lets every signed-in person do it to everyone's rows.
      const table = qualified(new RegExp(`\\bon\\s+${QUALIFIED}`, "i").exec(st) ?? [], 1)[1];
      const shared = isolation.some((e) => String(e.table).toLowerCase() === table && e.sharedRead);
      const readOnly = /\bfor\s+select\b/i.test(head);
      const narrows = /\bas\s+restrictive\b/i.test(head); // these can only take away, so "true" opens nothing
      if (!narrows && /\b(?:using|with\s+check)\s*\(\s*\(*\s*true\s*\)/i.test(st) && !(shared && readOnly) && !(roles.length > 0 && roles.every((r) => r === "service_role"))) {
        problems.push(`policy "${name}" allows everything (its rule is just "true"), so every signed-in person can use everyone's rows. Limit it to the owner: user_id = (select auth.uid())${readOnly ? '. If everyone may read this table, add "sharedRead": true to its line in supabase/isolation.json' : ""}`);
      }
    }
  }

  // 3b. Signed-in people may write only the profile columns listed one by one. A grant on the whole table would let
  //     anyone make themselves admin.
  for (const st of sts) {
    if (!/^grant\b/i.test(st) || !grantedTo(st).includes("authenticated")) continue;
    const names = tablesInPrivilege(st, "to");
    if (!names.includes("profiles") && !names.includes("*")) continue;
    const what = splitTop(st.slice(5, st.search(/\son\s/i))).map((p) => p.trim().toLowerCase());
    if (what.some((p) => /^(?:insert|update|all(?:\s+privileges)?)$/.test(p))) {
      problems.push(`a grant lets signed-in people write every column of public.profiles, is_admin included: ${st.slice(0, 90)}. Name the columns: grant update (display_name, bio, your_column) on public.profiles to authenticated`);
    }
    if (what.some((p) => /\bis_admin\b/.test(p) && /^(?:insert|update|all)/.test(p))) problems.push("a grant lets signed-in people change is_admin on their own profile");
  }

  // 4. Security definer functions run with their owner's power, so nobody but the server key may call them.
  //    One kind is different: a function without arguments that a policy asks for the ids the signed-in person may see
  //    (team_id in (select public.my_team_ids())). It can only answer about the caller, and signed-in people must be able
  //    to run it, or the policy fails.
  const policies = sts.filter((st) => /^(?:create|alter)\s+policy\b/i.test(st));
  for (const st of sts) {
    const m = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?function\\s+${QUALIFIED}\\s*\\(`, "i").exec(st);
    if (!m || !/\bsecurity\s+definer\b/i.test(st)) continue;
    const [schema, name] = qualified(m, 1);
    if (!/\bset\s+search_path\s*=\s*''/i.test(st)) problems.push(`function ${name}: security definer functions need: set search_path = ''`);
    const revoked = new Set();
    for (const r of sts) {
      const rm = new RegExp(`^revoke\\s+(?:all|execute)\\b.*?\\bon\\s+function\\s+${QUALIFIED}\\s*\\(`, "i").exec(r);
      if (!rm) continue;
      const [rs, rn] = qualified(rm, 1);
      if (rn !== name || !isPublicSchema(rs) || !isPublicSchema(schema)) continue;
      const from = /\bfrom\s+(.+)$/i.exec(r);
      for (const role of (from?.[1] ?? "").split(",")) revoked.add(role.replace(/"/g, "").trim().toLowerCase());
    }
    const noArguments = /^\s*\)/.test(st.slice(m[0].length));
    const inPolicy = noArguments && policies.some((p) => new RegExp(`\\bselect\\s+(?:\\w+\\s*\\.\\s*)?${name.replace(/[^\w]/g, ".")}\\s*\\(\\s*\\)`, "i").test(p));
    const closed = inPolicy ? ["public", "anon"] : ["public", "anon", "authenticated"];
    const missing = closed.filter((role) => !revoked.has(role));
    if (missing.length > 0) {
      problems.push(`function ${name} is security definer but is still callable by ${missing.join(", ")}. Add: revoke execute on function public.${name}(${noArguments ? "" : "..."}) from ${closed.join(", ")};`);
    }
    if (inPolicy && !sts.some((s) => /^grant\s+(?:all|execute)\b/i.test(s) && new RegExp(`\\bfunction\\s+[^;]*\\b${name}\\s*\\(`, "i").test(s) && grantedTo(s).includes("authenticated"))) {
      problems.push(`function ${name} is used in a policy, so signed-in people must be able to run it. Add: grant execute on function public.${name}() to authenticated;`);
    }
  }

  // 5. Policies run their condition once per row. A bare auth.uid() / auth.jwt() or a function called with a column
  //    (has_access(library_id)) runs again for every row: thousands of rows means seconds per query. Wrap auth calls
  //    in a subselect, and check membership as  col in (select public.my_allowed_ids())  so Postgres runs it once.
  //    A policy that a later migration makes again (a file that has run is never edited) is judged by the last one.
  const policyOn = (st, verb) => {
    const m = new RegExp(`^${verb}\\s+policy\\s+${NAME}\\s+on\\s+(?:only\\s+)?([\\w".]+)`, "i").exec(st);
    return m && { name: m[1] ?? m[2], table: m[3].replace(/"/g, "").toLowerCase() };
  };
  for (const [at, st] of sts.entries()) {
    const policy = policyOn(st, "(?:create|alter)");
    if (!policy) continue;
    const { name } = policy;
    const madeAgain = sts.slice(at + 1).some((later) => {
      const p = policyOn(later, "create");
      return p && p.name === name && p.table === policy.table;
    });
    if (madeAgain) continue;
    const cond = st.replace(/"(?:[^"]|"")*"/g, '"x"').split(/\s+(?:using|with\s+check)\b/i).slice(1).join(" ");
    for (const m of cond.matchAll(/\bauth\s*\.\s*(uid|jwt|role|email)\s*\(\s*\)/gi)) {
      const before = cond.slice(0, m.index).replace(/\s+/g, " ").trimEnd().toLowerCase();
      if (!/\(\s?select$/.test(before)) {
        problems.push(`policy "${name}" calls auth.${m[1].toLowerCase()}() once per row. Write (select auth.${m[1].toLowerCase()}()) so it runs once per query.`);
        break;
      }
    }
    for (const m of cond.matchAll(/\b([a-z_][a-z0-9_]*\s*\.\s*)?([a-z_][a-z0-9_]*)\s*\(\s*([a-z_][a-z0-9_]*)\s*(?:,[^)]*)?\)/gi)) {
      const fn = m[2].toLowerCase();
      if (["coalesce", "lower", "upper", "exists", "any", "all", "in", "select", "and", "or", "not", "using", "check"].includes(fn)) continue;
      if (m[1] && /^auth\s*\.$/i.test(m[1].trim())) continue;
      problems.push(`policy "${name}" calls ${fn}(${m[3]}) once per row. Check it as  ${m[3]} in (select public.my_allowed_ids())  with a stable security definer function without arguments that returns the ids the signed-in person may use.`);
      break;
    }
  }

  // 6. Every table names who may use it. From 30 Oct 2026 Supabase does not grant new public tables
  // to anon, authenticated or service_role. A missing grant fails before any privacy rule runs.
  const serviceRole = new Set();
  const authenticated = new Set();
  const authenticatedRevoked = new Set();
  let serviceRoleAll = false;
  let authenticatedAll = false;
  let authenticatedRevokedAll = false;
  for (const st of sts) {
    if (/^grant\b/i.test(st)) {
      const roles = grantedTo(st);
      const names = tablesInPrivilege(st, "to");
      const all = names.includes("*");
      if (roles.includes("service_role")) {
        if (all) serviceRoleAll = true;
        for (const name of names) if (name !== "*") serviceRole.add(name);
      }
      if (roles.includes("authenticated")) {
        if (all) authenticatedAll = true;
        for (const name of names) if (name !== "*") authenticated.add(name);
      }
    } else if (/^revoke\s+all\b/i.test(st) && rolesAfter(st, "from").includes("authenticated")) {
      const names = tablesInPrivilege(st, "from");
      if (names.includes("*")) authenticatedRevokedAll = true;
      for (const name of names) if (name !== "*") authenticatedRevoked.add(name);
    }
  }
  for (const table of tables) {
    const hasService = serviceRoleAll || serviceRole.has(table);
    const hasAuth = authenticatedAll || authenticated.has(table) || authenticatedRevokedAll || authenticatedRevoked.has(table);
    if (hasService && hasAuth) continue;
    const missing = [hasService ? "" : "service_role", hasAuth ? "" : "authenticated"].filter(Boolean).join(" and ");
    problems.push(
      `public.${table} has no explicit grant for ${missing}. From 30 Oct 2026 Supabase does not grant new public tables for you. Add \`grant ... on public.${table} to service_role\`, and either grant signed-in people the privileges they need or \`revoke all on public.${table} from authenticated\` for a server-only table.`
    );
  }

  // 7. A database job that runs more than once an hour spends the shared project's disk IO budget.
  for (const job of cronJobs(sql)) {
    const minute = job.schedule.trim().split(/\s+/)[0] ?? "";
    if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59) {
      problems.push(
        `cron job "${job.name}" runs more than once an hour (${job.schedule}). On a shared database that burns the disk IO budget. Run it at most hourly, or move the work into the app.`
      );
    }
  }

  return problems;
}
