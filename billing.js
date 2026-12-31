// VoxTheBoxTheCallingPilot — Stripe billing (mode-gated test/live).
//
// Subscription Checkout, Lead Pool Checkout, and the Stripe webhook for
// the bundled-model build. Pricing and standing rules match the settled
// product rules (Oct 26, 2026):
//   - Subscription: $129/month base + $112/agent/month, calling bundled
//     in. Yearly base $1,290/year (10 x $129, two months free).
//     Yearly per-agent $1,025/year. The agent count at checkout is the
//     billing record.
//   - Lead Pool: one-time prices by category and size (table below).
//     A successful payment NEVER auto-delivers a Lead Pool order: the
//     order moves to "pending_owner" ("awaiting owner review") and only
//     the platform owner releases it. No scrub, no delivery.
//   - Deactivation proration: a deactivated seat owes $112 / days in
//     month x days active. This module computes that amount (and the
//     matching credit for prepaid days) and records it; it does not issue
//     Stripe refunds or credits automatically.
//   - Payout destination is NEVER in code. Money goes wherever the
//     operator configures inside their own Stripe dashboard — never put
//     bank, routing, or account numbers in this file.
//
// MODE GATE: BILLING_MODE=test (default) accepts only sk_test_/pk_test_.
// BILLING_MODE=live accepts only sk_live_/pk_live_. Any mismatch refuses
// billing with a clear log — flipping to live is an explicit env change
// by the operator, never just pasting a live key.

const SUBSCRIPTION_PRICES = {
  monthly: { base: 129, perAgent: 112 },
  yearly: { base: 1290, perAgent: 1025 },
};

const LEAD_POOL_SIZES = [1000, 2500, 5000, 10000, 20000, 40000, 60000, 100000];

const LEAD_POOL_PRICES = {
  "Home Improvement": [500, 1100, 1900, 3200, 5000, 8000, 9000, 10000],
  Insurance: [600, 1300, 2200, 3600, 6000, 9500, 10800, 12000],
  Solar: [700, 1500, 2600, 4400, 7000, 11200, 12600, 14000],
  "Real Estate": [800, 1700, 2800, 4800, 8000, 12800, 14400, 16000],
  Auto: [400, 900, 1500, 2400, 4000, 6400, 7200, 8000],
  Healthcare: [600, 1300, 2200, 3600, 6000, 9500, 10800, 12000],
  Legal: [1000, 2200, 3800, 6400, 10000, 16000, 18000, 20000],
  "Electric Suppliers": [650, 1400, 2400, 4100, 6500, 10400, 11700, 13000],
  "Natural Gas Suppliers": [550, 1200, 2000, 3500, 5500, 8800, 9900, 11000],
};

const MAX_AGENTS_PER_CHECKOUT = 500;
const crypto = require("crypto");

function subscriptionTotal(billingPeriod, agentCount) {
  const price = SUBSCRIPTION_PRICES[billingPeriod];
  if (!price) throw Object.assign(new Error("Unknown billing period: " + billingPeriod), { statusCode: 400 });
  if (!Number.isInteger(agentCount) || agentCount < 1 || agentCount > MAX_AGENTS_PER_CHECKOUT) {
    throw Object.assign(new Error("Agent count must be a whole number between 1 and " + MAX_AGENTS_PER_CHECKOUT + "."), { statusCode: 400 });
  }
  return price.base + price.perAgent * agentCount;
}

function leadPoolPrice(category, size) {
  const table = LEAD_POOL_PRICES[category];
  if (!table) throw Object.assign(new Error("Unknown Lead Pool category: " + category), { statusCode: 400 });
  const idx = LEAD_POOL_SIZES.indexOf(size);
  if (idx === -1) {
    throw Object.assign(new Error("Unknown Lead Pool size: " + size + " (sizes: " + LEAD_POOL_SIZES.join(", ") + ")."), { statusCode: 400 });
  }
  return table[idx];
}

// Settled proration rule. Returns whole cents, rounded to nearest cent.
function prorationOwedCents({ daysActive, daysInMonth }) {
  if (!Number.isInteger(daysActive) || !Number.isInteger(daysInMonth) || daysInMonth < 28 || daysInMonth > 31) {
    throw new Error("Proration needs whole days and a 28-31 day month.");
  }
  const active = Math.max(0, Math.min(daysActive, daysInMonth));
  return Math.round((11200 * active) / daysInMonth);
}

function prorationCreditCents({ daysActive, daysInMonth }) {
  return 11200 - prorationOwedCents({ daysActive, daysInMonth });
}

// --- Stripe client: explicit mode gate ----------------------------------
function resolveBillingConfig(env) {
  const mode = String(env.BILLING_MODE || "test").toLowerCase();
  const secret = env.STRIPE_SECRET_KEY || "";
  const publishable = env.STRIPE_PUBLISHABLE_KEY || "";
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET || "";
  if (mode !== "test" && mode !== "live") {
    return { mode, configured: false, reason: "invalid_mode", secret, publishable, webhookSecret,
      message: "BILLING_MODE must be 'test' or 'live' (got an unsupported value). Billing is disabled." };
  }
  if (!secret) {
    return { mode, configured: false, reason: "missing_secret", secret, publishable, webhookSecret,
      message: "STRIPE_SECRET_KEY is not set. Billing is disabled until " + mode + "-mode keys are set." };
  }
  const wantSecret = mode === "live" ? "sk_live_" : "sk_test_";
  const wantPublishable = mode === "live" ? "pk_live_" : "pk_test_";
  if (!secret.startsWith(wantSecret) || (publishable && !publishable.startsWith(wantPublishable))) {
    return { mode, configured: false, reason: "key_mode_mismatch", secret, publishable, webhookSecret,
      message: "Stripe key/mode mismatch: BILLING_MODE=" + mode + " requires " + wantSecret + " / " + wantPublishable +
        " keys, but the configured keys are a different type. Billing is disabled; no charge can be created." };
  }
  return { mode, configured: true, reason: "ok", secret, publishable, webhookSecret,
    message: "Stripe " + mode + " mode is configured." };
}

const billingConfig = resolveBillingConfig(process.env);
const BILLING_MODE = billingConfig.mode;
const STRIPE_SECRET_KEY = billingConfig.secret;
const STRIPE_PUBLISHABLE_KEY = billingConfig.publishable;
const STRIPE_WEBHOOK_SECRET = billingConfig.webhookSecret;

let stripeSdk = null;
let stripeSdkMissing = false;
try {
  stripeSdk = require("stripe");
} catch {
  stripeSdkMissing = true;
}

const stripeHasLiveKey =
  STRIPE_SECRET_KEY.startsWith("sk_live_") || STRIPE_PUBLISHABLE_KEY.startsWith("pk_live_");

let stripe = null;
if (!stripeSdkMissing && billingConfig.configured) {
  stripe = stripeSdk(STRIPE_SECRET_KEY);
}
if (!billingConfig.configured && billingConfig.reason !== "missing_secret") {
  console.warn("[vox] " + billingConfig.message);
}

const billingConfigured = Boolean(stripe);
const billingMode = billingConfigured ? BILLING_MODE : "not_configured";
const webhookConfigured = Boolean(stripe && STRIPE_WEBHOOK_SECRET);

function billingStatus() {
  return { configured: billingConfigured, mode: billingMode, requestedMode: BILLING_MODE,
    webhookConfigured, reason: billingConfigured ? "ok" : billingConfig.reason };
}

function billingNotConfiguredMessage() {
  if (stripeSdkMissing) return "Stripe payments are not set up on this server yet: the Stripe SDK is not installed (run `npm install`).";
  return "Stripe payments are not set up on this server yet: " + billingConfig.message;
}

function checkoutBaseUrl(publicBaseUrl, port) {
  if (publicBaseUrl) return publicBaseUrl;
  return "http://localhost:" + port;
}

async function createSubscriptionCheckout({ customer, billingPeriod, agentCount, baseUrl, createOrder, trialRun, referralCode }) {
  if (!billingConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  const totalCents = subscriptionTotal(billingPeriod, agentCount) * 100;
  const price = SUBSCRIPTION_PRICES[billingPeriod];
  const interval = billingPeriod === "yearly" ? "year" : "month";
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: customer.email,
    line_items: [
      ...(trialRun ? [{ price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot 3-day test run" }, unit_amount: 4900 + 5600 * Number(agentCount) }, quantity: 1 }] : []),
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot platform subscription" }, recurring: { interval }, unit_amount: price.base * 100 }, quantity: 1 },
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot agent seat" }, recurring: { interval }, unit_amount: price.perAgent * 100 }, quantity: agentCount },
    ],
    success_url: baseUrl + "/billing/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: baseUrl + "/billing/cancel",
    metadata: { kind: "subscription", customerId: customer.id, billingPeriod, agentCount: String(agentCount), trialRun: trialRun ? "49_3day" : "none", referralCode: referralCode || "" },
    subscription_data: { ...(trialRun ? { trial_period_days: 3 } : {}), metadata: { customerId: customer.id, referralCode: referralCode || "" } },
  });
  const order = await createOrder({ customerId: customer.id, kind: "subscription", details: { billingPeriod, agentCount, amountCents: totalCents, trialRun: Boolean(trialRun), trialAmountCents: trialRun ? 4900 + 5600 * Number(agentCount) : 0, referralCode: referralCode || null } });
  return { order, checkoutUrl: session.url, sessionId: session.id };
}

async function createLeadPoolCheckout({ customer, category, size, baseUrl, createOrder }) {
  if (!billingConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  const amountCents = leadPoolPrice(category, size) * 100;
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer_email: customer.email,
    line_items: [
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot Lead Pool — " + category + " (" + size.toLocaleString("en-US") + " leads)" }, unit_amount: amountCents }, quantity: 1 },
    ],
    success_url: baseUrl + "/billing/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: baseUrl + "/billing/cancel",
    metadata: { kind: "lead_pool", customerId: customer.id, category, size: String(size) },
  });
  const order = await createOrder({ customerId: customer.id, kind: "lead_pool", details: { category, size, amountCents } });
  return { order, checkoutUrl: session.url, sessionId: session.id };
}

// Secure payment link (PCI: card entry happens on Stripe's hosted
// page, never in Vox). Creating a link charges nothing.
async function createSecurePaymentLink({ amountCents, description, customerId }) {
  if (!billingConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  const amount = Math.round(Number(amountCents));
  if (!Number.isFinite(amount) || amount < 50) throw Object.assign(new Error("Payment link amount must be at least $0.50."), { statusCode: 400 });
  const link = await stripe.paymentLinks.create({
    line_items: [{ price_data: { currency: "usd",
      product_data: { name: String(description || "Vox secure payment").slice(0, 120) },
      unit_amount: amount }, quantity: 1 }],
    metadata: { kind: "secure_payment_link", customerId: customerId || "" },
  });
  return { id: link.id, url: link.url, amountCents: amount, active: link.active !== false };
}

function verifyStripeWebhook(rawBody, signatureHeader) {
  if (!webhookConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  if (!signatureHeader) throw Object.assign(new Error("Missing Stripe signature header."), { statusCode: 400 });
  try {
    return stripe.webhooks.constructEvent(rawBody, signatureHeader, STRIPE_WEBHOOK_SECRET);
  } catch {
    throw Object.assign(new Error("Invalid Stripe webhook signature."), { statusCode: 400 });
  }
}

// Pure order-state transition for a completed checkout. Takes the order
// store functions so this module stays free of storage details. A paid
// Lead Pool order NEVER jumps straight to released.
async function applyCheckoutCompleted(event, { findOrderBySessionId, updateOrder }) {
  const session = event.data && event.data.object ? event.data.object : {};
  const order = session.id ? await findOrderBySessionId(session.id) : null;
  if (!order) return { order: null, customerId: null, subscriptionChange: null };
  if (order.paid) return { order, customerId: order.customerId, subscriptionChange: null };

  const now = new Date().toISOString();
  const patch = { paid: true, paidAt: now, updatedAt: now };
  if (session.subscription) patch.stripeSubscriptionId = session.subscription;
  let subscriptionChange = null;
  if (order.kind === "lead_pool") {
    patch.status = "pending_owner";
  } else if (order.kind === "subscription") {
    patch.status = "released";
    subscriptionChange = {
      status: "active",
      billingPeriod: order.details.billingPeriod,
      agentCount: order.details.agentCount,
      stripeSubscriptionId: patch.stripeSubscriptionId || order.stripeSubscriptionId || null,
      stripeCustomerId: typeof session.customer === "string" ? session.customer : null,
      updatedAt: now,
    };
  }
  const updated = await updateOrder(order.id, patch);
  return { order: updated, customerId: order.customerId, subscriptionChange };
}

function applySubscriptionEvent(event) {
  const sub = event.data && event.data.object ? event.data.object : {};
  const type = event.type || "";
  if (type === "customer.subscription.deleted") return { status: "canceled", stripeSubscriptionId: sub.id || null };
  if (type === "customer.subscription.updated") return { status: sub.status || "active", stripeSubscriptionId: sub.id || null };
  return null;
}

// --- referral program (terms Dec 28 2026: 10% first 3 paid months) ---
const REFERRAL_RATE = 0.10;
const REFERRAL_MAX_MONTHS = 3;

function normalizeCode(code) {
  return String(code || "").trim().toUpperCase().replace(/\s+/g, "");
}

function generateCode(name) {
  const base = String(name || "REFERRER").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "REFERRER";
  const num = String(crypto.randomInt(1000, 10000));
  return "VOX-" + base + "-" + num;
}

function owedCents(paidAmountCents) {
  return Math.round(Number(paidAmountCents || 0) * REFERRAL_RATE);
}

// Validate a code for a would-be customer. Returns {ok} or {ok:false,error,code}
function validateReferral(codeRow, customerEmail) {
  if (!codeRow) return { ok: false, error: "That referral code is not valid.", code: "invalid_referral_code" };
  if (!codeRow.active) return { ok: false, error: "That referral code is no longer active.", code: "inactive_referral_code" };
  if (customerEmail && String(customerEmail).toLowerCase() === String(codeRow.referrerEmail || "").toLowerCase()) {
    return { ok: false, error: "You cannot use your own referral code.", code: "self_referral" };
  }
  return { ok: true };
}

// Extract the subscription (recurring) amount from a Stripe invoice.
// One-time lines (the $49+$56/agent trial fee) are excluded, so a trial
// invoice earns $0. Returns {amountCents, interval} or null.
function invoiceSubscriptionAmount(invoice) {
  const lines = invoice && invoice.lines && Array.isArray(invoice.lines.data) ? invoice.lines.data : null;
  if (lines && lines.length) {
    let total = 0;
    let interval = null;
    for (const line of lines) {
      const recurring = (line.price && line.price.recurring) || line.recurring || null;
      const isRecurring = Boolean(recurring) || line.type === "subscription";
      if (!isRecurring) continue;
      // During a trial the recurring lines are $0; only count real money.
      total += Number(line.amount || 0);
      if (recurring && recurring.interval) interval = recurring.interval;
      else if (line.period && line.period.end && line.period.start && line.period.end - line.period.start > 200 * 86400) interval = "year";
      else if (!interval) interval = "month";
    }
    if (total <= 0) return null;
    return { amountCents: total, interval: interval || "month" };
  }
  // No line detail: only trust renewal invoices (subscription_cycle);
  // a create invoice without lines could be trial-fee only.
  if (invoice && invoice.billing_reason === "subscription_cycle" && Number(invoice.amount_paid) > 0) {
    return { amountCents: Number(invoice.amount_paid), interval: "month" };
  }
  return null;
}

// Record a paid subscription payment against the customer's locked
// referral, capped at the first 3 months. Idempotent by sourceRef
// (Stripe invoice id / checkout session id). Yearly payments are split
// into monthly equivalents and cover months 1-3 at once.
// Returns {recorded:[ledgerEntries], reason} — reason explains $0 cases.
async function recordSubscriptionPayment(db, { customerId, customerEmail, amountCents, interval, sourceRef, stripeInvoiceId, paymentIntentId }) {
  if (!amountCents || Number(amountCents) <= 0) return { recorded: [], reason: "no_subscription_payment" };
  const referral = customerId ? await db.findReferralByCustomer(customerId) : null;
  if (!referral) return { recorded: [], reason: "no_referral_locked" };
  if (referral.status === "void") return { recorded: [], reason: "referral_void" };
  if (customerEmail && referral.referrerEmail && String(customerEmail).toLowerCase() === String(referral.referrerEmail).toLowerCase()) {
    return { recorded: [], reason: "self_referral" };
  }
  if (sourceRef && await db.findLedgerBySourceRef(sourceRef)) {
    return { recorded: [], reason: "already_recorded" };
  }
  if (db.findLedgerByPayment && await db.findLedgerByPayment({ stripeInvoiceId, paymentIntentId })) {
    return { recorded: [], reason: "already_recorded_payment" };
  }
  // Checkout-session and invoice.paid can both fire for the SAME first
  // subscription payment with different source refs / payment intents.
  // Cross-source duplicate guard: same referral + same amount within 7 days.
  {
    const prior = await db.listLedgerForReferral(referral.id);
    const perMonth = interval === "year" ? Math.round(Number(amountCents) / 12) : Number(amountCents);
    const dup = prior.find((e) => e.status !== "void" && e.paidAmountCents === perMonth &&
      Math.abs(Date.now() - Date.parse(e.createdAt)) < 7 * 86400000 &&
      String(e.sourceRef || "").split(":")[0] !== String(sourceRef || "").split(":")[0]);
    if (dup) return { recorded: [], reason: "already_recorded_cross_source" };
  }
  const existing = (await db.listLedgerForReferral(referral.id)).filter((e) => e.status !== "void");
  const monthsUsed = existing.length;
  if (monthsUsed >= REFERRAL_MAX_MONTHS) return { recorded: [], reason: "cap_3_months_reached" };

  const monthsCovered = interval === "year" ? REFERRAL_MAX_MONTHS - monthsUsed : 1;
  const perMonthCents = interval === "year" ? Math.round(Number(amountCents) / 12) : Number(amountCents);
  const recorded = [];
  for (let i = 0; i < monthsCovered; i++) {
    const entry = await db.createLedgerEntry({
      referralId: referral.id, code: referral.code,
      referredCustomerId: referral.referredCustomerId, referredEmail: referral.referredEmail,
      monthNumber: monthsUsed + i + 1,
      paidAmountCents: perMonthCents, owedCents: owedCents(perMonthCents),
      status: "owed",
      sourceRef: i === 0 ? (sourceRef || null) : (sourceRef ? sourceRef + "#" + (i + 1) : null),
      stripeInvoiceId: stripeInvoiceId || null, paymentIntentId: paymentIntentId || null,
    });
    recorded.push(entry);
  }
  if (referral.status === "pending") await db.updateReferralStatus(referral.id, "active");
  return { recorded, reason: "recorded" };
}


module.exports = {
  SUBSCRIPTION_PRICES, LEAD_POOL_SIZES, LEAD_POOL_PRICES, MAX_AGENTS_PER_CHECKOUT,
  subscriptionTotal, leadPoolPrice, prorationOwedCents, prorationCreditCents,
  billingConfigured, billingMode, BILLING_MODE, billingStatus, resolveBillingConfig,
  webhookConfigured, stripeHasLiveKey, stripeSdkMissing,
  billingNotConfiguredMessage, checkoutBaseUrl,
  createSubscriptionCheckout, createLeadPoolCheckout, createSecurePaymentLink,
  verifyStripeWebhook, applyCheckoutCompleted, applySubscriptionEvent,
  REFERRAL_RATE, REFERRAL_MAX_MONTHS, normalizeCode, generateCode, owedCents, validateReferral, invoiceSubscriptionAmount, recordSubscriptionPayment,
};
