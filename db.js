// VoxTheBoxTheCallingPilot — data store.
//
// Postgres when DATABASE_URL is set (Render), otherwise a local SQLite
// file (local testing only). Same tables and same function shapes on
// both backends. Nothing secret lives here; passwords are scrypt-hashed
// by server.js before they reach these functions.

const path = require("path");
const crypto = require("crypto");

const DATABASE_URL = process.env.DATABASE_URL || "";
const usePostgres = Boolean(DATABASE_URL);

let pgPool = null;
let sqliteDb = null;

const TABLES_SQL = {
  users: `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, business_name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, created_at TEXT NOT NULL,
    subscription_status TEXT NOT NULL DEFAULT 'trial',
    billing_period TEXT, agent_count INTEGER NOT NULL DEFAULT 0,
    stripe_subscription_id TEXT, stripe_customer_id TEXT)`,
  agents: `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, name TEXT NOT NULL,
    email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL, deactivated_at TEXT,
    proration_owed_cents INTEGER, proration_credit_cents INTEGER,
    work_minutes INTEGER NOT NULL DEFAULT 0)`,
  orders: `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0,
    stripe_session_id TEXT, stripe_subscription_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    paid_at TEXT, released_at TEXT, details_json TEXT NOT NULL DEFAULT '{}')`,
  leads: `CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, name TEXT NOT NULL,
    phone TEXT, email TEXT, source TEXT NOT NULL DEFAULT 'import',
    status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL)`,
  settings: `CREATE TABLE IF NOT EXISTS settings (
    customer_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL DEFAULT '""',
    PRIMARY KEY (customer_id, key))`,
  visits: `CREATE TABLE IF NOT EXISTS visits (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, referrer TEXT,
    user_agent TEXT, ip_hash TEXT, is_bot INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL)`,
  lead_pages: `CREATE TABLE IF NOT EXISTS lead_pages (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, call_id TEXT NOT NULL,
    name TEXT, phone TEXT, email TEXT, notes TEXT, outcome TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'call_auto_build', created_at TEXT NOT NULL,
    UNIQUE (customer_id, call_id))`,
  calls: `CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, direction TEXT NOT NULL,
    from_number TEXT, to_number TEXT, name TEXT, status TEXT NOT NULL DEFAULT 'initiated',
    duration_seconds INTEGER NOT NULL DEFAULT 0, outcome TEXT, notes TEXT,
    carrier_call_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  recordings: `CREATE TABLE IF NOT EXISTS recordings (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, call_id TEXT,
    carrier_call_id TEXT, recording_id TEXT UNIQUE, url TEXT,
    format TEXT, channels TEXT, duration_seconds INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'saved', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  contacts: `CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY, name TEXT, business TEXT, email TEXT NOT NULL,
    phone TEXT, message TEXT, created_at TEXT NOT NULL)`,
  referral_codes: `CREATE TABLE IF NOT EXISTS referral_codes (
    id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
    referrer_name TEXT NOT NULL, referrer_email TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
  referrals: `CREATE TABLE IF NOT EXISTS referrals (
    id TEXT PRIMARY KEY, code TEXT NOT NULL,
    referrer_name TEXT, referrer_email TEXT,
    referred_customer_id TEXT NOT NULL UNIQUE, referred_email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', lock_source TEXT, created_at TEXT NOT NULL)`,
  dnc_numbers: `CREATE TABLE IF NOT EXISTS dnc_numbers (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, phone_norm TEXT NOT NULL,
    phone TEXT, reason TEXT, created_at TEXT NOT NULL,
    UNIQUE (customer_id, phone_norm))`,
  callbacks: `CREATE TABLE IF NOT EXISTS callbacks (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, phone TEXT, name TEXT,
    reason TEXT, skill TEXT, due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', call_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  queues: `CREATE TABLE IF NOT EXISTS queues (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, name TEXT NOT NULL,
    skill TEXT, priority INTEGER NOT NULL DEFAULT 5,
    virtual_hold INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
  queue_entries: `CREATE TABLE IF NOT EXISTS queue_entries (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, queue_id TEXT,
    phone TEXT, name TEXT, skill TEXT, priority INTEGER NOT NULL DEFAULT 5,
    status TEXT NOT NULL DEFAULT 'waiting', assigned_agent_id TEXT,
    callback_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  agent_skills: `CREATE TABLE IF NOT EXISTS agent_skills (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    skill TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 1,
    UNIQUE (customer_id, agent_id, skill))`,
  inbox_messages: `CREATE TABLE IF NOT EXISTS inbox_messages (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, channel TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'inbound', from_addr TEXT, to_addr TEXT,
    subject TEXT, body TEXT, status TEXT NOT NULL DEFAULT 'new',
    carrier_id TEXT, lead_id TEXT, assigned_agent_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  vox_records: `CREATE TABLE IF NOT EXISTS vox_records (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, kind TEXT NOT NULL,
    ref_id TEXT, status TEXT NOT NULL DEFAULT 'active', data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  referral_ledger: `CREATE TABLE IF NOT EXISTS referral_ledger (
    id TEXT PRIMARY KEY, referral_id TEXT NOT NULL, code TEXT NOT NULL,
    referred_customer_id TEXT NOT NULL, referred_email TEXT NOT NULL,
    month_number INTEGER NOT NULL, paid_amount_cents INTEGER NOT NULL,
    owed_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'owed',
    source_ref TEXT UNIQUE, stripe_invoice_id TEXT, payment_intent_id TEXT,
    payout_method TEXT, created_at TEXT NOT NULL, paid_at TEXT)`,
};

function newId(prefix) {
  return prefix + "_" + crypto.randomBytes(9).toString("base64url");
}

function toOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerId: row.customer_id,
    kind: row.kind,
    status: row.status,
    paid: row.paid === 1 || row.paid === true,
    stripeSessionId: row.stripe_session_id || null,
    stripeSubscriptionId: row.stripe_subscription_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    paidAt: row.paid_at || null,
    releasedAt: row.released_at || null,
    details: JSON.parse(row.details_json || "{}"),
  };
}

function toAgent(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerId: row.customer_id,
    name: row.name,
    email: row.email,
    status: row.status,
    createdAt: row.created_at,
    deactivatedAt: row.deactivated_at || null,
    prorationOwedCents: row.proration_owed_cents,
    prorationCreditCents: row.proration_credit_cents,
    workMinutes: row.work_minutes || 0,
  };
}

async function init() {
  if (usePostgres) {
    const { Pool } = require("pg");
    pgPool = new Pool({ connectionString: DATABASE_URL });
    for (const sql of Object.values(TABLES_SQL)) await pgPool.query(sql);
    await pgPool.query("ALTER TABLE referrals ADD COLUMN IF NOT EXISTS lock_source TEXT");
    await pgPool.query("ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS payout_method TEXT");
  } else {
    const { DatabaseSync } = require("node:sqlite");
    const file = process.env.SQLITE_FILE || path.join(__dirname, "data.sqlite");
    sqliteDb = new DatabaseSync(file);
    for (const sql of Object.values(TABLES_SQL)) sqliteDb.exec(sql);
    for (const [table,col] of [["referrals","lock_source"],["referral_ledger","payout_method"]]) {
      const cols=sqliteDb.prepare("PRAGMA table_info("+table+")").all().map(r=>r.name);
      if(!cols.includes(col)) sqliteDb.exec("ALTER TABLE "+table+" ADD COLUMN "+col+" TEXT");
    }
  }
}

function dbKind() {
  return usePostgres ? "postgres" : "sqlite";
}

// --- tiny query helpers -------------------------------------------------
async function pgQuery(sql, params) {
  return pgPool.query(sql, params);
}

function sqlRows(sql, params) {
  return sqliteDb.prepare(sql).all(...params);
}

function sqlRow(sql, params) {
  return sqliteDb.prepare(sql).get(...params) || null;
}

function sqlRun(sql, params) {
  sqliteDb.prepare(sql).run(...params);
}

// --- users --------------------------------------------------------------
async function createUser({ businessName, email, passwordHash }) {
  const id = newId("cus");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery(
      "INSERT INTO users (id, business_name, email, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)",
      [id, businessName, email, passwordHash, now]
    );
  } else {
    sqlRun("INSERT INTO users (id, business_name, email, password_hash, created_at) VALUES (?,?,?,?,?)",
      [id, businessName, email, passwordHash, now]);
  }
  return { id, businessName, email, createdAt: now, subscriptionStatus: "trial", billingPeriod: null, agentCount: 0 };
}

async function findUserByEmail(email) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM users WHERE email = $1", [email])).rows[0]
    : sqlRow("SELECT * FROM users WHERE email = ?", [email]);
  if (!row) return null;
  return {
    id: row.id, businessName: row.business_name, email: row.email,
    passwordHash: row.password_hash, createdAt: row.created_at,
    subscriptionStatus: row.subscription_status, billingPeriod: row.billing_period,
    agentCount: row.agent_count, stripeSubscriptionId: row.stripe_subscription_id,
    stripeCustomerId: row.stripe_customer_id,
  };
}

async function getUserById(id) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM users WHERE id = $1", [id])).rows[0]
    : sqlRow("SELECT * FROM users WHERE id = ?", [id]);
  if (!row) return null;
  return {
    id: row.id, businessName: row.business_name, email: row.email,
    createdAt: row.created_at, subscriptionStatus: row.subscription_status,
    billingPeriod: row.billing_period, agentCount: row.agent_count,
    stripeSubscriptionId: row.stripe_subscription_id,
    stripeCustomerId: row.stripe_customer_id,
  };
}

async function listUsers() {
  const rows = usePostgres
    ? (await pgQuery("SELECT id, business_name, email, created_at, subscription_status, billing_period, agent_count FROM users ORDER BY created_at")).rows
    : sqlRows("SELECT id, business_name, email, created_at, subscription_status, billing_period, agent_count FROM users ORDER BY created_at", []);
  return rows.map((r) => ({
    id: r.id, businessName: r.business_name, email: r.email, createdAt: r.created_at,
    subscriptionStatus: r.subscription_status, billingPeriod: r.billing_period, agentCount: r.agent_count,
  }));
}

async function updateUserSubscription(id, change) {
  if (usePostgres) {
    await pgQuery(
      "UPDATE users SET subscription_status = $1, billing_period = $2, agent_count = $3, stripe_subscription_id = COALESCE($4, stripe_subscription_id), stripe_customer_id = COALESCE($5, stripe_customer_id) WHERE id = $6",
      [change.status, change.billingPeriod, change.agentCount, change.stripeSubscriptionId || null, change.stripeCustomerId || null, id]
    );
  } else {
    sqlRun(
      "UPDATE users SET subscription_status = ?, billing_period = ?, agent_count = ?, stripe_subscription_id = COALESCE(?, stripe_subscription_id), stripe_customer_id = COALESCE(?, stripe_customer_id) WHERE id = ?",
      [change.status, change.billingPeriod, change.agentCount, change.stripeSubscriptionId || null, change.stripeCustomerId || null, id]
    );
  }
}

// --- agents -------------------------------------------------------------
async function listAgents(customerId) {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM agents WHERE customer_id = $1 ORDER BY created_at", [customerId])).rows
    : sqlRows("SELECT * FROM agents WHERE customer_id = ? ORDER BY created_at", [customerId]);
  return rows.map(toAgent);
}

async function createAgent(customerId, { name, email }) {
  const id = newId("agt");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery("INSERT INTO agents (id, customer_id, name, email, created_at) VALUES ($1,$2,$3,$4,$5)",
      [id, customerId, name, email, now]);
  } else {
    sqlRun("INSERT INTO agents (id, customer_id, name, email, created_at) VALUES (?,?,?,?,?)",
      [id, customerId, name, email, now]);
  }
  return { id, customerId, name, email, status: "active", createdAt: now, workMinutes: 0 };
}

async function getAgent(customerId, agentId) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM agents WHERE id = $1 AND customer_id = $2", [agentId, customerId])).rows[0]
    : sqlRow("SELECT * FROM agents WHERE id = ? AND customer_id = ?", [agentId, customerId]);
  return toAgent(row);
}

async function updateAgent(customerId, agentId, patch) {
  const sets = [];
  const params = [];
  let i = 1;
  const ph = () => (usePostgres ? "$" + i++ : "?");
  if (patch.status !== undefined) { sets.push("status = " + ph()); params.push(patch.status); }
  if (patch.deactivatedAt !== undefined) { sets.push("deactivated_at = " + ph()); params.push(patch.deactivatedAt); }
  if (patch.prorationOwedCents !== undefined) { sets.push("proration_owed_cents = " + ph()); params.push(patch.prorationOwedCents); }
  if (patch.prorationCreditCents !== undefined) { sets.push("proration_credit_cents = " + ph()); params.push(patch.prorationCreditCents); }
  if (patch.workMinutes !== undefined) { sets.push("work_minutes = " + ph()); params.push(patch.workMinutes); }
  if (!sets.length) return getAgent(customerId, agentId);
  params.push(agentId, customerId);
  const sql = `UPDATE agents SET ${sets.join(", ")} WHERE id = ${ph()} AND customer_id = ${ph()}`;
  if (usePostgres) await pgQuery(sql, params); else sqlRun(sql, params);
  return getAgent(customerId, agentId);
}

async function deleteAgent(customerId, agentId) {
  if (usePostgres) await pgQuery("DELETE FROM agents WHERE id = $1 AND customer_id = $2", [agentId, customerId]);
  else sqlRun("DELETE FROM agents WHERE id = ? AND customer_id = ?", [agentId, customerId]);
}

// --- orders -------------------------------------------------------------
async function createOrder({ customerId, kind, details }) {
  const id = newId("ord");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery(
      "INSERT INTO orders (id, customer_id, kind, status, paid, created_at, updated_at, details_json) VALUES ($1,$2,$3,'awaiting_payment',0,$4,$4,$5)",
      [id, customerId, kind, now, JSON.stringify(details)]
    );
  } else {
    sqlRun(
      "INSERT INTO orders (id, customer_id, kind, status, paid, created_at, updated_at, details_json) VALUES (?,?,?,'awaiting_payment',0,?,?,?)",
      [id, customerId, kind, now, now, JSON.stringify(details)]
    );
  }
  return { id, customerId, kind, status: "awaiting_payment", paid: false, createdAt: now, updatedAt: now, details };
}

async function findOrderBySessionId(sessionId) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM orders WHERE stripe_session_id = $1", [sessionId])).rows[0]
    : sqlRow("SELECT * FROM orders WHERE stripe_session_id = ?", [sessionId]);
  return toOrder(row);
}

async function findOrderById(id) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM orders WHERE id = $1", [id])).rows[0]
    : sqlRow("SELECT * FROM orders WHERE id = ?", [id]);
  return toOrder(row);
}

async function ordersForCustomer(customerId) {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC", [customerId])).rows
    : sqlRows("SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC", [customerId]);
  return rows.map(toOrder);
}

async function allOrders() {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM orders ORDER BY created_at DESC")).rows
    : sqlRows("SELECT * FROM orders ORDER BY created_at DESC", []);
  return rows.map(toOrder);
}

async function updateOrder(id, patch) {
  const sets = [];
  const params = [];
  let i = 1;
  const ph = () => (usePostgres ? "$" + i++ : "?");
  if (patch.status !== undefined) { sets.push("status = " + ph()); params.push(patch.status); }
  if (patch.paid !== undefined) { sets.push("paid = " + ph()); params.push(patch.paid ? 1 : 0); }
  if (patch.paidAt !== undefined) { sets.push("paid_at = " + ph()); params.push(patch.paidAt); }
  if (patch.releasedAt !== undefined) { sets.push("released_at = " + ph()); params.push(patch.releasedAt); }
  if (patch.updatedAt !== undefined) { sets.push("updated_at = " + ph()); params.push(patch.updatedAt); }
  if (patch.stripeSessionId !== undefined) { sets.push("stripe_session_id = " + ph()); params.push(patch.stripeSessionId); }
  if (patch.stripeSubscriptionId !== undefined) { sets.push("stripe_subscription_id = " + ph()); params.push(patch.stripeSubscriptionId); }
  if (!sets.length) return findOrderById(id);
  params.push(id);
  const sql = `UPDATE orders SET ${sets.join(", ")} WHERE id = ${ph()}`;
  if (usePostgres) await pgQuery(sql, params); else sqlRun(sql, params);
  return findOrderById(id);
}

// --- leads --------------------------------------------------------------
async function listLeads(customerId) {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM leads WHERE customer_id = $1 ORDER BY created_at DESC", [customerId])).rows
    : sqlRows("SELECT * FROM leads WHERE customer_id = ? ORDER BY created_at DESC", [customerId]);
  return rows.map((r) => ({
    id: r.id, customerId: r.customer_id, name: r.name, phone: r.phone,
    email: r.email, source: r.source, status: r.status, createdAt: r.created_at,
  }));
}

async function addLead(customerId, { name, phone, email, source }) {
  const id = newId("lead");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery("INSERT INTO leads (id, customer_id, name, phone, email, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, customerId, name, phone || null, email || null, source || "import", now]);
  } else {
    sqlRun("INSERT INTO leads (id, customer_id, name, phone, email, source, created_at) VALUES (?,?,?,?,?,?,?)",
      [id, customerId, name, phone || null, email || null, source || "import", now]);
  }
  return { id, customerId, name, phone: phone || null, email: email || null, source: source || "import", status: "new", createdAt: now };
}

// --- lead pages (45-second auto-build; idempotent per call) --------------
function toLeadPage(row) {
  if (!row) return null;
  return {
    id: row.id, customerId: row.customer_id, callId: row.call_id,
    name: row.name, phone: row.phone, email: row.email, notes: row.notes,
    outcome: row.outcome, durationSeconds: row.duration_seconds,
    source: row.source, createdAt: row.created_at,
  };
}

async function findLeadPageByCall(customerId, callId) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM lead_pages WHERE customer_id = $1 AND call_id = $2", [customerId, callId])).rows[0]
    : sqlRow("SELECT * FROM lead_pages WHERE customer_id = ? AND call_id = ?", [customerId, callId]);
  return toLeadPage(row);
}

async function createLeadPageIdempotent(customerId, fields) {
  const existing = await findLeadPageByCall(customerId, fields.callId);
  if (existing) return { leadPage: existing, created: false };
  const id = newId("lp");
  const now = new Date().toISOString();
  const params = [id, customerId, fields.callId, fields.name || null, fields.phone || null,
    fields.email || null, fields.notes || null, fields.outcome || null,
    fields.durationSeconds || 0, fields.source || "call_auto_build", now];
  try {
    if (usePostgres) {
      await pgQuery("INSERT INTO lead_pages (id, customer_id, call_id, name, phone, email, notes, outcome, duration_seconds, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (customer_id, call_id) DO NOTHING", params);
    } else {
      sqlRun("INSERT OR IGNORE INTO lead_pages (id, customer_id, call_id, name, phone, email, notes, outcome, duration_seconds, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", params);
    }
  } catch { /* unique race: fall through to re-read */ }
  const leadPage = await findLeadPageByCall(customerId, fields.callId);
  return { leadPage, created: Boolean(leadPage && leadPage.id === id) };
}

async function listLeadPages(customerId) {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM lead_pages WHERE customer_id = $1 ORDER BY created_at DESC", [customerId])).rows
    : sqlRows("SELECT * FROM lead_pages WHERE customer_id = ? ORDER BY created_at DESC", [customerId]);
  return rows.map(toLeadPage);
}

// --- settings (per customer, e.g. owner ding email) ----------------------
async function getSetting(customerId, key, fallback) {
  const row = usePostgres
    ? (await pgQuery("SELECT value_json FROM settings WHERE customer_id = $1 AND key = $2", [customerId, key])).rows[0]
    : sqlRow("SELECT value_json FROM settings WHERE customer_id = ? AND key = ?", [customerId, key]);
  if (!row) return fallback;
  try { return JSON.parse(row.value_json); } catch { return fallback; }
}

async function setSetting(customerId, key, value) {
  const json = JSON.stringify(value);
  if (usePostgres) {
    await pgQuery(
      "INSERT INTO settings (customer_id, key, value_json) VALUES ($1,$2,$3) ON CONFLICT (customer_id, key) DO UPDATE SET value_json = EXCLUDED.value_json",
      [customerId, key, json]
    );
  } else {
    sqlRun("INSERT INTO settings (customer_id, key, value_json) VALUES (?,?,?) ON CONFLICT(customer_id, key) DO UPDATE SET value_json = excluded.value_json",
      [customerId, key, json]);
  }
  return value;
}

// --- visits + contact submissions (owner alerts) --------------------------
// Visits store a hashed IP only (never a raw IP) for rough unique counts.
async function recordVisit({ path: visitPath, referrer, userAgent, ipHash, isBot }) {
  const id = newId("vis");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery(
      "INSERT INTO visits (id, path, referrer, user_agent, ip_hash, is_bot, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, visitPath, referrer || null, userAgent || null, ipHash || null, isBot ? 1 : 0, now]
    );
  } else {
    sqlRun(
      "INSERT INTO visits (id, path, referrer, user_agent, ip_hash, is_bot, created_at) VALUES (?,?,?,?,?,?,?)",
      [id, visitPath, referrer || null, userAgent || null, ipHash || null, isBot ? 1 : 0, now]
    );
  }
  return { id, createdAt: now };
}

async function visitsSince(iso) {
  const rows = usePostgres
    ? (await pgQuery("SELECT path, referrer, ip_hash, is_bot, created_at FROM visits WHERE created_at > $1 ORDER BY created_at", [iso])).rows
    : sqlRows("SELECT path, referrer, ip_hash, is_bot, created_at FROM visits WHERE created_at > ? ORDER BY created_at", [iso]);
  return rows.map((r) => ({
    path: r.path, referrer: r.referrer, ipHash: r.ip_hash,
    isBot: r.is_bot === 1 || r.is_bot === true, createdAt: r.created_at,
  }));
}

async function createContact({ name, business, email, phone, message }) {
  const id = newId("con");
  const now = new Date().toISOString();
  if (usePostgres) {
    await pgQuery(
      "INSERT INTO contacts (id, name, business, email, phone, message, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, name || null, business || null, email, phone || null, message || null, now]
    );
  } else {
    sqlRun(
      "INSERT INTO contacts (id, name, business, email, phone, message, created_at) VALUES (?,?,?,?,?,?,?)",
      [id, name || null, business || null, email, phone || null, message || null, now]
    );
  }
  return { id, name: name || null, business: business || null, email, phone: phone || null, message: message || null, createdAt: now };
}

async function countContactsSince(iso) {
  const row = usePostgres
    ? (await pgQuery("SELECT COUNT(*) AS n FROM contacts WHERE created_at > $1", [iso])).rows[0]
    : sqlRow("SELECT COUNT(*) AS n FROM contacts WHERE created_at > ?", [iso]);
  return Number(row ? row.n : 0);
}

async function countUsersSince(iso) {
  const row = usePostgres
    ? (await pgQuery("SELECT COUNT(*) AS n FROM users WHERE created_at > $1", [iso])).rows[0]
    : sqlRow("SELECT COUNT(*) AS n FROM users WHERE created_at > ?", [iso]);
  return Number(row ? row.n : 0);
}

async function logCall(customerId, c) {
  const now = new Date().toISOString(); const id = c.id || newId("call");
  const vals=[id,customerId,c.direction||"outbound",c.from||null,c.to||null,c.name||null,c.status||"initiated",c.durationSeconds||0,c.outcome||null,c.notes||null,c.carrierCallId||null,now,now];
  if(usePostgres) await pgQuery("INSERT INTO calls (id,customer_id,direction,from_number,to_number,name,status,duration_seconds,outcome,notes,carrier_call_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,duration_seconds=EXCLUDED.duration_seconds,outcome=EXCLUDED.outcome,updated_at=EXCLUDED.updated_at",vals);
  else sqlRun("INSERT INTO calls (id,customer_id,direction,from_number,to_number,name,status,duration_seconds,outcome,notes,carrier_call_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,duration_seconds=excluded.duration_seconds,outcome=excluded.outcome,updated_at=excluded.updated_at",vals);
  return {id,customerId,...c,createdAt:now};
}
async function listCalls(customerId){
  const rows=usePostgres?(await pgQuery("SELECT * FROM calls WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 500",[customerId])).rows:sqlRows("SELECT * FROM calls WHERE customer_id=? ORDER BY created_at DESC LIMIT 500",[customerId]);
  return rows.map(r=>({id:r.id,direction:r.direction,from:r.from_number,to:r.to_number,caller:r.name||r.to_number||r.from_number,name:r.name,status:r.status,durationSeconds:r.duration_seconds,outcome:r.outcome,notes:r.notes,createdAt:r.created_at}));
}
async function getCall(customerId, id){
  const row=usePostgres?(await pgQuery("SELECT * FROM calls WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM calls WHERE customer_id=? AND id=?",[customerId,id]);
  return row?{id:row.id,customerId:row.customer_id,direction:row.direction,from:row.from_number,to:row.to_number,name:row.name,status:row.status,carrierCallId:row.carrier_call_id}:null;
}
async function findCallByCarrier(carrierCallId){
  if(!carrierCallId) return null;
  const row=usePostgres?(await pgQuery("SELECT * FROM calls WHERE carrier_call_id=$1 OR id=$1 ORDER BY created_at DESC LIMIT 1",[carrierCallId])).rows[0]:sqlRow("SELECT * FROM calls WHERE carrier_call_id=? OR id=? ORDER BY created_at DESC LIMIT 1",[carrierCallId,carrierCallId]);
  return row?{id:row.id,customerId:row.customer_id,direction:row.direction,from:row.from_number,to:row.to_number,name:row.name,status:row.status,carrierCallId:row.carrier_call_id}:null;
}
async function updateCallDisposition(customerId,id,disposition){
  const now=new Date().toISOString();
  if(usePostgres) await pgQuery("UPDATE calls SET outcome=$1,status='completed',updated_at=$2 WHERE customer_id=$3 AND id=$4",[disposition,now,customerId,id]);
  else sqlRun("UPDATE calls SET outcome=?,status='completed',updated_at=? WHERE customer_id=? AND id=?",[disposition,now,customerId,id]);
  return getCall(customerId,id);
}
function toRecording(r){return r?{id:r.id,customerId:r.customer_id,callId:r.call_id,carrierCallId:r.carrier_call_id,recordingId:r.recording_id,url:r.url,format:r.format,channels:r.channels,durationSeconds:r.duration_seconds,status:r.status,createdAt:r.created_at}:null;}
async function saveRecording(customerId, rec){
  const now=new Date().toISOString(); const id=rec.id||newId("rec");
  const vals=[id,customerId,rec.callId||null,rec.carrierCallId||null,rec.recordingId||id,rec.url||null,rec.format||null,rec.channels?String(rec.channels):null,rec.durationSeconds||0,rec.status||"saved",now,now];
  if(usePostgres) await pgQuery("INSERT INTO recordings (id,customer_id,call_id,carrier_call_id,recording_id,url,format,channels,duration_seconds,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (recording_id) DO UPDATE SET url=EXCLUDED.url,format=EXCLUDED.format,duration_seconds=EXCLUDED.duration_seconds,status=EXCLUDED.status,updated_at=EXCLUDED.updated_at",vals);
  else sqlRun("INSERT INTO recordings (id,customer_id,call_id,carrier_call_id,recording_id,url,format,channels,duration_seconds,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(recording_id) DO UPDATE SET url=excluded.url,format=excluded.format,duration_seconds=excluded.duration_seconds,status=excluded.status,updated_at=excluded.updated_at",vals);
  const row=usePostgres?(await pgQuery("SELECT * FROM recordings WHERE recording_id=$1",[vals[4]])).rows[0]:sqlRow("SELECT * FROM recordings WHERE recording_id=?",[vals[4]]);
  return toRecording(row);
}
async function listRecordings(customerId){
  const rows=usePostgres?(await pgQuery("SELECT * FROM recordings WHERE customer_id=$1 ORDER BY created_at DESC",[customerId])).rows:sqlRows("SELECT * FROM recordings WHERE customer_id=? ORDER BY created_at DESC",[customerId]);
  return rows.map(toRecording);
}
async function getRecording(customerId,id){
  const row=usePostgres?(await pgQuery("SELECT * FROM recordings WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM recordings WHERE customer_id=? AND id=?",[customerId,id]);
  return toRecording(row);
}

// --- DNC / callbacks / queues / skills (Five9-parity basics) ---
function normalizePhone(v){ let d=String(v||"").replace(/\D/g,""); if(d.length===11&&d.startsWith("1")) d=d.slice(1); return d; }
async function addDnc(customerId,{phone,reason}){ const norm=normalizePhone(phone); if(norm.length<7) throw Object.assign(new Error("Valid phone required for DNC."),{statusCode:400});
  const id=newId("dnc"),now=new Date().toISOString(),vals=[id,customerId,norm,String(phone),reason||"manual",now];
  if(usePostgres) await pgQuery("INSERT INTO dnc_numbers (id,customer_id,phone_norm,phone,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (customer_id,phone_norm) DO UPDATE SET reason=EXCLUDED.reason",vals);
  else sqlRun("INSERT INTO dnc_numbers (id,customer_id,phone_norm,phone,reason,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(customer_id,phone_norm) DO UPDATE SET reason=excluded.reason",vals);
  return {id,phone:String(phone),phoneNorm:norm,reason:reason||"manual",createdAt:now}; }
async function listDnc(customerId){ const rows=usePostgres?(await pgQuery("SELECT * FROM dnc_numbers WHERE customer_id=$1 ORDER BY created_at DESC",[customerId])).rows:sqlRows("SELECT * FROM dnc_numbers WHERE customer_id=? ORDER BY created_at DESC",[customerId]);
  return rows.map(r=>({id:r.id,phone:r.phone,phoneNorm:r.phone_norm,reason:r.reason,createdAt:r.created_at})); }
async function isDnc(customerId,phone){ const norm=normalizePhone(phone); if(!norm) return false;
  const row=usePostgres?(await pgQuery("SELECT id FROM dnc_numbers WHERE customer_id=$1 AND phone_norm=$2",[customerId,norm])).rows[0]:sqlRow("SELECT id FROM dnc_numbers WHERE customer_id=? AND phone_norm=?",[customerId,norm]); return Boolean(row); }
async function removeDnc(customerId,id){ if(usePostgres) await pgQuery("DELETE FROM dnc_numbers WHERE customer_id=$1 AND id=$2",[customerId,id]); else sqlRun("DELETE FROM dnc_numbers WHERE customer_id=? AND id=?",[customerId,id]); return {ok:true,removed:id}; }
function toCallback(r){return r?{id:r.id,phone:r.phone,name:r.name,reason:r.reason,skill:r.skill,dueAt:r.due_at,status:r.status,callId:r.call_id,createdAt:r.created_at}:null;}
async function addCallback(customerId,{phone,name,reason,skill,dueAt,callId}){ const id=newId("cb"),now=new Date().toISOString();
  const due=dueAt||new Date(Date.now()+3600000).toISOString(); const vals=[id,customerId,phone||null,name||null,reason||"callback",skill||null,due,"pending",callId||null,now,now];
  if(usePostgres) await pgQuery("INSERT INTO callbacks (id,customer_id,phone,name,reason,skill,due_at,status,call_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",vals);
  else sqlRun("INSERT INTO callbacks (id,customer_id,phone,name,reason,skill,due_at,status,call_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",vals);
  return toCallback(usePostgres?(await pgQuery("SELECT * FROM callbacks WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM callbacks WHERE id=?",[id])); }
async function listCallbacks(customerId){ const rows=usePostgres?(await pgQuery("SELECT * FROM callbacks WHERE customer_id=$1 ORDER BY due_at ASC LIMIT 500",[customerId])).rows:sqlRows("SELECT * FROM callbacks WHERE customer_id=? ORDER BY due_at ASC LIMIT 500",[customerId]); return rows.map(toCallback); }
async function updateCallback(customerId,id,status){ const now=new Date().toISOString();
  if(usePostgres) await pgQuery("UPDATE callbacks SET status=$1,updated_at=$2 WHERE customer_id=$3 AND id=$4",[status,now,customerId,id]);
  else sqlRun("UPDATE callbacks SET status=?,updated_at=? WHERE customer_id=? AND id=?",[status,now,customerId,id]);
  const row=usePostgres?(await pgQuery("SELECT * FROM callbacks WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM callbacks WHERE customer_id=? AND id=?",[customerId,id]); return toCallback(row); }
function toQueue(r){return r?{id:r.id,name:r.name,skill:r.skill,priority:r.priority,virtualHold:r.virtual_hold===1||r.virtual_hold===true,createdAt:r.created_at}:null;}
async function createQueue(customerId,{name,skill,priority,virtualHold}){ const id=newId("q"),now=new Date().toISOString();
  const vals=[id,customerId,String(name||"General"),skill||null,Number(priority)||5,virtualHold===false?0:1,now];
  if(usePostgres) await pgQuery("INSERT INTO queues (id,customer_id,name,skill,priority,virtual_hold,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",vals);
  else sqlRun("INSERT INTO queues (id,customer_id,name,skill,priority,virtual_hold,created_at) VALUES (?,?,?,?,?,?,?)",vals);
  return toQueue(usePostgres?(await pgQuery("SELECT * FROM queues WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM queues WHERE id=?",[id])); }
async function listQueues(customerId){ const rows=usePostgres?(await pgQuery("SELECT * FROM queues WHERE customer_id=$1 ORDER BY priority ASC,created_at ASC",[customerId])).rows:sqlRows("SELECT * FROM queues WHERE customer_id=? ORDER BY priority ASC,created_at ASC",[customerId]); return rows.map(toQueue); }
function toQueueEntry(r){return r?{id:r.id,queueId:r.queue_id,phone:r.phone,name:r.name,skill:r.skill,priority:r.priority,status:r.status,assignedAgentId:r.assigned_agent_id,callbackId:r.callback_id,createdAt:r.created_at}:null;}
async function addQueueEntry(customerId,{queueId,phone,name,skill,priority,status,callbackId}){ const id=newId("qe"),now=new Date().toISOString();
  const vals=[id,customerId,queueId||null,phone||null,name||null,skill||null,Number(priority)||5,status||"waiting",null,callbackId||null,now,now];
  if(usePostgres) await pgQuery("INSERT INTO queue_entries (id,customer_id,queue_id,phone,name,skill,priority,status,assigned_agent_id,callback_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",vals);
  else sqlRun("INSERT INTO queue_entries (id,customer_id,queue_id,phone,name,skill,priority,status,assigned_agent_id,callback_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",vals);
  return toQueueEntry(usePostgres?(await pgQuery("SELECT * FROM queue_entries WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM queue_entries WHERE id=?",[id])); }
async function listQueueEntries(customerId){ const rows=usePostgres?(await pgQuery("SELECT * FROM queue_entries WHERE customer_id=$1 ORDER BY priority ASC,created_at ASC LIMIT 500",[customerId])).rows:sqlRows("SELECT * FROM queue_entries WHERE customer_id=? ORDER BY priority ASC,created_at ASC LIMIT 500",[customerId]); return rows.map(toQueueEntry); }
async function updateQueueEntry(customerId,id,patch){ const now=new Date().toISOString(); const status=patch.status||"waiting",agent=patch.assignedAgentId||null;
  if(usePostgres) await pgQuery("UPDATE queue_entries SET status=$1,assigned_agent_id=$2,updated_at=$3 WHERE customer_id=$4 AND id=$5",[status,agent,now,customerId,id]);
  else sqlRun("UPDATE queue_entries SET status=?,assigned_agent_id=?,updated_at=? WHERE customer_id=? AND id=?",[status,agent,now,customerId,id]);
  const row=usePostgres?(await pgQuery("SELECT * FROM queue_entries WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM queue_entries WHERE customer_id=? AND id=?",[customerId,id]); return toQueueEntry(row); }
async function setAgentSkill(customerId,agentId,skill,level){ const id=newId("sk"),vals=[id,customerId,agentId,String(skill),Number(level)||1];
  if(usePostgres) await pgQuery("INSERT INTO agent_skills (id,customer_id,agent_id,skill,level) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (customer_id,agent_id,skill) DO UPDATE SET level=EXCLUDED.level",vals);
  else sqlRun("INSERT INTO agent_skills (id,customer_id,agent_id,skill,level) VALUES (?,?,?,?,?) ON CONFLICT(customer_id,agent_id,skill) DO UPDATE SET level=excluded.level",vals);
  return {agentId,skill:String(skill),level:Number(level)||1}; }
async function listAgentSkills(customerId){ const rows=usePostgres?(await pgQuery("SELECT * FROM agent_skills WHERE customer_id=$1 ORDER BY skill,level DESC",[customerId])).rows:sqlRows("SELECT * FROM agent_skills WHERE customer_id=? ORDER BY skill,level DESC",[customerId]);
  return rows.map(r=>({id:r.id,agentId:r.agent_id,skill:r.skill,level:r.level})); }

// --- inbox + generic customer records (WEM/QM/workflows/surveys/etc) ---
function toMessage(r){return r?{id:r.id,customerId:r.customer_id,channel:r.channel,direction:r.direction,from:r.from_addr,to:r.to_addr,subject:r.subject,body:r.body,status:r.status,carrierId:r.carrier_id,leadId:r.lead_id,assignedAgentId:r.assigned_agent_id,createdAt:r.created_at,updatedAt:r.updated_at}:null;}
async function addMessage(customerId,m){const id=m.id||newId("msg"),now=new Date().toISOString();
 const vals=[id,customerId,m.channel||"chat",m.direction||"inbound",m.from||null,m.to||null,m.subject||null,m.body||"",m.status||"new",m.carrierId||null,m.leadId||null,m.assignedAgentId||null,now,now];
 if(usePostgres) await pgQuery("INSERT INTO inbox_messages (id,customer_id,channel,direction,from_addr,to_addr,subject,body,status,carrier_id,lead_id,assigned_agent_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING",vals);
 else sqlRun("INSERT OR IGNORE INTO inbox_messages (id,customer_id,channel,direction,from_addr,to_addr,subject,body,status,carrier_id,lead_id,assigned_agent_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",vals);
 const row=usePostgres?(await pgQuery("SELECT * FROM inbox_messages WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM inbox_messages WHERE id=?",[id]); return toMessage(row);}
async function listMessages(customerId,channel){const rows=usePostgres?(await pgQuery("SELECT * FROM inbox_messages WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 500",[customerId])).rows:sqlRows("SELECT * FROM inbox_messages WHERE customer_id=? ORDER BY created_at DESC LIMIT 500",[customerId]);
 return rows.map(toMessage).filter(m=>!channel||m.channel===channel);}
async function updateMessage(customerId,id,patch){const now=new Date().toISOString();
 const cur=usePostgres?(await pgQuery("SELECT * FROM inbox_messages WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM inbox_messages WHERE customer_id=? AND id=?",[customerId,id]);
 if(!cur) return null; const status=patch.status||cur.status,agent=patch.assignedAgentId===undefined?cur.assigned_agent_id:patch.assignedAgentId;
 if(usePostgres) await pgQuery("UPDATE inbox_messages SET status=$1,assigned_agent_id=$2,updated_at=$3 WHERE customer_id=$4 AND id=$5",[status,agent,now,customerId,id]);
 else sqlRun("UPDATE inbox_messages SET status=?,assigned_agent_id=?,updated_at=? WHERE customer_id=? AND id=?",[status,agent,now,customerId,id]);
 const row=usePostgres?(await pgQuery("SELECT * FROM inbox_messages WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM inbox_messages WHERE id=?",[id]); return toMessage(row);}
function toRecord(r){if(!r)return null;let data={};try{data=JSON.parse(r.data_json||"{}");}catch{}return{id:r.id,customerId:r.customer_id,kind:r.kind,refId:r.ref_id,status:r.status,data,createdAt:r.created_at,updatedAt:r.updated_at};}
async function addRecord(customerId,kind,data,opts={}){const id=opts.id||newId(kind.slice(0,4)),now=new Date().toISOString();
 const vals=[id,customerId,kind,opts.refId||null,opts.status||"active",JSON.stringify(data||{}),now,now];
 if(usePostgres) await pgQuery("INSERT INTO vox_records (id,customer_id,kind,ref_id,status,data_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",vals);
 else sqlRun("INSERT INTO vox_records (id,customer_id,kind,ref_id,status,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",vals);
 return getRecord(customerId,id);}
async function listRecords(customerId,kind){const rows=usePostgres?(await pgQuery("SELECT * FROM vox_records WHERE customer_id=$1 AND kind=$2 ORDER BY created_at DESC LIMIT 500",[customerId,kind])).rows:sqlRows("SELECT * FROM vox_records WHERE customer_id=? AND kind=? ORDER BY created_at DESC LIMIT 500",[customerId,kind]);return rows.map(toRecord);}
async function getRecord(customerId,id){const row=usePostgres?(await pgQuery("SELECT * FROM vox_records WHERE customer_id=$1 AND id=$2",[customerId,id])).rows[0]:sqlRow("SELECT * FROM vox_records WHERE customer_id=? AND id=?",[customerId,id]);return toRecord(row);}
async function getRecordById(id){const row=usePostgres?(await pgQuery("SELECT * FROM vox_records WHERE id=$1",[id])).rows[0]:sqlRow("SELECT * FROM vox_records WHERE id=?",[id]);return toRecord(row);}
async function updateRecord(customerId,id,patch){const cur=await getRecord(customerId,id);if(!cur)return null;const now=new Date().toISOString();
 const data=patch.data?{...cur.data,...patch.data}:cur.data,status=patch.status||cur.status;
 if(usePostgres) await pgQuery("UPDATE vox_records SET status=$1,data_json=$2,updated_at=$3 WHERE customer_id=$4 AND id=$5",[status,JSON.stringify(data),now,customerId,id]);
 else sqlRun("UPDATE vox_records SET status=?,data_json=?,updated_at=? WHERE customer_id=? AND id=?",[status,JSON.stringify(data),now,customerId,id]);
 return getRecord(customerId,id);}

// --- referrals ------------------------------------------------------------
function toReferralCode(row) {
  if (!row) return null;
  return { id: row.id, code: row.code, referrerName: row.referrer_name, referrerEmail: row.referrer_email,
    active: row.active === 1 || row.active === true, createdAt: row.created_at };
}
function toReferral(row) {
  if (!row) return null;
  return { id: row.id, code: row.code, referrerName: row.referrer_name, referrerEmail: row.referrer_email,
    referredCustomerId: row.referred_customer_id, referredEmail: row.referred_email,
    status: row.status, lockSource: row.lock_source || null, createdAt: row.created_at };
}
function toLedger(row) {
  if (!row) return null;
  return { id: row.id, referralId: row.referral_id, code: row.code,
    referredCustomerId: row.referred_customer_id, referredEmail: row.referred_email,
    monthNumber: row.month_number, paidAmountCents: row.paid_amount_cents,
    owedCents: row.owed_cents, status: row.status, sourceRef: row.source_ref,
    stripeInvoiceId: row.stripe_invoice_id, paymentIntentId: row.payment_intent_id,
    payoutMethod: row.payout_method || null, createdAt: row.created_at, paidAt: row.paid_at };
}
async function createReferralCode({ code, referrerName, referrerEmail }) {
  const id = newId("refcode"); const now = new Date().toISOString();
  const params = [id, code, referrerName, referrerEmail, now];
  if (usePostgres) await pgQuery("INSERT INTO referral_codes (id,code,referrer_name,referrer_email,created_at) VALUES ($1,$2,$3,$4,$5)", params);
  else sqlRun("INSERT INTO referral_codes (id,code,referrer_name,referrer_email,created_at) VALUES (?,?,?,?,?)", params);
  return findReferralCode(code);
}
async function findReferralCode(code) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM referral_codes WHERE code = $1", [code])).rows[0]
    : sqlRow("SELECT * FROM referral_codes WHERE code = ?", [code]);
  return toReferralCode(row);
}
async function listReferralCodes() {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM referral_codes ORDER BY created_at DESC")).rows
    : sqlRows("SELECT * FROM referral_codes ORDER BY created_at DESC", []);
  return rows.map(toReferralCode);
}
async function setReferralCodeActive(code, active) {
  if (usePostgres) await pgQuery("UPDATE referral_codes SET active = $1 WHERE code = $2", [active ? 1 : 0, code]);
  else sqlRun("UPDATE referral_codes SET active = ? WHERE code = ?", [active ? 1 : 0, code]);
  return findReferralCode(code);
}
async function createReferral({ code, referrerName, referrerEmail, referredCustomerId, referredEmail, lockSource }) {
  const id = newId("ref"); const now = new Date().toISOString();
  const params = [id, code, referrerName || null, referrerEmail || null, referredCustomerId, referredEmail, lockSource || null, now];
  try {
  if (usePostgres) await pgQuery("INSERT INTO referrals (id,code,referrer_name,referrer_email,referred_customer_id,referred_email,lock_source,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", params);
  else sqlRun("INSERT INTO referrals (id,code,referrer_name,referrer_email,referred_customer_id,referred_email,lock_source,created_at) VALUES (?,?,?,?,?,?,?,?)", params);
  } catch(e) { const existing=await findReferralByCustomer(referredCustomerId); if(existing) return existing; throw e; }
  return findReferralByCustomer(referredCustomerId);
}
async function findReferralByCustomer(customerId) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM referrals WHERE referred_customer_id = $1", [customerId])).rows[0]
    : sqlRow("SELECT * FROM referrals WHERE referred_customer_id = ?", [customerId]);
  return toReferral(row);
}
async function updateReferralStatus(id, status) {
  if (usePostgres) await pgQuery("UPDATE referrals SET status = $1 WHERE id = $2", [status, id]);
  else sqlRun("UPDATE referrals SET status = ? WHERE id = ?", [status, id]);
}
async function listReferrals() {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM referrals ORDER BY created_at DESC")).rows
    : sqlRows("SELECT * FROM referrals ORDER BY created_at DESC", []);
  return rows.map(toReferral);
}
async function createLedgerEntry(e) {
  const id = newId("refled"); const now = new Date().toISOString();
  const params = [id, e.referralId, e.code, e.referredCustomerId, e.referredEmail, e.monthNumber,
    e.paidAmountCents, e.owedCents, e.status || "owed", e.sourceRef || null,
    e.stripeInvoiceId || null, e.paymentIntentId || null, now];
  if (usePostgres) await pgQuery("INSERT INTO referral_ledger (id,referral_id,code,referred_customer_id,referred_email,month_number,paid_amount_cents,owed_cents,status,source_ref,stripe_invoice_id,payment_intent_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)", params);
  else sqlRun("INSERT INTO referral_ledger (id,referral_id,code,referred_customer_id,referred_email,month_number,paid_amount_cents,owed_cents,status,source_ref,stripe_invoice_id,payment_intent_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", params);
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM referral_ledger WHERE id = $1", [id])).rows[0]
    : sqlRow("SELECT * FROM referral_ledger WHERE id = ?", [id]);
  return toLedger(row);
}
async function findLedgerBySourceRef(sourceRef) {
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM referral_ledger WHERE source_ref = $1", [sourceRef])).rows[0]
    : sqlRow("SELECT * FROM referral_ledger WHERE source_ref = ?", [sourceRef]);
  return toLedger(row);
}
async function findLedgerByPayment({ stripeInvoiceId, paymentIntentId }) {
  for (const [col,val] of [["stripe_invoice_id",stripeInvoiceId],["payment_intent_id",paymentIntentId]]) {
    if(!val) continue;
    const row=usePostgres?(await pgQuery("SELECT * FROM referral_ledger WHERE "+col+" = $1 ORDER BY month_number",[val])).rows[0]:sqlRow("SELECT * FROM referral_ledger WHERE "+col+" = ? ORDER BY month_number",[val]);
    if(row) return toLedger(row);
  }
  return null;
}
async function listLedgerForReferral(referralId) {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM referral_ledger WHERE referral_id = $1 ORDER BY month_number", [referralId])).rows
    : sqlRows("SELECT * FROM referral_ledger WHERE referral_id = ? ORDER BY month_number", [referralId]);
  return rows.map(toLedger);
}
async function listLedger() {
  const rows = usePostgres
    ? (await pgQuery("SELECT * FROM referral_ledger ORDER BY created_at DESC")).rows
    : sqlRows("SELECT * FROM referral_ledger ORDER BY created_at DESC", []);
  return rows.map(toLedger);
}
async function updateLedgerStatus(id, status, payoutMethod) {
  const paidAt = status === "paid" ? new Date().toISOString() : null;
  if (usePostgres) await pgQuery("UPDATE referral_ledger SET status = $1, paid_at = COALESCE($2, paid_at), payout_method = COALESCE($3, payout_method) WHERE id = $4", [status, paidAt, payoutMethod || null, id]);
  else sqlRun("UPDATE referral_ledger SET status = ?, paid_at = COALESCE(?, paid_at), payout_method = COALESCE(?, payout_method) WHERE id = ?", [status, paidAt, payoutMethod || null, id]);
  const row = usePostgres
    ? (await pgQuery("SELECT * FROM referral_ledger WHERE id = $1", [id])).rows[0]
    : sqlRow("SELECT * FROM referral_ledger WHERE id = ?", [id]);
  return toLedger(row);
}
async function voidLedgerByPayment({ stripeInvoiceId, paymentIntentId }) {
  let n = 0;
  for (const [col, val] of [["stripe_invoice_id", stripeInvoiceId], ["payment_intent_id", paymentIntentId]]) {
    if (!val) continue;
    if (usePostgres) { const r = await pgQuery(`UPDATE referral_ledger SET status = 'void' WHERE ${col} = $1 AND status != 'void'`, [val]); n += r.rowCount || 0; }
    else { const before = sqlRow(`SELECT COUNT(*) AS n FROM referral_ledger WHERE ${col} = ? AND status != 'void'`, [val]); sqlRun(`UPDATE referral_ledger SET status = 'void' WHERE ${col} = ? AND status != 'void'`, [val]); n += Number(before ? before.n : 0); }
  }
  return n;
}
module.exports = {
  init, dbKind, newId,
  createUser, findUserByEmail, getUserById, listUsers, updateUserSubscription,
  listAgents, createAgent, getAgent, updateAgent, deleteAgent,
  createOrder, findOrderBySessionId, findOrderById, ordersForCustomer, allOrders, updateOrder,
  listLeads, addLead, logCall, listCalls, getCall, findCallByCarrier, updateCallDisposition, saveRecording, listRecordings, getRecording, createLeadPageIdempotent, listLeadPages, findLeadPageByCall,
  getSetting, setSetting,
  recordVisit, visitsSince, createContact, countContactsSince, countUsersSince,
  createReferralCode, findReferralCode, listReferralCodes, setReferralCodeActive,
  createReferral, findReferralByCustomer, updateReferralStatus, listReferrals,
  createLedgerEntry, findLedgerBySourceRef, findLedgerByPayment, listLedgerForReferral, listLedger,
  updateLedgerStatus, voidLedgerByPayment,
  normalizePhone, addDnc, listDnc, isDnc, removeDnc, addCallback, listCallbacks, updateCallback,
  createQueue, listQueues, addQueueEntry, listQueueEntries, updateQueueEntry, setAgentSkill, listAgentSkills,
  addMessage, listMessages, updateMessage, addRecord, listRecords, getRecord, getRecordById, updateRecord,
};
