// VoxTheBoxTheCallingPilot — bundled-model server (Render-ready).
//
// What this is: the platform backend for the bundled calling model.
// Customers bring NO telephony account; Vox provides calling through
// one platform carrier account, cost included in the subscription
// (see carrier.js — unconfigured/deferred in this build, demo data
// only). The old per-customer telephony-connect layer is superseded
// and is NOT in this build: no per-customer telephony credentials,
// no per-customer connect endpoints, no per-customer webhooks.
//
// What this is not: a live calling product. No live calls are placed,
// no live payments are charged unless BILLING_MODE=live with live
// keys, and HIPAA / SOC 2 / SLA claims are roadmap-only.
//
// Secrets come only from the environment. Nothing secret is logged or
// returned by an API route.

const path = require("path");
const crypto = require("crypto");
const express = require("express");

const db = require("./db");
const billing = require("./billing");
const carrier = require("./carrier");
const { carrierStatus } = carrier;
const ai = require("./ai");
const leadpages = require("./leadpages");
const referral = billing; // referral logic lives in billing.js (Reverhost Dockerfile file list)

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

// --- sessions (stateless signed cookie) ----------------------------------
let SESSION_SECRET = process.env.SESSION_SECRET || "";
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString("base64");
  console.warn("[vox] SESSION_SECRET is not set; logins will be forgotten on restart. Set SESSION_SECRET in the environment.");
}

function signCookie(userId) {
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(userId).digest("base64url");
  return userId + "." + sig;
}

function verifyCookie(value) {
  if (!value) return null;
  const idx = value.lastIndexOf(".");
  if (idx <= 0) return null;
  const userId = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(userId).digest("base64url");
  try {
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  return userId;
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// --- passwords (scrypt, same convention as the starter) -------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return "scrypt:" + salt + ":" + hash;
}

function verifyPassword(password, stored) {
  try {
    const [, salt, hash] = String(stored).split(":");
    const check = crypto.scryptSync(password, salt, 64).toString("hex");
    return crypto.timingSafeEqual(Buffer.from(check, "hex"), Buffer.from(hash, "hex"));
  } catch { return false; }
}

// --- owner login (environment only, hashed at boot) -----------------------
const OWNER_EMAIL = process.env.OWNER_EMAIL || "";
const OWNER_PASSWORD_HASH = process.env.OWNER_PASSWORD ? hashPassword(process.env.OWNER_PASSWORD) : null;
const ownerEnabled = Boolean(OWNER_EMAIL && OWNER_PASSWORD_HASH);

// --- owner email alerts (Resend; env-only, never blocks a request) --------
// Instant alerts fire on new signups and contact-form submissions, plus a
// daily visitor summary. With no RESEND_API_KEY or no recipient set, alerts
// log once and no-op. The key is never logged.
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const ALERT_EMAIL = process.env.ALERT_EMAIL || OWNER_EMAIL;
const RESEND_FROM = process.env.RESEND_FROM || "onboarding@resend.dev";
let alertConfigWarned = false;

async function sendAlertEmail(subject, text) {
  if (!RESEND_API_KEY || !ALERT_EMAIL) {
    if (!alertConfigWarned) {
      alertConfigWarned = true;
      console.warn("[vox] Email alerts are not configured (RESEND_API_KEY / ALERT_EMAIL). Alerts will no-op until they are set.");
    }
    return false;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM, to: [ALERT_EMAIL], subject, text }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.warn("[vox] Alert email failed with status " + res.status + ".");
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[vox] Alert email failed: " + (err && err.message ? err.message : "unknown error"));
    return false;
  }
}

// Fire-and-forget: alerts must never delay or break the visitor's request.
function notify(subject, text) {
  sendAlertEmail(subject, text).catch(() => {});
}

// --- app ------------------------------------------------------------------
const app = express();
app.disable("x-powered-by");

// Stripe webhook FIRST (needs the raw body for signature verification).
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = billing.verifyStripeWebhook(req.body, req.headers["stripe-signature"]);
    if (event.type === "checkout.session.completed") {
      const { customerId, subscriptionChange } = await billing.applyCheckoutCompleted(event, {
        findOrderBySessionId: db.findOrderBySessionId,
        updateOrder: db.updateOrder,
      });
      if (subscriptionChange && customerId) await db.updateUserSubscription(customerId, subscriptionChange);
      // Referral: only real subscription money counts. Trial checkout
      // ($49+$56/agent) earns $0; its conversion invoice records month 1.
      try {
        const session = event.data.object || {};
        const ord = session.id ? await db.findOrderBySessionId(session.id) : null;
        if (ord && ord.kind === "subscription" && customerId && !(ord.details && ord.details.trialRun)) {
          const user = await db.getUserById(customerId);
          await referral.recordSubscriptionPayment(db, {
            customerId, customerEmail: user && user.email,
            amountCents: ord.details.amountCents,
            interval: ord.details.billingPeriod === "yearly" ? "year" : "month",
            sourceRef: "checkout:" + session.id,
            paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
          });
        }
      } catch (e) { console.warn("[vox] referral checkout record failed: " + e.message); }
      return res.json({ received: true });
    }
    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const change = billing.applySubscriptionEvent(event);
      if (change) {
        // Sync status only; seat counts change through a new checkout.
        const orders = await db.allOrders();
        const match = orders.find((o) => o.stripeSubscriptionId === change.stripeSubscriptionId);
        if (match) await db.updateUserSubscription(match.customerId, {
          status: change.status, billingPeriod: (await db.getUserById(match.customerId))?.billingPeriod || null,
          agentCount: (await db.getUserById(match.customerId))?.agentCount || 0,
          stripeSubscriptionId: change.stripeSubscriptionId, stripeCustomerId: null,
        });
      }
      return res.json({ received: true });
    }
    if (event.type === "invoice.paid" || event.type === "invoice.payment_succeeded") {
      const invoice = event.data.object || {};
      const sub = referral.invoiceSubscriptionAmount(invoice);
      if (sub) {
        let user = null;
        if (invoice.subscription) {
          const orders = await db.allOrders();
          const match = orders.find((o) => o.stripeSubscriptionId === invoice.subscription);
          if (match) user = await db.getUserById(match.customerId);
        }
        if (!user && invoice.customer_email) user = await db.findUserByEmail(String(invoice.customer_email).toLowerCase());
        if (user) await referral.recordSubscriptionPayment(db, {
          customerId: user.id, customerEmail: user.email,
          amountCents: sub.amountCents, interval: sub.interval,
          sourceRef: "invoice:" + invoice.id, stripeInvoiceId: invoice.id,
          paymentIntentId: typeof invoice.payment_intent === "string" ? invoice.payment_intent : null,
        });
      }
      return res.json({ received: true });
    }
    if (event.type === "charge.refunded") {
      const charge = event.data.object || {};
      await db.voidLedgerByPayment({
        stripeInvoiceId: typeof charge.invoice === "string" ? charge.invoice : null,
        paymentIntentId: typeof charge.payment_intent === "string" ? charge.payment_intent : null,
      });
      return res.json({ received: true });
    }
    return res.json({ received: true, ignored: event.type });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

// Telnyx call webhook (raw body for Ed25519 verification when
// TELNYX_PUBLIC_KEY is set). Call-ended events over 45s auto-build a
// lead page (idempotent per call).
app.post("/webhooks/telnyx", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const cfg = carrier.carrierConfig();
    if (cfg.publicKey) {
      const check = carrier.verifyTelnyxWebhook(
        req.body, req.headers["telnyx-signature-ed25519"], req.headers["telnyx-timestamp"], cfg.publicKey);
      if (!check.verified) return res.status(401).json({ error: "Invalid Telnyx webhook signature." });
    }
    let payload = {};
    try { payload = JSON.parse(req.body.toString("utf8") || "{}"); } catch { return res.status(400).json({ error: "Invalid JSON." }); }
    const event = carrier.parseCallEvent(payload);
    // Auto-answer incoming: no Answer tap for the agent, only disposition.
    if (event.direction === "incoming" && /initiated/i.test(event.eventType || "")) await carrier.answerInbound(event.callControlId);
    // AMD: machine detected -> voicemail drop (if configured) else hang up.
    if (/machine\.detection|machine_detection/i.test(event.eventType || "") && /machine/i.test(event.amdResult || "")) {
      const drop = event.voicemailDrop || {};
      if (drop.text || drop.audioUrl) { try { await carrier.dropVoicemail(event.callControlId, drop); } catch {} }
      else if (event.callControlId) { try { await carrier.callAction(event.callControlId, "hangup", {}); } catch {} }
    }
    // Recording starts when the call is answered (inbound + outbound).
    if (event.answered && event.callControlId) await carrier.startRecording(event.callControlId);
    if (event.ended && event.callControlId) await carrier.stopRecording(event.callControlId);
    // Resolve the owning customer: client_state first, else the logged call.
    if (!event.customerId && event.callControlId) {
      const known = await db.findCallByCarrier(event.callControlId);
      if (known) { event.customerId = known.customerId; if (!event.callId || event.callId === event.callControlId) event.callId = known.id; }
    }
    if (event.recording && event.customerId) {
      await db.saveRecording(event.customerId, { callId: event.callId, carrierCallId: event.callControlId,
        recordingId: event.recording.recordingId, url: event.recording.url, format: event.recording.format,
        channels: event.recording.channels, durationSeconds: event.recording.durationSeconds || event.durationSeconds || 0,
        status: /error/i.test(event.eventType || "") ? "error" : "saved" });
    }
    let autoBuild = null;
    if (event.customerId) await db.logCall(event.customerId, { id: event.callId, direction: event.direction === "incoming" ? "inbound" : "outbound", from: event.from, to: event.to, status: event.ended ? "completed" : (event.answered ? "connected" : (event.eventType || "in_progress")), durationSeconds: event.durationSeconds || 0, outcome: event.hangupCause || null });
    if (event.ended && event.customerId) {
      autoBuild = await leadpages.autoBuildLeadPage(db, {
        customerId: event.customerId, callId: event.callId,
        name: null, phone: event.direction === "incoming" ? event.from : event.to,
        notes: event.hangupCause ? "Hangup cause: " + event.hangupCause : null,
        outcome: event.hangupCause || "completed",
        durationSeconds: event.durationSeconds, source: "telnyx_webhook",
      });
    }
    return res.json({ received: true, eventType: event.eventType, leadPageCreated: Boolean(autoBuild && autoBuild.created) });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});


// Telnyx Messaging webhook: inbound SMS into that customer's inbox.
// Per-customer URL is shown in Inbox (SMS config). Signature verified
// when TELNYX_PUBLIC_KEY is set, same as call webhooks.
app.post("/webhooks/telnyx/messages/:customerId", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const cfg = carrier.carrierConfig();
    if (cfg.publicKey) {
      const check = carrier.verifyTelnyxWebhook(req.body, req.headers["telnyx-signature-ed25519"], req.headers["telnyx-timestamp"], cfg.publicKey);
      if (!check.verified) return res.status(401).json({ error: "Invalid Telnyx webhook signature." });
    }
    const user = await db.getUserById(req.params.customerId);
    if (!user) return res.status(404).json({ error: "Business not found." });
    let payload = {}; try { payload = JSON.parse(req.body.toString("utf8") || "{}"); } catch { return res.status(400).json({ error: "Invalid JSON." }); }
    const ev = carrier.parseMessageEvent(payload);
    const msg = await db.addMessage(user.id, { channel: "sms", direction: ev.direction || "inbound",
      from: ev.from, to: ev.to, body: ev.text, status: ev.direction === "inbound" ? "new" : (ev.status || "sent"),
      carrierId: ev.carrierId });
    if (ev.direction === "inbound") {
      // STOP keyword -> DNC, standard SMS opt-out.
      if (/^\s*stop\b/i.test(ev.text || "") && ev.from) await db.addDnc(user.id, { phone: ev.from, reason: "sms STOP" });
      await runWorkflows(user.id, "message_received", { channel: "sms", body: ev.text, phone: ev.from });
    }
    return res.json({ received: true, messageId: msg.id, eventType: ev.eventType });
  } catch (err) { return res.status(err.statusCode || 400).json({ error: err.message }); }
});

app.use(express.json({ limit: "1mb" }));

// --- visit logging (page views only; hashed IP, no raw IP stored) ---------
const STATIC_ASSET_RE = /\.(css|js|mjs|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|map|txt|xml)$/i;
const BOT_UA_RE = /bot|crawler|spider|crawl|headless|curl|wget|python-requests|go-http|pingdom|uptimerobot|statuscake|facebookexternalhit|slackbot|discordbot|telegrambot|preview|lighthouse/i;

function hashedIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = forwarded || (req.socket && req.socket.remoteAddress) || "";
  if (!ip) return null;
  return crypto.createHash("sha256").update(ip + "|vox-visit").digest("hex").slice(0, 32);
}

app.use((req, res, next) => {
  try {
    if (req.method === "GET" && !req.path.startsWith("/api/") && !req.path.startsWith("/webhooks/")
      && req.path !== "/api/health" && !STATIC_ASSET_RE.test(req.path)) {
      const ua = String(req.headers["user-agent"] || "");
      db.recordVisit({
        path: req.path,
        referrer: String(req.headers.referer || req.headers.referrer || "").slice(0, 500) || null,
        userAgent: ua.slice(0, 500) || null,
        ipHash: hashedIp(req),
        isBot: BOT_UA_RE.test(ua),
      }).catch(() => {});
    }
  } catch { /* logging must never break a page load */ }
  next();
});

app.use(express.static(path.join(__dirname, "public")));

async function requireCustomer(req, res, next) {
  const userId = verifyCookie(parseCookies(req).vox_session);
  if (!userId) return res.status(401).json({ error: "Please log in." });
  const user = await db.getUserById(userId);
  if (!user) return res.status(401).json({ error: "Please log in." });
  const ks=await db.getSetting(user.id,"kill_switch",null); if (ks && ks.at && Date.now()-new Date(ks.at).getTime()>7*24*3600*1000) return res.status(403).json({ error: "Account suspended — payment required. Contact support." });
  req.user = user;
  next();
}

function customerView(user) {
  return {
    id: user.id, businessName: user.businessName, email: user.email,
    subscriptionStatus: user.subscriptionStatus, billingPeriod: user.billingPeriod,
    agentCount: user.agentCount,
  };
}

function orderView(order) {
  return {
    id: order.id, kind: order.kind, status: order.status, paid: order.paid,
    createdAt: order.createdAt, paidAt: order.paidAt, releasedAt: order.releasedAt,
    details: order.details,
  };
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, db: db.dbKind(), billing: billing.billingMode, ai: ai.aiStatus(), carrier: carrierStatus() });
});

app.get("/api/carrier", (req, res) => res.json(carrierStatus()));

// --- customer auth --------------------------------------------------------
app.get("/api/referral/validate", async (req, res) => {
  const code = referral.normalizeCode(req.query.code);
  if (!code) return res.json({ valid: false, error: "Enter a referral code." });
  const row = await db.findReferralCode(code);
  const check = referral.validateReferral(row, req.query.email);
  res.json(check.ok ? { valid: true, code, referrerName: row.referrerName } : { valid: false, code, error: check.error });
});

app.post("/api/auth/signup", async (req, res) => {
  const { businessName, email, password, referralCode, referralSource } = req.body || {};
  if (!businessName || !email || !password) return res.status(400).json({ error: "Business name, email, and password are required." });
  if (String(password).length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." });
  const existing = await db.findUserByEmail(String(email).toLowerCase());
  if (existing) return res.status(400).json({ error: "An account with that email already exists." });
  let refRow = null;
  const refCode = referral.normalizeCode(referralCode);
  if (refCode) {
    refRow = await db.findReferralCode(refCode);
    const check = referral.validateReferral(refRow, String(email).toLowerCase());
    if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
  }
  const user = await db.createUser({
    businessName: String(businessName), email: String(email).toLowerCase(),
    passwordHash: hashPassword(String(password)),
  });
  if (refRow) await db.createReferral({ code: refRow.code, referrerName: refRow.referrerName, referrerEmail: refRow.referrerEmail, referredCustomerId: user.id, referredEmail: user.email, lockSource: ["share_link","typed_code"].includes(referralSource)?referralSource:"signup" });
  res.setHeader("Set-Cookie", `vox_session=${encodeURIComponent(signCookie(user.id))}; HttpOnly; Path=/; SameSite=Lax`);
  res.status(201).json({ ...customerView(user), referralCode: refRow ? refRow.code : null });
  notify(
    "Vox: new signup — " + user.businessName,
    ["A new Vox account was just created.", "",
     "Business: " + user.businessName,
     "Email: " + user.email,
     "Time: " + user.createdAt].join("\n")
  );
});

// --- public contact / demo form -------------------------------------------
app.post("/api/contact", async (req, res) => {
  const body = req.body || {};
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "A valid email is required so we can reply." });
  const contact = await db.createContact({
    name: String(body.name || "").trim().slice(0, 200) || null,
    business: String(body.business || "").trim().slice(0, 200) || null,
    email: email.slice(0, 200),
    phone: String(body.phone || "").trim().slice(0, 50) || null,
    message: String(body.message || "").trim().slice(0, 2000) || null,
  });
  res.status(201).json({ ok: true });
  notify(
    "Vox: new demo/contact request" + (contact.business ? " — " + contact.business : ""),
    ["Someone asked Vox to reach out.", "",
     "Name: " + (contact.name || "(not given)"),
     "Business: " + (contact.business || "(not given)"),
     "Email: " + contact.email,
     "Phone: " + (contact.phone || "(not given)"),
     "Message: " + (contact.message || "(none)"),
     "Time: " + contact.createdAt].join("\n")
  );
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  const user = email ? await db.findUserByEmail(String(email).toLowerCase()) : null;
  if (!user || !verifyPassword(String(password || ""), user.passwordHash)) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  res.setHeader("Set-Cookie", `vox_session=${encodeURIComponent(signCookie(user.id))}; HttpOnly; Path=/; SameSite=Lax`);
  res.json(customerView(user));
});

app.post("/api/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", "vox_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/auth/me", requireCustomer, (req, res) => res.json(customerView(req.user)));

// --- billing: pricing, proration, checkout, orders ------------------------
app.get("/api/billing/pricing", (req, res) => {
  res.json({
    subscription: billing.SUBSCRIPTION_PRICES,
    exampleMonthly5Agents: billing.subscriptionTotal("monthly", 5),
    exampleYearly5Agents: billing.SUBSCRIPTION_PRICES.yearly.base + billing.SUBSCRIPTION_PRICES.yearly.perAgent * 5,
    leadPoolSizes: billing.LEAD_POOL_SIZES,
    leadPoolPrices: billing.LEAD_POOL_PRICES,
    billingConfigured: billing.billingConfigured, billingMode: billing.billingMode,
  });
});

app.get("/api/billing/proration", (req, res) => {
  try {
    const daysActive = Number(req.query.daysActive);
    const daysInMonth = Number(req.query.daysInMonth);
    const owed = billing.prorationOwedCents({ daysActive, daysInMonth });
    const credit = billing.prorationCreditCents({ daysActive, daysInMonth });
    res.json({ daysActive, daysInMonth, owedCents: owed, owedDollars: owed / 100, creditCents: credit, creditDollars: credit / 100 });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/billing/checkout/subscription", requireCustomer, async (req, res) => {
  try {
    const { billingPeriod, agentCount, trialRun, referralCode, referralSource } = req.body || {};
    const total = billing.subscriptionTotal(billingPeriod, Number(agentCount));
    // Referral locks before payment: existing lock wins, new code must validate.
    let locked = await db.findReferralByCustomer(req.user.id);
    const refCode = referral.normalizeCode(referralCode);
    if (refCode && locked && locked.code !== refCode) return res.status(400).json({ error: "A different referral code (" + locked.code + ") is already locked to this account." });
    if (refCode && !locked) {
      const priorOrders = await db.ordersForCustomer(req.user.id);
      if (priorOrders.some((o) => o.kind === "subscription" && (o.paid || o.status === "released"))) {
        return res.status(400).json({ error: "Referral code must lock before the first payment. This account already paid, so no referral can be added after the fact.", code: "referral_after_payment" });
      }
      const row = await db.findReferralCode(refCode);
      const check = referral.validateReferral(row, req.user.email);
      if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
      locked = await db.createReferral({ code: row.code, referrerName: row.referrerName, referrerEmail: row.referrerEmail, referredCustomerId: req.user.id, referredEmail: req.user.email, lockSource: ["share_link","typed_code"].includes(referralSource)?referralSource:"checkout" });
      if (locked.code !== row.code) return res.status(400).json({ error: "A different referral code (" + locked.code + ") is already locked to this account." });
    }
    const { order, checkoutUrl, sessionId } = await billing.createSubscriptionCheckout({
      customer: req.user, billingPeriod, agentCount: Number(agentCount), trialRun: Boolean(trialRun),
      baseUrl: PUBLIC_BASE_URL || ("http://localhost:" + PORT),
      createOrder: db.createOrder, referralCode: locked ? locked.code : null,
    });
    await db.updateOrder(order.id, { stripeSessionId: sessionId, updatedAt: new Date().toISOString() });
    res.json({ order: orderView({ ...order, stripeSessionId: sessionId }), checkoutUrl, totalDollars: total, referralCode: locked ? locked.code : null });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.post("/api/billing/checkout/lead-pool", requireCustomer, async (req, res) => {
  try {
    const { category, size } = req.body || {};
    const price = billing.leadPoolPrice(category, Number(size));
    const { order, checkoutUrl, sessionId } = await billing.createLeadPoolCheckout({
      customer: req.user, category, size: Number(size),
      baseUrl: PUBLIC_BASE_URL || ("http://localhost:" + PORT),
      createOrder: db.createOrder,
    });
    await db.updateOrder(order.id, { stripeSessionId: sessionId, updatedAt: new Date().toISOString() });
    res.json({ order: orderView({ ...order, stripeSessionId: sessionId }), checkoutUrl, priceDollars: price });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get("/api/billing/orders", requireCustomer, async (req, res) => {
  res.json((await db.ordersForCustomer(req.user.id)).map(orderView));
});

app.get("/api/billing/status", requireCustomer, (req, res) => {
  res.json({
    subscriptionStatus: req.user.subscriptionStatus, billingPeriod: req.user.billingPeriod,
    agentCount: req.user.agentCount, billingConfigured: billing.billingConfigured,
    billingMode: billing.billingMode,
    note: billing.billingConfigured
      ? "Stripe " + billing.billingMode + " mode is configured."
      : "Stripe is not configured on this server yet.",
  });
});

// --- agents ---------------------------------------------------------------
app.get("/api/agents", requireCustomer, async (req, res) => {
  res.json(await db.listAgents(req.user.id));
});

app.post("/api/agents", requireCustomer, async (req, res) => {
  const rows = Array.isArray(req.body.agents) ? req.body.agents : [req.body];
  const paidAgents = req.user.email===OWNER_EMAIL ? 999 : Number(req.user.agentCount || 0);
  if (paidAgents > 0) {
    const existing = await db.listAgents(req.user.id);
    const active = existing.filter(a => a.status === "active").length;
    if (active + rows.length > paidAgents) return res.status(402).json({ error: "You paid for " + paidAgents + " agent(s). Pay for more seats in Seats & Billing to add more agents." });
  }
  const created = [];
  for (const row of rows) {
    if (!row || !row.name || !row.email) return res.status(400).json({ error: "Each agent needs a name and an email." });
    created.push(await db.createAgent(req.user.id, { name: String(row.name), email: String(row.email) }));
  }
  res.status(201).json(created);
});

function daysInCurrentMonth() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
}

app.post("/api/agents/:id/deactivate", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  if (agent.status !== "active") return res.status(400).json({ error: "Only an active agent can be deactivated." });
  const daysInMonth = Number(req.body.daysInMonth) || daysInCurrentMonth();
  let daysActive = Number(req.body.daysActive);
  if (!Number.isInteger(daysActive)) {
    const created = new Date(agent.createdAt);
    const now = new Date();
    daysActive = Math.max(1, Math.min(daysInMonth, Math.ceil((now - created) / 86400000)));
  }
  let owed, credit;
  try {
    owed = billing.prorationOwedCents({ daysActive, daysInMonth });
    credit = billing.prorationCreditCents({ daysActive, daysInMonth });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const updated = await db.updateAgent(req.user.id, agent.id, {
    status: "inactive", deactivatedAt: new Date().toISOString(),
    prorationOwedCents: owed, prorationCreditCents: credit,
  });
  res.json({
    ...updated,
    proration: {
      daysActive, daysInMonth, owedDollars: owed / 100, creditDollars: credit / 100,
      note: "Proration is recorded as a credit; no automatic refund is issued. The operator applies any credit in the Stripe dashboard.",
    },
  });
});

app.post("/api/agents/:id/reactivate", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  const updated = await db.updateAgent(req.user.id, agent.id, {
    status: "active", deactivatedAt: null, prorationOwedCents: null, prorationCreditCents: null,
  });
  res.json(updated);
});

app.delete("/api/agents/:id", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  await db.deleteAgent(req.user.id, agent.id);
  res.json({ ok: true, removed: agent.id });
});

// --- leads ----------------------------------------------------------------
app.get("/api/leads", requireCustomer, async (req, res) => {
  res.json(await db.listLeads(req.user.id));
});

app.post("/api/leads", requireCustomer, async (req, res) => {
  const { name, phone, email, source } = req.body || {};
  if (!name) return res.status(400).json({ error: "Lead name is required." });
  res.status(201).json(await db.addLead(req.user.id, { name: String(name), phone, email, source }));
});

app.post("/api/leads/import", requireCustomer, async (req, res) => {
  // Free Import My Own Leads path: leads from ANY source work in the
  // dialer. Accepts an array of { name, phone, email } rows.
  const rows = Array.isArray(req.body.leads) ? req.body.leads : [];
  if (!rows.length) return res.status(400).json({ error: "Provide leads as an array." });
  const created = [];
  for (const row of rows) {
    if (row && row.name) created.push(await db.addLead(req.user.id, { name: String(row.name), phone: row.phone, email: row.email, source: row.source || "import" }));
  }
  res.status(201).json({ imported: created.length, leads: created });
});


// --- Five9-parity basics: DNC, time-zone guard, redial, queues, reports ---
const TZ_AREA_CODES = {
  "America/New_York": "201 202 203 207 212 215 216 234 267 302 315 330 332 347 401 410 412 413 434 440 443 475 484 508 513 516 518 551 571 585 607 609 610 614 617 631 646 667 703 716 717 724 732 740 757 774 781 804 814 845 848 856 857 860 862 863 878 901 908 914 917 929 934 937 978 980 984".split(" "),
  "America/Chicago": "205 210 214 217 218 224 228 251 256 262 281 309 312 314 319 320 337 346 361 402 405 409 414 430 469 479 501 504 507 512 515 563 573 580 601 608 612 618 620 630 636 651 660 662 682 708 713 715 726 737 773 779 785 815 816 817 830 832 847 870 872 901 903 913 915 920 936 940 952 956 972 979".split(" "),
  "America/Denver": "303 307 385 406 435 505 575 605 719 720 801 970".split(" "),
  "America/Phoenix": "480 520 602 623 928".split(" "),
  "America/Los_Angeles": "206 209 213 253 279 310 323 341 360 408 415 424 425 442 458 503 509 510 530 541 559 562 564 619 626 628 650 657 661 669 702 707 714 725 747 760 775 805 818 831 858 909 916 925 949 951 971 503".split(" "),
  "America/Anchorage": ["907"], "Pacific/Honolulu": ["808"],
};
const AREA_TZ = {}; for (const [tz,codes] of Object.entries(TZ_AREA_CODES)) for (const c of codes) if(!AREA_TZ[c]) AREA_TZ[c]=tz;
function callingWindow(phone, at) {
  const norm = db.normalizePhone(phone); const area = norm.slice(0,3); const tz = AREA_TZ[area] || null;
  if (!tz) return { known:false, allowed:true, timeZone:null, localHour:null, note:"Time zone unknown for area code "+area+" — dial allowed, verify local time." };
  const hour = Number(new Intl.DateTimeFormat("en-US",{timeZone:tz,hour:"numeric",hour12:false}).format(at||new Date())) % 24;
  const allowed = hour >= 8 && hour < 21;
  return { known:true, allowed, timeZone:tz, localHour:hour,
    note: allowed ? "Inside 8am-9pm local calling window ("+tz+")." : "Outside 8am-9pm local calling window ("+tz+", local hour "+hour+")." };
}
const REDIAL_MINUTES = { "No Answer":240, "Busy":60, "Answering Machine":240, "Callback":1440,
  "Scheduled Callback":1440, "Agent to Redial":60, "Left Message":1440 };
function redialPlan(disposition, minutes) {
  if (/do not call|add to dnc/i.test(disposition||"")) return { dnc:true };
  const m = Number(minutes) || REDIAL_MINUTES[disposition] || null;
  return m ? { callback:true, dueAt:new Date(Date.now()+m*60000).toISOString(), minutes:m } : {};
}
function csvCell(v){ return '"' + String(v==null?"":v).replace(/"/g,'""') + '"'; }
function callReport(calls) {
  const total=calls.length, answered=calls.filter(c=>(c.durationSeconds||0)>0||/answered|connected|completed/i.test(c.status||"")).length;
  const talk=calls.reduce((a,c)=>a+(c.durationSeconds||0),0);
  const byOutcome={}, byDirection={};
  for(const c of calls){ if(c.outcome) byOutcome[c.outcome]=(byOutcome[c.outcome]||0)+1; byDirection[c.direction]=(byDirection[c.direction]||0)+1; }
  return { totalCalls:total, answered, answerRate: total?Math.round(answered/total*1000)/10:0,
    totalTalkSeconds:talk, avgHandleSeconds: answered?Math.round(talk/answered):0, byOutcome, byDirection };
}

// --- calls (real carrier calls) ---
app.get("/api/calls", requireCustomer, async (req, res) => {
  res.json({ demo: false, carrier: carrierStatus(), calls: await db.listCalls(req.user.id) });
});

app.post("/api/calls/incoming-demo", requireCustomer, (req, res) => {
  res.json({ demo: true, autoAnswered: true,
    caller: { name: "Sample Caller", phone: "Sample number", reason: "Sample inquiry", notes: "Auto-answered — no Answer tap. Talk, then disposition." },
    actions: ["Disposition", "End"] });
});

// Live call for the auto-answer pop-up: newest connected/in-progress call.
app.get("/api/calls/live", requireCustomer, async (req, res) => {
  const calls = await db.listCalls(req.user.id);
  const live = calls.find((c) => /connected|answered|in_progress|initiated|call\.initiated/i.test(c.status || "")) || null;
  res.json({ live, autoAnswer: true });
});

app.post("/api/calls/:id/disposition", requireCustomer, async (req, res) => {
  const disposition = String((req.body || {}).disposition || "").slice(0, 80);
  if (!disposition) return res.status(400).json({ error: "Disposition is required." });
  const call = await db.updateCallDisposition(req.user.id, req.params.id, disposition);
  if (!call) return res.status(404).json({ error: "Call not found." });
  const plan = redialPlan(disposition, (req.body || {}).redialMinutes);
  const phone = call.direction === "inbound" || call.direction === "incoming" ? call.from : call.to;
  let callback = null, dncAdded = false;
  if (plan.dnc && phone) { await db.addDnc(req.user.id, { phone, reason: "disposition: " + disposition }); dncAdded = true; }
  if (plan.callback && phone) callback = await db.addCallback(req.user.id,
    { phone, name: call.name, reason: "redial: " + disposition, dueAt: plan.dueAt, callId: call.id });
  const workflowRuns = await runWorkflows(req.user.id, "disposition",
    { disposition, phone, name: call.name, callId: call.id });
  const crm = await crmOutbound(req.user.id, "call_disposition",
    { disposition, phone, name: call.name, callId: call.id, direction: call.direction });
  res.json({ ok: true, call, disposition, dncAdded, callback, workflowRuns, crm });
});

// DNC list + scrub check
app.get("/api/dnc", requireCustomer, async (req, res) => res.json({ dnc: await db.listDnc(req.user.id) }));
app.post("/api/dnc", requireCustomer, async (req, res) => {
  try { res.status(201).json(await db.addDnc(req.user.id, { phone: (req.body||{}).phone, reason: (req.body||{}).reason })); }
  catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.delete("/api/dnc/:id", requireCustomer, async (req, res) => res.json(await db.removeDnc(req.user.id, req.params.id)));
app.get("/api/dnc/check", requireCustomer, async (req, res) => {
  const phone = req.query.phone || "";
  res.json({ phone, dnc: await db.isDnc(req.user.id, phone), callingWindow: callingWindow(phone) });
});
// Callback / redial list
app.get("/api/callbacks", requireCustomer, async (req, res) => {
  const callbacks = await db.listCallbacks(req.user.id); const now = Date.now();
  res.json({ callbacks: callbacks.map(c => ({ ...c, due: c.status === "pending" && new Date(c.dueAt).getTime() <= now })) });
});
app.post("/api/callbacks", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.phone) return res.status(400).json({ error: "Callback phone is required." });
  res.status(201).json(await db.addCallback(req.user.id, b));
});
app.post("/api/callbacks/:id/:action", requireCustomer, async (req, res) => {
  const status = req.params.action === "complete" ? "completed" : req.params.action === "cancel" ? "cancelled" : null;
  if (!status) return res.status(400).json({ error: "Action must be complete or cancel." });
  const cb = await db.updateCallback(req.user.id, req.params.id, status);
  if (!cb) return res.status(404).json({ error: "Callback not found." });
  res.json(cb);
});
// Queues + skills routing + virtual hold (callback instead of waiting)
app.get("/api/queues", requireCustomer, async (req, res) => res.json({
  queues: await db.listQueues(req.user.id), entries: await db.listQueueEntries(req.user.id),
  agentSkills: await db.listAgentSkills(req.user.id) }));
app.post("/api/queues", requireCustomer, async (req, res) => {
  if (!(req.body||{}).name) return res.status(400).json({ error: "Queue name is required." });
  res.status(201).json(await db.createQueue(req.user.id, req.body));
});
app.post("/api/queues/entries", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.phone) return res.status(400).json({ error: "Caller phone is required." });
  let callback = null;
  if (b.virtualHold) callback = await db.addCallback(req.user.id,
    { phone: b.phone, name: b.name, reason: "virtual hold callback", skill: b.skill,
      dueAt: b.dueAt || new Date(Date.now() + 15*60000).toISOString() });
  const entry = await db.addQueueEntry(req.user.id, { ...b,
    status: b.virtualHold ? "waiting_callback" : "waiting", callbackId: callback ? callback.id : null });
  res.status(201).json({ entry, callback, virtualHold: Boolean(b.virtualHold) });
});
app.post("/api/queues/entries/:id/assign-next", requireCustomer, async (req, res) => {
  const entries = await db.listQueueEntries(req.user.id);
  const entry = entries.find(e => e.id === req.params.id);
  if (!entry) return res.status(404).json({ error: "Queue entry not found." });
  const agents = (await db.listAgents(req.user.id)).filter(a => a.status === "active");
  const skills = await db.listAgentSkills(req.user.id);
  const ranked = agents.map(a => ({ agent: a,
      level: entry.skill ? ((skills.find(s => s.agentId === a.id && s.skill === entry.skill) || {}).level || 0) : 1 }))
    .filter(x => !entry.skill || x.level > 0).sort((x,y) => y.level - x.level);
  if (!ranked.length) return res.status(409).json({ error: "No active agent with skill " + (entry.skill || "(any)") + " — caller stays queued / virtual-hold callback.", entry });
  const updated = await db.updateQueueEntry(req.user.id, entry.id, { status: "assigned", assignedAgentId: ranked[0].agent.id });
  res.json({ entry: updated, agent: ranked[0].agent, skillLevel: ranked[0].level });
});
app.post("/api/agents/:id/skills", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  if (!(req.body||{}).skill) return res.status(400).json({ error: "Skill is required." });
  res.status(201).json(await db.setAgentSkill(req.user.id, agent.id, req.body.skill, req.body.level));
});
// Real reports + CSV export from the call log
app.get("/api/reports", requireCustomer, async (req, res) => {
  const calls = await db.listCalls(req.user.id);
  res.json({ report: callReport(calls), callbacksPending: (await db.listCallbacks(req.user.id)).filter(c=>c.status==="pending").length,
    queueWaiting: (await db.listQueueEntries(req.user.id)).filter(e=>/waiting/.test(e.status)).length,
    dncCount: (await db.listDnc(req.user.id)).length });
});
app.get("/api/reports/calls.csv", requireCustomer, async (req, res) => {
  const calls = await db.listCalls(req.user.id);
  const rows = [["id","direction","from","to","name","status","duration_seconds","outcome","created_at"].join(",")]
    .concat(calls.map(c => [c.id,c.direction,c.from,c.to,c.name,c.status,c.durationSeconds,c.outcome,c.createdAt].map(csvCell).join(",")));
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="vox-calls.csv"');
  res.send(rows.join("\n") + "\n");
});
// Live call controls: Hold/Mute/Transfer/Conference + Listen/Whisper/Barge
app.post("/api/calls/:id/control", requireCustomer, async (req, res) => {
  try {
    const b = req.body || {}; const action = String(b.action || "").toLowerCase();
    const call = await db.getCall(req.user.id, req.params.id);
    if (!call || !call.carrierCallId) return res.status(404).json({ error: "Live call not found — controls need a connected carrier call." });
    if (action === "transfer") return res.json(await carrier.transferCall(call.carrierCallId, b.to));
    if (action === "conference") return res.json({ ok: true, action, ...(await carrier.createConference(call.carrierCallId, "vox-" + call.id)) });
    if (["hold","unhold","mute","unmute"].includes(action))
      return res.json(await carrier.holdMuteCall(call.carrierCallId, action, b.conferenceId));
    if (["listen","whisper","barge"].includes(action)) {
      if (!b.supervisorPhone) return res.status(400).json({ error: "Supervisor phone is required — Vox calls the supervisor in, then joins " + action + "." });
      const leg = await carrier.createOutboundCall({ to: b.supervisorPhone, customerId: req.user.id,
        callId: db.newId("sup"), webhookUrl: PUBLIC_BASE_URL ? PUBLIC_BASE_URL + "/webhooks/telnyx" : undefined });
      return res.json(await carrier.supervisorJoin(call.carrierCallId, action, leg.callControlId, b.conferenceId));
    }
    if (action === "voicemail_drop" || action === "voicemail-drop")
      return res.json(await carrier.dropVoicemail(call.carrierCallId, { audioUrl: b.audioUrl, text: b.text }));
    if (action === "hangup") { await carrier.callAction(call.carrierCallId, "hangup", {}); return res.json({ ok: true, action }); }
    return res.status(400).json({ error: "Unknown control action: " + action });
  } catch (err) { res.status(err.statusCode || 502).json({ error: err.message, honest: "Carrier did not confirm this control on a live call." }); }
});

// Recordings: supervisor side only, scoped to the logged-in customer.
// Owner console has NO recording route — owner cannot see/hear them.
// Retention: kept while the account is active; download anytime.
app.get("/api/recordings", requireCustomer, async (req, res) => {
  const recordings = await db.listRecordings(req.user.id);
  res.json({ recordings: recordings.map(({ url, ...r }) => ({ ...r, playUrl: "/api/recordings/" + r.id + "/play", downloadUrl: "/api/recordings/" + r.id + "/download" })),
    retention: "Recordings are kept while your account is active. Play or download all of your files anytime." });
});
async function streamRecording(req, res, download) {
  const rec = await db.getRecording(req.user.id, req.params.id);
  if (!rec || !rec.url) return res.status(404).json({ error: "Recording not found." });
  try {
    const upstream = await fetch(rec.url);
    if (!upstream.ok || !upstream.body) return res.status(502).json({ error: "Recording file is not available yet." });
    res.setHeader("Content-Type", upstream.headers.get("content-type") || (rec.format === "wav" ? "audio/wav" : "audio/mpeg"));
    res.setHeader("Content-Disposition", (download ? "attachment" : "inline") + '; filename="vox-recording-' + rec.id + "." + (rec.format || "mp3") + '"');
    const { Readable } = require("stream");
    Readable.fromWeb(upstream.body).pipe(res);
  } catch { return res.status(502).json({ error: "Recording file could not be loaded." }); }
}
app.get("/api/recordings/:id/play", requireCustomer, (req, res) => streamRecording(req, res, false));
app.get("/api/recordings/:id/download", requireCustomer, (req, res) => streamRecording(req, res, true));
app.post("/api/recordings/control", requireCustomer, async (req, res) => {
  const { callId, action } = req.body || {};
  const call = callId ? await db.getCall(req.user.id, callId) : null;
  if (!call || !call.carrierCallId) return res.status(404).json({ error: "Live call not found." });
  const result = action === "stop" ? await carrier.stopRecording(call.carrierCallId) : await carrier.startRecording(call.carrierCallId);
  res.json({ ok: result.ok, action: action === "stop" ? "stop" : "start" });
});

// Outbound call: real Telnyx call only when carrier env is configured;
// otherwise honest 503 carrier_unconfigured and nothing is placed.
app.post("/api/calls/outbound", requireCustomer, async (req, res) => {
  try {
    const { to, name, notes } = req.body || {};
    if (!to) return res.status(400).json({ error: "A destination number (to) is required." });
    if (await db.isDnc(req.user.id, to))
      return res.status(403).json({ error: "Number is on your Do Not Call list — call blocked before dialing.", code: "dnc_blocked" });
    const win = callingWindow(to);
    if (!win.allowed && !(req.body || {}).overrideCallingHours)
      return res.status(403).json({ error: win.note + " Call blocked; supervisor can override.", code: "outside_calling_hours", callingWindow: win });
    // Predictive pacing guard: abandon rate over the cap pauses
    // predictive mode (1 line/agent) — power/preview/manual still work.
    if (/predictive/i.test(String((req.body || {}).mode || ""))) {
      const pacing = pacingPlan(await db.listCalls(req.user.id), { agents: (req.body || {}).agents });
      if (!pacing.predictiveAllowed)
        return res.status(429).json({ error: pacing.note, code: "abandon_guard", pacing });
    }
    const amdCfg = await customerConfig(req.user.id, "amd_config", {});
    const callId = db.newId("call");
    const result = await carrier.createOutboundCall({
      to, customerId: req.user.id, callId,
      webhookUrl: PUBLIC_BASE_URL ? PUBLIC_BASE_URL + "/webhooks/telnyx" : undefined,
      amd: amdCfg.enabled ? amdCfg : null,
      voicemailDrop: amdCfg.enabled && amdCfg.dropOnMachine
        ? { text: amdCfg.voicemailDropText || null, audioUrl: amdCfg.voicemailDropAudioUrl || null } : null,
    });
    await db.logCall(req.user.id, { id: callId, direction: "outbound", to, name, notes, status: result.status || "initiated", carrierCallId: result.callControlId || result.id || null });
    res.status(201).json({ ...result, callId, name: name || null, notes: notes || null, demo: false });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message, code: err.code || null, demoOnly: !carrier.carrierConfigured() });
  }
});

app.get("/api/calls/:callControlId/status", requireCustomer, async (req, res) => {
  try {
    res.json(await carrier.getCallStatus(req.params.callControlId));
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message, code: err.code || null });
  }
});

// Demo call completion: exercises the 45-second auto-build without a
// live carrier. Duration > 45s creates the lead page (idempotent).
app.post("/api/calls/demo-complete", requireCustomer, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await leadpages.autoBuildLeadPage(db, {
      customerId: req.user.id,
      callId: body.callId || db.newId("democall"),
      name: body.name, phone: body.phone, email: body.email,
      notes: body.notes, outcome: body.outcome || "completed",
      durationSeconds: Number(body.durationSeconds), source: "demo_call",
    });
    res.status(result.created ? 201 : 200).json({ demo: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get("/api/lead-pages", requireCustomer, async (req, res) => {
  res.json(await db.listLeadPages(req.user.id));
});

// --- AI replies (provider when key set, scripted fallback otherwise) ----
app.get("/api/ai/status", requireCustomer, (req, res) => res.json(ai.aiStatus()));
app.post("/api/ai/reply", requireCustomer, async (req, res) => {
  try {
    res.json(await ai.generateReply({ message: (req.body || {}).message, context: (req.body || {}).context }));
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.post("/api/quality", requireCustomer, async (req,res)=>{ const b=req.body||{}; res.json(await ai.generateReply({message:"Score this call for quality 1-10 and give coaching notes: "+String(b.transcript||b.notes||"").slice(0,4000),context:"Quality scoring, coaching only"})); });

// --- Five9-parity expansion (Ron Dec 31): inbox, CRM, WEM/QM, speech
// analytics, AMD/voicemail drop, predictive pacing, workflows, surveys,
// secure payment links, SSO config, compliance readiness, global numbers.
// Real where code can be real; config-ready + honest where buyer money,
// an IdP, or certification is required. No cert claims, no fake sync.
function maskConfig(cfg, secretKeys) {
  const out = { ...(cfg || {}) };
  for (const k of secretKeys || ["apiKey", "clientSecret", "token", "password"]) {
    if (out[k]) out[k] = "••••" + String(out[k]).slice(-4);
  }
  return out;
}
async function customerConfig(customerId, key, fallback) {
  return (await db.getSetting(customerId, key, fallback)) || fallback;
}
const POS_WORDS = "great excellent perfect happy love thank thanks awesome wonderful glad pleased satisfied yes definitely".split(" ");
const NEG_WORDS = "bad terrible angry upset cancel refund complaint problem broken hate frustrated disappointed never stop".split(" ");
const KEYWORD_TOPICS = { price:["price","cost","expensive","discount","quote"], cancel:["cancel","cancellation","close account"],
  complaint:["complaint","angry","manager","supervisor","unacceptable"], buy:["buy","order","sign up","subscribe","purchase"],
  callback:["call back","callback","call me"], appointment:["appointment","schedule","book"] };
function analyzeTranscript(text) {
  const raw = String(text || ""); const lower = " " + raw.toLowerCase() + " ";
  const words = raw.trim() ? raw.trim().split(/\s+/) : [];
  // Speaker turns "Agent: ..." / "Customer: ..." drive talk ratio.
  let agentWords = 0, customerWords = 0, turns = 0;
  for (const line of raw.split(/\n+/)) {
    const m = line.match(/^\s*(agent|customer|caller|rep|client)\s*:\s*(.*)$/i);
    if (!m) continue; turns++;
    const n = m[2].trim() ? m[2].trim().split(/\s+/).length : 0;
    if (/agent|rep/i.test(m[1])) agentWords += n; else customerWords += n;
  }
  const talkTotal = agentWords + customerWords;
  const count = (list) => list.reduce((a, w) => a + (lower.split(w).length - 1), 0);
  const pos = count(POS_WORDS), neg = count(NEG_WORDS);
  const keywords = {};
  for (const [topic, terms] of Object.entries(KEYWORD_TOPICS)) { const n = count(terms); if (n) keywords[topic] = n; }
  const sentimentScore = pos + neg === 0 ? 0 : Math.round((pos - neg) / (pos + neg) * 100) / 100;
  return { wordCount: words.length, turns, agentWords, customerWords,
    agentTalkRatio: talkTotal ? Math.round(agentWords / talkTotal * 1000) / 10 : null,
    customerTalkRatio: talkTotal ? Math.round(customerWords / talkTotal * 1000) / 10 : null,
    positiveHits: pos, negativeHits: neg, sentimentScore,
    sentiment: sentimentScore > 0.2 ? "positive" : sentimentScore < -0.2 ? "negative" : "neutral",
    keywords, questions: (raw.match(/\?/g) || []).length,
    method: "transcript keyword/sentiment/talk-ratio analysis (no live transcription claim)" };
}
function pacingPlan(calls, opts = {}) {
  const answered = calls.filter(c => (c.durationSeconds || 0) > 0 || /connected|answered|completed/i.test(c.status || "")).length;
  const abandoned = calls.filter(c => /abandon/i.test(c.outcome || c.status || "")).length;
  const total = calls.length;
  const abandonRate = total ? Math.round(abandoned / total * 1000) / 10 : 0;
  const answerRate = total ? Math.round(answered / total * 1000) / 10 : 0;
  const agents = Math.max(1, Number(opts.agents) || 1);
  const maxAbandon = Number(opts.maxAbandonRate) || 3; // % guard (FTC-style 3%)
  // Lines per agent: scale with answer rate, hard-capped by abandon guard.
  let lines = answerRate >= 60 ? 1 : answerRate >= 35 ? 2 : answerRate >= 20 ? 3 : 4;
  let guard = "ok";
  if (abandonRate > maxAbandon) { lines = 1; guard = "abandon_guard"; }
  else if (abandonRate > maxAbandon * 0.66) { lines = Math.max(1, lines - 1); guard = "abandon_caution"; }
  return { totalCalls: total, answered, abandoned, answerRate, abandonRate,
    maxAbandonRate: maxAbandon, agents, linesPerAgent: lines,
    recommendedConcurrentCalls: agents * lines, guard,
    predictiveAllowed: guard !== "abandon_guard",
    note: guard === "abandon_guard"
      ? "Abandon rate over " + maxAbandon + "% — predictive pacing paused to 1 line/agent until it recovers."
      : "Pacing from your real answer/abandon rates, capped by the abandon-rate guard." };
}
function forecastWem(calls, opts = {}) {
  const aht = Number(opts.ahtSeconds) || (calls.length
    ? Math.max(60, Math.round(calls.reduce((a, c) => a + (c.durationSeconds || 0), 0) / Math.max(1, calls.filter(c => c.durationSeconds > 0).length))) : 300);
  const occupancy = Math.min(0.95, Math.max(0.5, Number(opts.occupancy) || 0.85));
  const byHour = {};
  for (const c of calls) { const h = new Date(c.createdAt).getUTCHours(); byHour[h] = (byHour[h] || 0) + 1; }
  const days = Math.max(1, Number(opts.historyDays) || 7);
  const hours = Object.entries(byHour).map(([hour, n]) => {
    const perHour = n / days;
    const agentsNeeded = Math.max(1, Math.ceil(perHour * aht / 3600 / occupancy));
    return { hourUtc: Number(hour), callsInHistory: n, forecastCallsPerHour: Math.round(perHour * 10) / 10, agentsNeeded };
  }).sort((a, b) => a.hourUtc - b.hourUtc);
  return { ahtSeconds: aht, occupancy, historyDays: days, totalCalls: calls.length, hours,
    peakAgentsNeeded: hours.reduce((a, h) => Math.max(a, h.agentsNeeded), 0),
    method: "hourly call-volume forecast from your call log; agents = calls/hr x AHT / 3600 / occupancy" };
}
async function crmOutbound(customerId, event, payload) {
  const cfg = await customerConfig(customerId, "crm_config", {});
  if (!cfg.webhookUrl) return { sent: false, reason: "no_webhook_configured" };
  try {
    const res = await fetch(cfg.webhookUrl, { method: "POST",
      headers: { "Content-Type": "application/json", ...(cfg.token ? { Authorization: "Bearer " + cfg.token } : {}) },
      body: JSON.stringify({ source: "VoxTheBoxTheCallingPilot", event, at: new Date().toISOString(), ...payload }) });
    return { sent: res.ok, status: res.status };
  } catch (e) { return { sent: false, reason: e.message }; }
}
async function runWorkflows(customerId, trigger, ctx) {
  const rules = (await db.listRecords(customerId, "workflow")).filter(r => r.status === "active" && r.data.trigger === trigger);
  const ran = [];
  for (const rule of rules) {
    const cond = rule.data.condition || {};
    if (cond.disposition && cond.disposition !== ctx.disposition) continue;
    if (cond.channel && cond.channel !== ctx.channel) continue;
    if (cond.contains && !String(ctx.body || "").toLowerCase().includes(String(cond.contains).toLowerCase())) continue;
    const action = rule.data.action || {}; let result = "no_action";
    try {
      if (action.type === "callback" && ctx.phone) {
        await db.addCallback(customerId, { phone: ctx.phone, name: ctx.name, reason: "workflow: " + (rule.data.name || rule.id),
          dueAt: new Date(Date.now() + (Number(action.delayMinutes) || 60) * 60000).toISOString(), callId: ctx.callId });
        result = "callback_created";
      } else if (action.type === "dnc" && ctx.phone) {
        await db.addDnc(customerId, { phone: ctx.phone, reason: "workflow: " + (rule.data.name || rule.id) }); result = "dnc_added";
      } else if (action.type === "inbox_draft") {
        await db.addMessage(customerId, { channel: action.channel || "sms", direction: "outbound", to: ctx.phone,
          body: String(action.template || "").replace(/\{name\}/g, ctx.name || ""), status: "draft" }); result = "draft_created";
      } else if (action.type === "webhook" && action.url) {
        const r = await fetch(action.url, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: "VoxTheBoxTheCallingPilot", trigger, ...ctx }) });
        result = "webhook_" + r.status;
      }
    } catch (e) { result = "error: " + e.message; }
    await db.addRecord(customerId, "workflow_run", { ruleId: rule.id, trigger, result }, { refId: rule.id, status: "done" });
    ran.push({ ruleId: rule.id, name: rule.data.name || null, result });
  }
  return ran;
}

// Omnichannel inbox: SMS / chat / email, one queue, real DB.
app.get("/api/inbox", requireCustomer, async (req, res) => {
  const messages = await db.listMessages(req.user.id, req.query.channel || null);
  const smsCfg = await customerConfig(req.user.id, "sms_config", {});
  res.json({ messages, sms: { enabled: Boolean(smsCfg.enabled),
    messagingProfileConfigured: Boolean(carrier.messagingConfig().profileId),
    webhookUrl: (PUBLIC_BASE_URL || "") + "/webhooks/telnyx/messages/" + req.user.id,
    note: "SMS sends only when you enable it and a Telnyx messaging profile/number is set (buyer spend). Chat is live in Vox now; email sends when an email provider key is set." } });
});
app.post("/api/inbox/send", requireCustomer, async (req, res) => {
  const b = req.body || {}; const channel = ["sms", "chat", "email"].includes(b.channel) ? b.channel : "chat";
  if (!b.to || !b.body) return res.status(400).json({ error: "Recipient (to) and message body are required." });
  if (channel === "sms" && await db.isDnc(req.user.id, b.to))
    return res.status(403).json({ error: "Number is on your Do Not Call list — text blocked.", code: "dnc_blocked" });
  let status = "sent", carrierId = null, note = null;
  if (channel === "sms") {
    const smsCfg = await customerConfig(req.user.id, "sms_config", {});
    if (!smsCfg.enabled || !carrier.messagingConfig().profileId) {
      status = "queued_config_needed";
      note = "Saved to inbox. Enable SMS + set Telnyx messaging profile/number to actually send (buyer spend, nothing charged now).";
    } else {
      try { const r = await carrier.sendSms({ to: b.to, text: b.body }); carrierId = r.carrierId; status = r.status || "sent"; }
      catch (e) { status = "failed"; note = e.message; }
    }
  } else if (channel === "email") {
    if (!RESEND_API_KEY) { status = "queued_config_needed"; note = "Saved to inbox. Email provider key not set yet — nothing sent."; }
    else {
      try {
        const r = await fetch("https://api.resend.com/emails", { method: "POST",
          headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ from: RESEND_FROM, to: [b.to], subject: b.subject || "Message from " + req.user.businessName, text: b.body }) });
        status = r.ok ? "sent" : "failed"; if (!r.ok) note = "Email provider returned " + r.status;
      } catch (e) { status = "failed"; note = e.message; }
    }
  }
  const msg = await db.addMessage(req.user.id, { channel, direction: "outbound", from: req.user.businessName,
    to: b.to, subject: b.subject, body: b.body, status, carrierId, leadId: b.leadId });
  res.status(201).json({ message: msg, note });
});
app.post("/api/inbox/:id/status", requireCustomer, async (req, res) => {
  const msg = await db.updateMessage(req.user.id, req.params.id,
    { status: (req.body || {}).status, assignedAgentId: (req.body || {}).assignedAgentId });
  if (!msg) return res.status(404).json({ error: "Message not found." });
  res.json(msg);
});
app.put("/api/inbox/sms-config", requireCustomer, async (req, res) => {
  const cfg = { enabled: Boolean((req.body || {}).enabled), smsNumber: (req.body || {}).smsNumber || null };
  await db.setSetting(req.user.id, "sms_config", cfg);
  res.json({ sms: cfg, messagingProfileConfigured: Boolean(carrier.messagingConfig().profileId) });
});
// Public website chat into a customer's inbox (their site embeds this).
app.post("/api/chat/:customerId", async (req, res) => {
  const user = await db.getUserById(req.params.customerId);
  if (!user) return res.status(404).json({ error: "Business not found." });
  const b = req.body || {}; if (!b.body) return res.status(400).json({ error: "Message is required." });
  const msg = await db.addMessage(user.id, { channel: "chat", direction: "inbound",
    from: b.name || b.email || "Website visitor", to: user.businessName, body: String(b.body).slice(0, 2000), status: "new" });
  await runWorkflows(user.id, "message_received", { channel: "chat", body: b.body, name: b.name, phone: b.phone });
  res.status(201).json({ ok: true, messageId: msg.id, note: "Message delivered to the business inbox in Vox." });
});

// CRM adapters + screen-pop. Config fields for Salesforce/HubSpot/Zoho/
// webhook; screen-pop is real from Vox leads/calls/messages. No fake
// sync: vendor sync turns on only with the customer's own API/OAuth.
app.get("/api/crm/config", requireCustomer, async (req, res) => {
  const cfg = await customerConfig(req.user.id, "crm_config", {});
  res.json({ crm: maskConfig(cfg), providers: ["salesforce", "hubspot", "zoho", "webhook", "none"],
    inboundWebhookUrl: (PUBLIC_BASE_URL || "") + "/api/crm/webhook/" + req.user.id,
    note: "Screen-pop works now from your Vox leads. Salesforce/HubSpot/Zoho sync is config-ready and activates with your own API/OAuth credentials — Vox never fakes a sync." });
});
app.put("/api/crm/config", requireCustomer, async (req, res) => {
  const b = req.body || {}; const prev = await customerConfig(req.user.id, "crm_config", {});
  const cfg = { provider: ["salesforce", "hubspot", "zoho", "webhook", "none"].includes(b.provider) ? b.provider : "webhook",
    instanceUrl: b.instanceUrl || null, webhookUrl: b.webhookUrl || null,
    apiKey: b.apiKey || prev.apiKey || null, token: b.token || prev.token || null };
  await db.setSetting(req.user.id, "crm_config", cfg);
  res.json({ crm: maskConfig(cfg) });
});
app.get("/api/crm/screen-pop", requireCustomer, async (req, res) => {
  const phone = db.normalizePhone(req.query.phone || ""), email = String(req.query.email || "").toLowerCase();
  const leads = await db.listLeads(req.user.id);
  const lead = leads.find(l => (phone && db.normalizePhone(l.phone) === phone) || (email && String(l.email || "").toLowerCase() === email)) || null;
  const calls = (await db.listCalls(req.user.id)).filter(c => phone && [c.from, c.to].some(n => db.normalizePhone(n) === phone)).slice(0, 10);
  const messages = (await db.listMessages(req.user.id)).filter(m =>
    (phone && [m.from, m.to].some(n => db.normalizePhone(n) === phone)) || (email && [m.from, m.to].some(n => String(n || "").toLowerCase() === email))).slice(0, 10);
  res.json({ found: Boolean(lead), lead, recentCalls: calls, recentMessages: messages,
    pop: lead ? { title: lead.name, phone: lead.phone, email: lead.email, source: lead.source, status: lead.status }
      : { title: "Unknown caller", phone: req.query.phone || null } });
});
app.post("/api/crm/webhook/:customerId", async (req, res) => {
  const user = await db.getUserById(req.params.customerId);
  if (!user) return res.status(404).json({ error: "Business not found." });
  const cfg = await customerConfig(user.id, "crm_config", {});
  if (cfg.token && req.headers["x-vox-token"] !== cfg.token)
    return res.status(401).json({ error: "Invalid CRM webhook token." });
  const b = req.body || {};
  let lead = null;
  if (b.name) lead = await db.addLead(user.id, { name: String(b.name), phone: b.phone, email: b.email, source: "crm:" + (cfg.provider || "webhook") });
  res.status(201).json({ ok: true, lead });
});

// WEM: forecasting + scheduling + adherence basics.
app.get("/api/wem/forecast", requireCustomer, async (req, res) => {
  res.json({ forecast: forecastWem(await db.listCalls(req.user.id),
    { ahtSeconds: req.query.ahtSeconds, occupancy: req.query.occupancy, historyDays: req.query.historyDays }) });
});
app.get("/api/wem/schedules", requireCustomer, async (req, res) => {
  res.json({ schedules: await db.listRecords(req.user.id, "schedule"),
    adherence: await db.listRecords(req.user.id, "adherence") });
});
app.post("/api/wem/schedules", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.agentId || !b.day || !b.start || !b.end)
    return res.status(400).json({ error: "Schedule needs agentId, day, start, and end." });
  res.status(201).json(await db.addRecord(req.user.id, "schedule",
    { agentId: b.agentId, agentName: b.agentName || null, day: b.day, start: b.start, end: b.end }));
});
app.post("/api/wem/adherence", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.agentId || !b.state) return res.status(400).json({ error: "Adherence needs agentId and state." });
  const now = new Date(); const day = now.toISOString().slice(0, 10);
  const hhmm = now.toISOString().slice(11, 16);
  const sched = (await db.listRecords(req.user.id, "schedule"))
    .find(s => s.data.agentId === b.agentId && s.data.day === day);
  const inShift = sched ? (hhmm >= sched.data.start && hhmm <= sched.data.end) : null;
  const adherent = inShift === null ? null : (inShift ? !/break|lunch|offline/i.test(b.state) || b.scheduledBreak === true : /offline|end/i.test(b.state));
  res.status(201).json(await db.addRecord(req.user.id, "adherence",
    { agentId: b.agentId, state: b.state, at: now.toISOString(), scheduled: sched ? sched.data : null, inShift, adherent }));
});

// QM scorecards + coaching.
app.get("/api/qm/scorecards", requireCustomer, async (req, res) => {
  const cards = await db.listRecords(req.user.id, "qm_scorecard");
  const avg = cards.length ? Math.round(cards.reduce((a, c) => a + (c.data.total || 0), 0) / cards.length * 10) / 10 : null;
  res.json({ scorecards: cards, averageScore: avg });
});
app.post("/api/qm/scorecards", requireCustomer, async (req, res) => {
  const b = req.body || {};
  const criteria = ["greeting", "empathy", "accuracy", "compliance", "closing"];
  const scores = {}; let total = 0;
  for (const c of criteria) { scores[c] = Math.max(0, Math.min(20, Number((b.scores || {})[c]) || 0)); total += scores[c]; }
  const analysis = b.transcript ? analyzeTranscript(b.transcript) : null;
  const coaching = b.coaching || (analysis
    ? (analysis.sentiment === "negative" ? "Coach empathy/de-escalation; negative sentiment detected."
      : analysis.agentTalkRatio !== null && analysis.agentTalkRatio > 70 ? "Coach talk ratio: agent talked " + analysis.agentTalkRatio + "% — ask more, listen more."
      : "Solid call. Keep greeting, empathy, and clear next step.")
    : "");
  res.status(201).json(await db.addRecord(req.user.id, "qm_scorecard",
    { callId: b.callId || null, agentId: b.agentId || null, agentName: b.agentName || null,
      scores, total, maxTotal: 100, coaching, analysis }, { refId: b.callId || null }));
});

// Speech analytics from transcripts (stored, searchable by keyword).
app.post("/api/analytics/transcript", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.transcript) return res.status(400).json({ error: "Transcript text is required." });
  const analysis = analyzeTranscript(b.transcript);
  const rec = await db.addRecord(req.user.id, "transcript",
    { callId: b.callId || null, transcript: String(b.transcript).slice(0, 20000), analysis }, { refId: b.callId || null });
  res.status(201).json({ id: rec.id, analysis });
});
app.get("/api/analytics/transcripts", requireCustomer, async (req, res) => {
  let rows = await db.listRecords(req.user.id, "transcript");
  if (req.query.keyword) rows = rows.filter(r => r.data.analysis && r.data.analysis.keywords[req.query.keyword]);
  if (req.query.sentiment) rows = rows.filter(r => r.data.analysis && r.data.analysis.sentiment === req.query.sentiment);
  res.json({ transcripts: rows.map(r => ({ id: r.id, callId: r.data.callId, createdAt: r.createdAt, analysis: r.data.analysis })) });
});

// AMD + voicemail-drop config; predictive pacing.
app.get("/api/dialer/amd", requireCustomer, async (req, res) => {
  res.json({ amd: await customerConfig(req.user.id, "amd_config", { enabled: false, mode: "detect_beep" }),
    note: "Telnyx answering-machine detection + voicemail drop. Code-ready; carrier detection charges apply only on real calls at buyer setup." });
});
app.put("/api/dialer/amd", requireCustomer, async (req, res) => {
  const b = req.body || {};
  const cfg = { enabled: Boolean(b.enabled), mode: ["detect", "detect_beep", "greeting_end"].includes(b.mode) ? b.mode : "detect_beep",
    voicemailDropText: b.voicemailDropText || null, voicemailDropAudioUrl: b.voicemailDropAudioUrl || null,
    dropOnMachine: b.dropOnMachine !== false };
  await db.setSetting(req.user.id, "amd_config", cfg);
  res.json({ amd: cfg });
});
app.get("/api/dialer/pacing", requireCustomer, async (req, res) => {
  const agents = (await db.listAgents(req.user.id)).filter(a => a.status === "active").length || Number(req.query.agents) || 1;
  res.json({ pacing: pacingPlan(await db.listCalls(req.user.id), { agents, maxAbandonRate: req.query.maxAbandonRate }) });
});
app.post("/api/dialer/pacing", requireCustomer, async (req, res) => {
  const b = req.body || {};
  res.json({ pacing: pacingPlan(await db.listCalls(req.user.id), { agents: b.agents, maxAbandonRate: b.maxAbandonRate }) });
});

// Workflow automation rules.
app.get("/api/workflows", requireCustomer, async (req, res) => {
  res.json({ workflows: await db.listRecords(req.user.id, "workflow"),
    runs: (await db.listRecords(req.user.id, "workflow_run")).slice(0, 50),
    triggers: ["disposition", "message_received"], actions: ["callback", "dnc", "inbox_draft", "webhook"] });
});
app.post("/api/workflows", requireCustomer, async (req, res) => {
  const b = req.body || {};
  if (!["disposition", "message_received"].includes(b.trigger)) return res.status(400).json({ error: "Trigger must be disposition or message_received." });
  if (!b.action || !["callback", "dnc", "inbox_draft", "webhook"].includes(b.action.type))
    return res.status(400).json({ error: "Action type must be callback, dnc, inbox_draft, or webhook." });
  res.status(201).json(await db.addRecord(req.user.id, "workflow",
    { name: b.name || "Workflow", trigger: b.trigger, condition: b.condition || {}, action: b.action }));
});
app.post("/api/workflows/:id/status", requireCustomer, async (req, res) => {
  const rec = await db.updateRecord(req.user.id, req.params.id,
    { status: (req.body || {}).active === false ? "paused" : "active" });
  if (!rec || rec.kind !== "workflow") return res.status(404).json({ error: "Workflow not found." });
  res.json(rec);
});

// Post-call surveys.
app.get("/api/surveys", requireCustomer, async (req, res) => {
  const surveys = await db.listRecords(req.user.id, "survey");
  const responses = await db.listRecords(req.user.id, "survey_response");
  res.json({ surveys: surveys.map(s => ({ ...s, respondUrl: (PUBLIC_BASE_URL || "") + "/api/surveys/" + s.id + "/respond",
    responses: responses.filter(r => r.refId === s.id) })) });
});
app.post("/api/surveys", requireCustomer, async (req, res) => {
  const b = req.body || {};
  const questions = Array.isArray(b.questions) && b.questions.length ? b.questions.slice(0, 10)
    : ["How would you rate this call 1-5?", "Was your issue resolved?"];
  const rec = await db.addRecord(req.user.id, "survey", { name: b.name || "Post-call survey", questions });
  res.status(201).json({ ...rec, respondUrl: (PUBLIC_BASE_URL || "") + "/api/surveys/" + rec.id + "/respond" });
});
app.post("/api/surveys/:id/respond", async (req, res) => {
  const survey = await db.getRecordById(req.params.id);
  if (!survey || survey.kind !== "survey") return res.status(404).json({ error: "Survey not found." });
  const b = req.body || {};
  const rec = await db.addRecord(survey.customerId, "survey_response",
    { answers: b.answers || {}, rating: Number(b.rating) || null, phone: b.phone || null, callId: b.callId || null },
    { refId: survey.id, status: "done" });
  res.status(201).json({ ok: true, responseId: rec.id, note: "Thanks — response saved to the business in Vox." });
});

// Secure payment links (Stripe-hosted card entry; Vox never sees cards).
app.get("/api/payment-links", requireCustomer, async (req, res) => {
  res.json({ paymentLinks: await db.listRecords(req.user.id, "payment_link"),
    note: "Card entry happens on Stripe's hosted page (PCI scope stays with Stripe). Creating a link charges nothing." });
});
app.post("/api/payment-links", requireCustomer, async (req, res) => {
  try {
    const b = req.body || {};
    const amountCents = b.amountCents || Math.round(Number(b.amount) * 100);
    const link = await billing.createSecurePaymentLink(
      { amountCents, description: b.description, customerId: req.user.id });
    const rec = await db.addRecord(req.user.id, "payment_link",
      { ...link, description: b.description || "Vox secure payment", phone: b.phone || null, email: b.email || null },
      { refId: link.id });
    res.status(201).json(rec);
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});

// SSO config (OIDC/SAML config-ready; activates with customer's IdP).
app.get("/api/sso/config", requireCustomer, async (req, res) => {
  const cfg = await customerConfig(req.user.id, "sso_config", {});
  res.json({ sso: maskConfig(cfg), status: cfg.issuer || cfg.samlMetadataUrl ? "config_ready" : "not_configured",
    note: "SSO is config-ready: add your Okta/Azure/Google OIDC issuer + client, or SAML metadata. It activates with your identity provider; password login keeps working until then." });
});
app.put("/api/sso/config", requireCustomer, async (req, res) => {
  const b = req.body || {}; const prev = await customerConfig(req.user.id, "sso_config", {});
  const cfg = { protocol: b.protocol === "saml" ? "saml" : "oidc", issuer: b.issuer || null,
    clientId: b.clientId || null, clientSecret: b.clientSecret || prev.clientSecret || null,
    samlMetadataUrl: b.samlMetadataUrl || null, allowedDomain: b.allowedDomain || null };
  await db.setSetting(req.user.id, "sso_config", cfg);
  res.json({ sso: maskConfig(cfg), status: cfg.issuer || cfg.samlMetadataUrl ? "config_ready" : "not_configured" });
});
app.get("/api/auth/sso/start", async (req, res) => {
  const customerId = req.query.customerId;
  if (!customerId) return res.status(400).json({ error: "customerId is required for SSO start." });
  const cfg = await customerConfig(customerId, "sso_config", {});
  if (cfg.protocol === "oidc" && cfg.issuer && cfg.clientId) {
    const url = cfg.issuer.replace(/\/$/, "") + "/authorize?response_type=code&scope=openid%20email%20profile"
      + "&client_id=" + encodeURIComponent(cfg.clientId)
      + "&redirect_uri=" + encodeURIComponent((PUBLIC_BASE_URL || "") + "/api/auth/sso/callback")
      + "&state=" + encodeURIComponent(customerId);
    return res.redirect(url);
  }
  return res.status(501).json({ error: "SSO is config-ready but no identity provider is configured yet for this business. Use email/password login.",
    code: "sso_not_configured" });
});

// Compliance readiness — honest, NOT certified.
app.get("/api/compliance", requireCustomer, async (req, res) => {
  res.json({ certified: false,
    statement: "Vox is NOT HIPAA, SOC 2, or PCI certified today. Readiness below is what is built vs what needs audit/buyer setup. Nobody should claim certification until an auditor signs it.",
    built: ["Recordings supervisor-only, owner has no recording access", "DNC scrub + 8am-9pm calling-window guard",
      "Abandon-rate pacing guard", "Stripe-hosted card entry (cards never touch Vox)",
      "Passwords scrypt-hashed, secrets env-only", "Kill switch with 7-day grace", "Call/message audit log per customer"],
    configReady: ["SSO (OIDC/SAML) with customer IdP", "CRM webhook with token", "AMD + voicemail drop on Telnyx"],
    needsAuditOrBuyerSetup: ["HIPAA BAA + audit", "SOC 2 Type I/II audit", "PCI SAQ attestation for the business",
      "Geo-redundancy / 99.999% uptime (single host today)", "Global number provisioning + local regulatory docs"] });
});

// Global numbers catalog (request = record only, no purchase/spend).
const GLOBAL_NUMBERS = [
  { country: "United States", code: "+1", types: ["local", "toll-free"], status: "available_at_buyer_setup" },
  { country: "Canada", code: "+1", types: ["local", "toll-free"], status: "available_at_buyer_setup" },
  { country: "United Kingdom", code: "+44", types: ["local", "toll-free"], status: "regulatory_docs_may_apply" },
  { country: "Australia", code: "+61", types: ["local", "toll-free"], status: "regulatory_docs_may_apply" },
  { country: "Germany", code: "+49", types: ["local"], status: "regulatory_docs_may_apply" },
  { country: "France", code: "+33", types: ["local"], status: "regulatory_docs_may_apply" },
  { country: "Spain", code: "+34", types: ["local"], status: "regulatory_docs_may_apply" },
  { country: "Mexico", code: "+52", types: ["local"], status: "regulatory_docs_may_apply" },
  { country: "Brazil", code: "+55", types: ["local"], status: "regulatory_docs_may_apply" },
  { country: "India", code: "+91", types: ["local"], status: "regulatory_docs_may_apply" },
];
app.get("/api/global-numbers", requireCustomer, async (req, res) => {
  res.json({ catalog: GLOBAL_NUMBERS, requests: await db.listRecords(req.user.id, "number_request"),
    note: "Catalog + request list. Numbers are bought/provisioned at buyer setup with regulatory docs where required — no purchase happens from this page." });
});
app.post("/api/global-numbers/request", requireCustomer, async (req, res) => {
  const b = req.body || {}; if (!b.country) return res.status(400).json({ error: "Country is required." });
  res.status(201).json(await db.addRecord(req.user.id, "number_request",
    { country: b.country, type: b.type || "local", quantity: Number(b.quantity) || 1 },
    { status: "requested_no_purchase" }));
});

// Interactions: calls + messages + surveys in one timeline.
app.get("/api/interactions", requireCustomer, async (req, res) => {
  const calls = (await db.listCalls(req.user.id)).map(c => ({ kind: "call", at: c.createdAt, ...c }));
  const messages = (await db.listMessages(req.user.id)).map(m => ({ kind: m.channel, at: m.createdAt, ...m }));
  const surveys = (await db.listRecords(req.user.id, "survey_response"))
    .map(r => ({ kind: "survey", at: r.createdAt, id: r.id, ...r.data }));
  const all = [...calls, ...messages, ...surveys].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ interactions: all.slice(0, 200) });
});


// --- owner console --------------------------------------------------------
function requireOwner(req, res, next) {
  if (!ownerEnabled) return res.status(503).json({ error: "Owner access is not enabled on this server (OWNER_EMAIL / OWNER_PASSWORD are not set)." });
  const userId = verifyCookie(parseCookies(req).vox_owner);
  if (userId !== "owner") return res.status(401).json({ error: "Owner login required." });
  next();
}

app.post("/api/owner/login", (req, res) => {
  if (!ownerEnabled) return res.status(503).json({ error: "Owner access is not enabled on this server." });
  const { email, password } = req.body || {};
  if (String(email).toLowerCase() !== OWNER_EMAIL.toLowerCase() || !verifyPassword(String(password || ""), OWNER_PASSWORD_HASH)) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  res.setHeader("Set-Cookie", `vox_owner=${encodeURIComponent(signCookie("owner"))}; HttpOnly; Path=/; SameSite=Lax`);
  res.json({ ok: true, owner: true });
});

app.get("/api/owner/summary", requireOwner, async (req, res) => {
  const customers = await db.listUsers();
  const orders = await db.allOrders();
  res.json({
    customers: customers.length,
    orders: orders.length,
    pendingOwner: orders.filter((o) => o.status === "pending_owner").length,
    billing: customers.map(c => ({ businessName: c.businessName, email: c.email, paidAgents: c.agentCount || 0, monthlyOwed: c.agentCount ? 129 + 112 * c.agentCount : 0 })),
    totalMonthlyOwed: customers.reduce((sum,c)=>sum+(c.agentCount?129+112*c.agentCount:0),0),
    carrier: carrierStatus(),
  });
});

app.get("/api/owner/customers", requireOwner, async (req, res) => res.json(await db.listUsers()));

app.get("/api/owner/orders", requireOwner, async (req, res) => {
  const orders = await db.allOrders();
  const customers = await db.listUsers();
  const byId = Object.fromEntries(customers.map((c) => [c.id, c.email]));
  res.json(orders.map((o) => ({ ...orderView(o), customerId: o.customerId, customerEmail: byId[o.customerId] || null })));
});

app.post("/api/owner/orders/:id/release", requireOwner, async (req, res) => {
  const order = await db.findOrderById(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.kind !== "lead_pool") return res.status(400).json({ error: "Only Lead Pool orders go through owner release." });
  if (!order.paid || order.status !== "pending_owner") {
    return res.status(400).json({ error: "This order cannot be released yet — it must be paid and awaiting owner review first." });
  }
  const now = new Date().toISOString();
  const released = await db.updateOrder(order.id, { status: "released", releasedAt: now, updatedAt: now });
  res.json(orderView(released));
});

// --- owner referral codes + ledger ---------------------------------------
app.post("/api/owner/referral-codes", requireOwner, async (req, res) => {
  const { name, email, code } = req.body || {};
  if (!name || !email || !/^\S+@\S+\.\S+$/.test(String(email))) return res.status(400).json({ error: "Referrer name and a valid email are required." });
  let finalCode = referral.normalizeCode(code);
  try {
    if (finalCode) {
      if (await db.findReferralCode(finalCode)) return res.status(400).json({ error: "That code already exists." });
    } else {
      for (let i = 0; i < 20 && !finalCode; i++) {
        const candidate = referral.generateCode(name);
        if (!(await db.findReferralCode(candidate))) finalCode = candidate;
      }
      if (!finalCode) return res.status(500).json({ error: "Could not generate a unique code. Try again." });
    }
    const row = await db.createReferralCode({ code: finalCode, referrerName: String(name).trim(), referrerEmail: String(email).trim().toLowerCase() });
    res.status(201).json({ ...row, link: (PUBLIC_BASE_URL || "https://voxtheboxthecallingpilot.com") + "/?ref=" + row.code });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.get("/api/owner/referrals", requireOwner, async (req, res) => {
  const [codes, referrals, ledger] = await Promise.all([db.listReferralCodes(), db.listReferrals(), db.listLedger()]);
  const totals = { owedCents: 0, paidCents: 0, voidCents: 0 };
  for (const e of ledger) {
    if (e.status === "owed") totals.owedCents += e.owedCents;
    else if (e.status === "paid") totals.paidCents += e.owedCents;
    else if (e.status === "void") totals.voidCents += e.owedCents;
  }
  const base = PUBLIC_BASE_URL || "https://voxtheboxthecallingpilot.com";
  res.json({ codes: codes.map((c) => ({ ...c, link: base + "/?ref=" + c.code })), referrals, ledger, totals });
});

app.get("/api/owner/referrals/proof", requireOwner, async (req, res) => {
  const code = referral.normalizeCode(req.query.code);
  const email = String(req.query.email || "").trim().toLowerCase();
  const [codes, referrals, ledger, users, orders] = await Promise.all([db.listReferralCodes(), db.listReferrals(), db.listLedger(), db.listUsers(), db.allOrders()]);
  const matchedCodes = codes.filter((c) => (!code || c.code === code) && (!email || c.referrerEmail === email));
  if (!matchedCodes.length) return res.status(404).json({ error: "No referral code found for that code/email." });
  const proof = matchedCodes.map((c) => ({
    code: c.code, link: (PUBLIC_BASE_URL || "https://voxtheboxthecallingpilot.com") + "/?ref=" + c.code,
    referrerName: c.referrerName, referrerEmail: c.referrerEmail, codeCreatedAt: c.createdAt, active: c.active,
    terms: "10% of what referred customer actually pays, first 3 subscription months; trial alone $0; link/code must lock before paying.",
    referrals: referrals.filter((r) => r.code === c.code).map((r) => {
      const user = users.find((u) => u.id === r.referredCustomerId) || {};
      const entries = ledger.filter((e) => e.referralId === r.id).sort((a,b)=>a.monthNumber-b.monthNumber);
      return { referredEmail: r.referredEmail, businessName: user.businessName || null, signupAt: user.createdAt || null,
        lockedAt: r.createdAt, lockSource: r.lockSource, status: r.status,
        plan: { billingPeriod: user.billingPeriod || null, agentCount: user.agentCount || 0, subscriptionStatus: user.subscriptionStatus || null },
        paidOrders: orders.filter((o)=>o.customerId===r.referredCustomerId && o.kind==="subscription").map((o)=>({status:o.status,paid:o.paid,paidAt:o.paidAt,amountCents:o.details&&o.details.amountCents,trialRun:Boolean(o.details&&o.details.trialRun)})),
        months: entries.map((e)=>({month:e.monthNumber,customerPaidCents:e.paidAmountCents,owedCents:e.owedCents,status:e.status,recordedAt:e.createdAt,stripeInvoiceId:e.stripeInvoiceId,paymentIntentId:e.paymentIntentId,sourceRef:e.sourceRef,payoutAt:e.paidAt,payoutMethod:e.payoutMethod})),
        totals: { owedCents: entries.filter(e=>e.status==="owed").reduce((n,e)=>n+e.owedCents,0),
                  paidCents: entries.filter(e=>e.status==="paid").reduce((n,e)=>n+e.owedCents,0),
                  voidCents: entries.filter(e=>e.status==="void").reduce((n,e)=>n+e.owedCents,0) } };
    }),
  }));
  res.json({ generatedAt: new Date().toISOString(), proof });
});

app.post("/api/owner/referral-codes/:code/active", requireOwner, async (req, res) => {
  const row = await db.setReferralCodeActive(referral.normalizeCode(req.params.code), Boolean((req.body || {}).active));
  if (!row) return res.status(404).json({ error: "Code not found." });
  res.json(row);
});

app.post("/api/owner/referral-ledger/:id/:action", requireOwner, async (req, res) => {
  const status = req.params.action === "mark-paid" ? "paid" : req.params.action === "void" ? "void" : null;
  if (!status) return res.status(400).json({ error: "Unknown action." });
  const row = await db.updateLedgerStatus(req.params.id, status, String((req.body || {}).payoutMethod || "").slice(0,80) || null);
  if (!row) return res.status(404).json({ error: "Ledger entry not found." });
  res.json(row);
});

// --- billing result pages --------------------------------------------------
app.get("/billing/success", (req, res) => {
  res.send("<h1>Payment received" + (billing.billingMode === "test" ? " (test mode)" : "") + "</h1><p>Thank you. Lead Pool orders wait for owner review before delivery — no scrub, no delivery.</p>");
});

app.get("/billing/cancel", (req, res) => {
  res.send("<h1>Checkout canceled</h1><p>No charge was made. You can return and try again.</p>");
});

// SPA fallback (after API + static).
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// --- daily visitor summary --------------------------------------------------
// One summary per 24h window when there were human visits. Last-summary
// time persists in settings (customer_id "system"), so restarts and free
// host sleep/wake cycles don't double-send; a startup catch-up covers
// windows that passed while the host slept.
const SUMMARY_INTERVAL_MS = 60 * 60 * 1000;
const SUMMARY_WINDOW_MS = 24 * 60 * 60 * 1000;

function topCounts(values, limit) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

async function maybeSendDailySummary() {
  try {
    const now = new Date();
    const last = await db.getSetting("system", "last_visit_summary_at", null);
    if (!last) {
      await db.setSetting("system", "last_visit_summary_at", now.toISOString());
      return;
    }
    if (now - new Date(last) < SUMMARY_WINDOW_MS) return;
    const visits = await db.visitsSince(last);
    const human = visits.filter((v) => !v.isBot);
    if (!human.length) {
      await db.setSetting("system", "last_visit_summary_at", now.toISOString());
      return;
    }
    const uniques = new Set(human.map((v) => v.ipHash).filter(Boolean)).size;
    const pages = topCounts(human.map((v) => v.path), 5);
    const referrers = topCounts(human.map((v) => v.referrer || "(direct)"), 5);
    const signups = await db.countUsersSince(last);
    const contacts = await db.countContactsSince(last);
    const lines = [
      "Vox visitor summary for the last 24 hours (since " + last + ").",
      "",
      "Page views: " + human.length,
      "Rough unique visitors: " + uniques,
      "New signups: " + signups,
      "Contact/demo requests: " + contacts,
      "",
      "Top pages:",
      ...pages.map(([p, n]) => "  " + p + " — " + n),
      "",
      "Top referrers:",
      ...referrers.map(([r, n]) => "  " + r + " — " + n),
    ];
    const sent = await sendAlertEmail("Vox: daily visitor summary — " + human.length + " views", lines.join("\n"));
    // Advance only on success (or a no-visit window above) so a failed
    // send retries next hour instead of losing the window.
    if (sent) await db.setSetting("system", "last_visit_summary_at", now.toISOString());
  } catch (err) {
    console.warn("[vox] Daily summary check failed: " + (err && err.message ? err.message : "unknown error"));
  }
}

async function main() {
  await db.init();
  maybeSendDailySummary();
  setInterval(maybeSendDailySummary, SUMMARY_INTERVAL_MS).unref();
  if (!billing.billingConfigured) {
    console.warn("[vox] Stripe is not configured (" + billing.billingStatus().reason + "). Billing endpoints answer 503 until BILLING_MODE-matching keys are set.");
  } else {
    console.log("[vox] Stripe billing mode: " + billing.billingMode + ".");
  }
  app.listen(PORT, () => {
    console.log(`[vox] Listening on port ${PORT} (db: ${db.dbKind()}, carrier: ${carrierStatus().configured ? "configured" : "deferred"})`);
  });
}

if (require.main === module) main();

module.exports = { app, hashPassword, verifyPassword, analyzeTranscript, pacingPlan, forecastWem };

app.post("/api/owner/kill-switch", requireOwner, async (req, res) => {
  const { email, on } = req.body || {};
  const user = await db.findUserByEmail(email);
  if (!user) return res.status(404).json({ error: "Customer not found." });
  await db.setSetting(user.id, "kill_switch", on?{at:new Date().toISOString()}:null);
  res.json({ ok: true, email, killSwitch: !!on });
});
