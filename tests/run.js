// Vox automated tests — no network, no real keys/charges/calls.
process.env.SQLITE_FILE = require("path").join(__dirname, "test-" + process.pid + ".sqlite");
delete process.env.DATABASE_URL;

const assert = require("assert");
const fs = require("fs");
const crypto = require("crypto");

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

(async () => {
  const billing = require("../billing");
  const carrier = require("../carrier");
  const ai = require("../ai");
  const leadpages = require("../leadpages");
  const db = require("../db");

  // --- billing mode gate ---
  await t("billing default test mode accepts test keys", () => {
    const c = billing.resolveBillingConfig({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x" });
    assert.strictEqual(c.configured, true); assert.strictEqual(c.mode, "test");
  });
  await t("billing live keys refused in test mode", () => {
    const c = billing.resolveBillingConfig({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" });
    assert.strictEqual(c.configured, false); assert.strictEqual(c.reason, "key_mode_mismatch");
  });
  await t("billing BILLING_MODE=live accepts live keys", () => {
    const c = billing.resolveBillingConfig({ BILLING_MODE: "live", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" });
    assert.strictEqual(c.configured, true); assert.strictEqual(c.mode, "live");
  });
  await t("billing test keys refused in live mode + invalid mode refused", () => {
    assert.strictEqual(billing.resolveBillingConfig({ BILLING_MODE: "live", STRIPE_SECRET_KEY: "sk_test_x" }).configured, false);
    assert.strictEqual(billing.resolveBillingConfig({ BILLING_MODE: "prod", STRIPE_SECRET_KEY: "sk_live_x" }).reason, "invalid_mode");
    assert.strictEqual(billing.resolveBillingConfig({}).reason, "missing_secret");
  });
  await t("pricing $129+$112, 5 agents $689, proration $56", () => {
    assert.strictEqual(billing.subscriptionTotal("monthly", 1), 241);
    assert.strictEqual(billing.subscriptionTotal("monthly", 5), 689);
    assert.strictEqual(billing.prorationOwedCents({ daysActive: 15, daysInMonth: 30 }), 5600);
  });

  // --- carrier unconfigured + Telnyx layer ---
  await t("carrier unconfigured is honest demoOnly", () => {
    const s = carrier.carrierStatus({});
    assert.strictEqual(s.configured, false); assert.strictEqual(s.demoOnly, true); assert.strictEqual(s.carrier, "deferred");
  });
  await t("carrier outbound refuses without key (no call placed)", async () => {
    await assert.rejects(() => carrier.createOutboundCall({ to: "+15550001111" }, async () => { throw new Error("must not fetch"); }, {}),
      (e) => e.code === "carrier_unconfigured" && e.statusCode === 503);
  });
  await t("carrier outbound builds Telnyx request when configured (mock fetch)", async () => {
    const env = { TELNYX_API_KEY: "KEY_test", TELNYX_CONNECTION_ID: "conn1", TELNYX_FROM_NUMBER: "+15550002222" };
    let seen = null;
    const mock = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ data: { call_control_id: "cc1", call_leg_id: "leg1" } }) }; };
    const r = await carrier.createOutboundCall({ to: "+15550001111", customerId: "cus1", callId: "call1" }, mock, env);
    assert.strictEqual(r.callControlId, "cc1");
    assert.ok(seen.url.endsWith("/calls"));
    const body = JSON.parse(seen.opts.body);
    assert.strictEqual(body.connection_id, "conn1"); assert.strictEqual(body.from, "+15550002222");
    assert.strictEqual(JSON.parse(Buffer.from(body.client_state, "base64").toString()).customerId, "cus1");
    assert.strictEqual(carrier.carrierStatus(env).carrier, "telnyx");
  });
  await t("telnyx webhook Ed25519 verification", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const der = publicKey.export({ type: "spki", format: "der" });
    const rawPub = der.subarray(der.length - 32).toString("base64");
    const body = Buffer.from(JSON.stringify({ data: { event_type: "call.hangup" } }));
    const ts = "1700000000";
    const sig = crypto.sign(null, Buffer.concat([Buffer.from(ts + "|"), body]), privateKey).toString("base64");
    assert.strictEqual(carrier.verifyTelnyxWebhook(body, sig, ts, rawPub).verified, true);
    assert.strictEqual(carrier.verifyTelnyxWebhook(body, sig, "1700000001", rawPub).verified, false);
  });
  await t("telnyx event parse: duration from start/end, client_state", () => {
    const ev = carrier.parseCallEvent({ data: { event_type: "call.hangup", payload: {
      call_control_id: "cc9", from: "+1", to: "+2", direction: "incoming",
      start_time: "2026-12-15T00:00:00Z", end_time: "2026-12-15T00:01:00Z",
      client_state: Buffer.from(JSON.stringify({ customerId: "cus9", callId: "call9" })).toString("base64"),
    } } });
    assert.strictEqual(ev.durationSeconds, 60); assert.strictEqual(ev.customerId, "cus9"); assert.strictEqual(ev.ended, true);
  });

  // --- AI fallback ---
  await t("ai unconfigured uses scripted fallback", async () => {
    assert.strictEqual(ai.aiStatus({}).configured, false);
    const r = await ai.generateReply({ message: "how much does it cost?" }, async () => { throw new Error("must not fetch"); }, {});
    assert.strictEqual(r.source, "scripted_fallback"); assert.ok(r.reply.includes("$129"));
  });
  await t("ai provider path (mock fetch) + error falls back", async () => {
    const env = { AI_API_KEY: "k", AI_MODEL: "m" };
    const ok = await ai.generateReply({ message: "hi" }, async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "Hello from provider" } }] }) }), env);
    assert.strictEqual(ok.source, "provider"); assert.strictEqual(ok.reply, "Hello from provider");
    const bad = await ai.generateReply({ message: "hi" }, async () => ({ ok: false, status: 500, json: async () => ({}) }), env);
    assert.strictEqual(bad.source, "scripted_fallback");
  });

  // --- 45s auto-build + lead import (sqlite) ---
  await db.init();
  const user = await db.createUser({ businessName: "Test Co", email: "test@example.com", passwordHash: "x" });
  await t("44s call: no lead page", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c44", name: "A", durationSeconds: 44 });
    assert.strictEqual(r.leadPage, null); assert.strictEqual(r.reason, "under_threshold");
  });
  await t("45s exactly: no lead page (over 45 required)", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c45", name: "A", durationSeconds: 45 });
    assert.strictEqual(r.leadPage, null);
  });
  await t("46s call: lead page built with call info", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c46", name: "Jane", phone: "+1555", notes: "wants quote", outcome: "interested", durationSeconds: 46 });
    assert.strictEqual(r.created, true); assert.strictEqual(r.leadPage.name, "Jane"); assert.strictEqual(r.leadPage.durationSeconds, 46);
  });
  await t("duplicate call end: idempotent, still one page", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c46", name: "Jane", durationSeconds: 90 });
    assert.strictEqual(r.created, false);
    const pages = await db.listLeadPages(user.id);
    assert.strictEqual(pages.length, 1);
  });
  await t("lead import lands in dialer list", async () => {
    await db.addLead(user.id, { name: "Imported One", phone: "+15550003333", source: "import" });
    await db.addLead(user.id, { name: "Imported Two", source: "import" });
    const leads = await db.listLeads(user.id);
    assert.strictEqual(leads.length, 2);
    assert.ok(leads.some((l) => l.name === "Imported One" && l.phone === "+15550003333"));
  });

  await t("SEO landing pages, sitemap, pricing truth", () => {
    const slugs = ["ai-contact-center-software","call-center-dialer-software","contact-center-software-calling-included","five9-alternative","missed-calls-costing-business","remote-mobile-call-center-software","call-center-software-small-business","bpo-contact-center-software","insurance-solar-sales-dialer-software"];
    const sitemap = fs.readFileSync("public/sitemap.xml", "utf8");
    for (const slug of slugs) {
      const page = fs.readFileSync("public/" + slug + ".html", "utf8");
      assert.ok(page.includes("$49") && page.includes("$56") && page.includes("$129") && page.includes("$112"));
      assert.ok(!page.toLowerCase().includes("lives on your phone"));
      assert.ok(sitemap.includes("https://voxtheboxthecallingpilot.com/" + slug + ".html"));
    }
    const home = fs.readFileSync("public/index.html", "utf8");
    assert.ok(home.includes("AI contact center software with a CRM web dialer"));
    assert.ok(home.includes("/five9-alternative.html"));
  });

  await t("referral terms page, links, sitemap", () => {
    const page = fs.readFileSync("public/referral.html", "utf8");
    for (const x of ["10%","first 3 subscription months","trial alone","$24.10","$72.30","$68.90","$206.70","December 28, 2026","No self-referrals","Limited program"]) assert.ok(page.includes(x), x);
    assert.ok(!page.toLowerCase().includes("lives on your phone"));
    const home = fs.readFileSync("public/index.html", "utf8");
    assert.ok((home.match(/\/referral\.html/g) || []).length >= 3);
    assert.ok(fs.readFileSync("public/sitemap.xml","utf8").includes("https://voxtheboxthecallingpilot.com/referral.html"));
  });

  await t("referral math, trial $0, cap 3, self/invalid block", async () => {
    const referral = billing;
    assert.strictEqual(referral.owedCents(24100), 2410); // $241 -> $24.10
    assert.strictEqual(referral.owedCents(68900), 6890); // $689 -> $68.90
    assert.ok(/^VOX-JOHNSMITH-\d{4}$/.test(referral.generateCode("John Smith")));
    // trial invoice: one-time trial fee + $0 recurring = earns nothing
    assert.strictEqual(referral.invoiceSubscriptionAmount({ billing_reason: "subscription_create", amount_paid: 10500,
      lines: { data: [{ amount: 10500 }, { amount: 0, price: { recurring: { interval: "month" } } }] } }), null);
    // conversion invoice: recurring $241 counts, trial fee excluded
    assert.deepStrictEqual(referral.invoiceSubscriptionAmount({ billing_reason: "subscription_cycle",
      lines: { data: [{ amount: 4900 }, { amount: 24100, price: { recurring: { interval: "month" } } }] } }),
      { amountCents: 24100, interval: "month" });

    const code = await db.createReferralCode({ code: "VOX-JOHNSMITH-4821", referrerName: "John", referrerEmail: "john@example.com" });
    assert.strictEqual(referral.validateReferral(code, "buyer@example.com").ok, true);
    assert.strictEqual(referral.validateReferral(code, "john@example.com").code, "self_referral");
    assert.strictEqual(referral.validateReferral(null, "buyer@example.com").code, "invalid_referral_code");
    assert.strictEqual(referral.validateReferral({ ...code, active: false }, "buyer@example.com").ok, false);

    const buyer = await db.createUser({ businessName: "Buyer Co", email: "buyer@example.com", passwordHash: "x" });
    await db.createReferral({ code: code.code, referrerName: "John", referrerEmail: "john@example.com", referredCustomerId: buyer.id, referredEmail: buyer.email });
    // trial payment alone: $0, nothing recorded
    let r = await referral.recordSubscriptionPayment(db, { customerId: buyer.id, customerEmail: buyer.email, amountCents: 0, sourceRef: "invoice:trial" });
    assert.strictEqual(r.recorded.length, 0);
    for (let m = 1; m <= 3; m++) {
      r = await referral.recordSubscriptionPayment(db, { customerId: buyer.id, customerEmail: buyer.email, amountCents: 24100, interval: "month", sourceRef: "invoice:m" + m, stripeInvoiceId: "in_m" + m });
      assert.strictEqual(r.recorded.length, 1); assert.strictEqual(r.recorded[0].monthNumber, m); assert.strictEqual(r.recorded[0].owedCents, 2410);
    }
    // duplicate webhook + month 4: capped/idempotent
    r = await referral.recordSubscriptionPayment(db, { customerId: buyer.id, customerEmail: buyer.email, amountCents: 24100, sourceRef: "invoice:m3" });
    assert.strictEqual(r.reason, "already_recorded");
    r = await referral.recordSubscriptionPayment(db, { customerId: buyer.id, customerEmail: buyer.email, amountCents: 24100, sourceRef: "invoice:m4" });
    assert.strictEqual(r.reason, "cap_3_months_reached");
    const ledger = await db.listLedger();
    assert.strictEqual(ledger.filter((e) => e.status === "owed").reduce((a, e) => a + e.owedCents, 0), 7230);
    // mark paid + refund void
    await db.updateLedgerStatus(ledger[0].id, "paid");
    assert.strictEqual((await db.listLedger()).find((e) => e.id === ledger[0].id).status, "paid");
    await db.voidLedgerByPayment({ stripeInvoiceId: "in_m1" });
    assert.strictEqual((await db.listLedger()).filter((e) => e.status === "void").length, 1);
    // frontend boxes + owner UI present
    const home = fs.readFileSync("public/index.html", "utf8");
    for (const x of ["su-referral", "bill-referral", "Referral codes + ledger", "ownerCreateReferralCode"]) assert.ok(home.includes(x) || fs.readFileSync("public/app.js", "utf8").includes(x), x);
    assert.ok(fs.readFileSync("public/app.js", "utf8").includes('get("ref")'));
  });

  await t("referral proof audit: cross-source dedupe, lock source, payout method, exact wording", async () => {
    const referral = billing;
    const code2 = await db.createReferralCode({ code: "VOX-PROOF-1001", referrerName: "Proof Pat", referrerEmail: "pat@example.com" });
    const buyer2 = await db.createUser({ businessName: "Proof Buyer", email: "proofbuyer@example.com", passwordHash: "x" });
    const locked = await db.createReferral({ code: code2.code, referrerName: "Proof Pat", referrerEmail: "pat@example.com", referredCustomerId: buyer2.id, referredEmail: buyer2.email, lockSource: "share_link" });
    assert.strictEqual(locked.lockSource, "share_link");
    const dupLock = await db.createReferral({ code: "VOX-OTHER-9999", referrerName: "Other", referrerEmail: "o@example.com", referredCustomerId: buyer2.id, referredEmail: buyer2.email });
    assert.strictEqual(dupLock.code, code2.code, "duplicate lock keeps first code");
    let r = await referral.recordSubscriptionPayment(db, { customerId: buyer2.id, customerEmail: buyer2.email, amountCents: 24100, interval: "month", sourceRef: "checkout:cs_proof", paymentIntentId: "pi_proof" });
    assert.strictEqual(r.recorded.length, 1);
    r = await referral.recordSubscriptionPayment(db, { customerId: buyer2.id, customerEmail: buyer2.email, amountCents: 24100, interval: "month", sourceRef: "invoice:in_proof", stripeInvoiceId: "in_proof", paymentIntentId: "pi_other" });
    assert.strictEqual(r.recorded.length, 0, "checkout+invoice same payment must not double-count");
    assert.strictEqual(r.reason, "already_recorded_cross_source");
    const entry = (await db.listLedgerForReferral(locked.id))[0];
    await db.updateLedgerStatus(entry.id, "paid", "Cash App");
    const paidEntry = (await db.listLedgerForReferral(locked.id))[0];
    assert.strictEqual(paidEntry.payoutMethod, "Cash App"); assert.ok(paidEntry.paidAt);
    await db.voidLedgerByPayment({ paymentIntentId: "pi_proof" });
    assert.strictEqual((await db.listLedgerForReferral(locked.id))[0].status, "void", "refund voids");
    const srv = fs.readFileSync("server.js", "utf8"), js = fs.readFileSync("public/app.js", "utf8"), page = fs.readFileSync("public/referral.html", "utf8");
    for (const x of ["/api/owner/referrals/proof", "referral_after_payment", "lockedAt", "lockSource", "payoutMethod"]) assert.ok(srv.includes(x), x);
    for (const x of ["ownerReferralProof", "Proof record", "vox_ref_at", "validateReferralBox"]) assert.ok(js.includes(x), x);
    assert.ok(page.includes("Your referral comes from your share link. Share your personal Vox link. When somebody clicks your link, signs up, and subscribes — not just the trial — you get 10% of what they pay for their first 3 months. Your link/code must be used before they pay, that's how we prove it's your referral."));
  });

  await t("remember login email + show/hide password, password never in localStorage", () => {
    const home = fs.readFileSync("public/index.html", "utf8");
    const js = fs.readFileSync("public/app.js", "utf8");
    for (const x of ["su-remember","owner-remember","Remember / save my login email","togglePassword('su-password'","togglePassword('owner-password'",'autocomplete="username"','autocomplete="current-password"',"👁"]) assert.ok(home.includes(x), x);
    for (const x of ["vox_login_email","vox_owner_email","prefillRemembered","saveRememberedEmail"]) assert.ok(js.includes(x), x);
    assert.ok(!/localStorage\.setItem\([^)]*password/i.test(js), "password must not be saved to localStorage");
  });

  await t("recordings + auto-answer: parse, record_start/stop, scoped files, no Answer tap", async () => {
    const env = { TELNYX_API_KEY: "KEY_test", TELNYX_CONNECTION_ID: "conn1", TELNYX_FROM_NUMBER: "+15550002222" };
    const calls = [];
    const mock = async (url, opts) => { calls.push(url); return { ok: true, json: async () => ({ data: {} }) }; };
    assert.strictEqual((await carrier.startRecording("cc9", mock, env)).ok, true);
    assert.strictEqual((await carrier.stopRecording("cc9", mock, env)).ok, true);
    assert.ok(calls[0].endsWith("/actions/record_start") && calls[1].endsWith("/actions/record_stop"));
    const ev = carrier.parseCallEvent({ data: { event_type: "call.recording.saved", payload: {
      call_control_id: "cc9", direction: "incoming", recording_id: "rec9",
      recording_urls: { mp3: "https://example.com/rec9.mp3" }, duration_millis: 61000,
      client_state: Buffer.from(JSON.stringify({ customerId: "cus_rec", callId: "call_rec" })).toString("base64") } } });
    assert.strictEqual(ev.recording.url, "https://example.com/rec9.mp3");
    assert.strictEqual(ev.recording.durationSeconds, 61);
    assert.strictEqual(carrier.parseCallEvent({ data: { event_type: "call.answered", payload: {} } }).answered, true);
    await db.init();
    const saved = await db.saveRecording("cus_rec", { callId: "call_rec", carrierCallId: "cc9", recordingId: "rec9", url: ev.recording.url, format: "mp3", durationSeconds: 61 });
    assert.strictEqual((await db.listRecordings("cus_rec")).length, 1);
    assert.strictEqual((await db.listRecordings("cus_other")).length, 0);
    assert.strictEqual((await db.getRecording("cus_other", saved.id)), null);
    assert.ok((await db.getRecording("cus_rec", saved.id)).url.includes("rec9"));
    const home = fs.readFileSync("public/index.html", "utf8");
    const js = fs.readFileSync("public/app.js", "utf8");
    const srv = fs.readFileSync("server.js", "utf8");
    assert.ok(!home.includes('onclick="answerCall()"'), "no Answer tap");
    assert.ok(home.includes("auto-answered") && home.includes("kept while your account is active"));
    assert.ok(js.includes("showConnectedCall") && js.includes("/api/recordings") && js.includes("Download file"));
    assert.ok(srv.includes("/api/recordings/:id/download") && !srv.includes("/api/owner/recordings"), "owner has no recording route");
  });


  await t("five9 parity: DNC scrub, callbacks/redial, queues/skills/virtual hold", async () => {
    const u2 = await db.createUser({ businessName:"Parity Co", email:"parity@example.com", passwordHash:"x" });
    await db.addDnc(u2.id, { phone:"+1 (212) 555-0100", reason:"manual" });
    assert.strictEqual(await db.isDnc(u2.id, "2125550100"), true);
    assert.strictEqual(await db.isDnc(u2.id, "+12125550101"), false);
    assert.strictEqual((await db.listDnc(u2.id)).length, 1);
    const cb = await db.addCallback(u2.id, { phone:"+12125550102", reason:"redial: No Answer", dueAt:new Date(Date.now()+240*60000).toISOString() });
    assert.strictEqual(cb.status, "pending");
    assert.strictEqual((await db.updateCallback(u2.id, cb.id, "completed")).status, "completed");
    const q = await db.createQueue(u2.id, { name:"Sales", skill:"sales", priority:1, virtualHold:true });
    assert.strictEqual(q.virtualHold, true);
    const agent = await db.createAgent(u2.id, { name:"Closer", email:"closer@example.com" });
    await db.setAgentSkill(u2.id, agent.id, "sales", 5);
    assert.strictEqual((await db.listAgentSkills(u2.id))[0].level, 5);
    const vhCb = await db.addCallback(u2.id, { phone:"+12125550103", reason:"virtual hold callback" });
    const entry = await db.addQueueEntry(u2.id, { queueId:q.id, phone:"+12125550103", skill:"sales", priority:1, status:"waiting_callback", callbackId:vhCb.id });
    assert.strictEqual(entry.status, "waiting_callback");
    assert.strictEqual((await db.updateQueueEntry(u2.id, entry.id, { status:"assigned", assignedAgentId:agent.id })).assignedAgentId, agent.id);
    // other customer sees none of it
    assert.strictEqual((await db.listDnc(user.id)).length, 0);
    assert.strictEqual((await db.listQueues(user.id)).length, 0);
  });

  await t("five9 parity: carrier transfer/conference/hold/mute/supervisor roles (mock)", async () => {
    const env = { TELNYX_API_KEY:"k", TELNYX_CONNECTION_ID:"conn1", TELNYX_FROM_NUMBER:"+15550002222" };
    const seen = [];
    const mock = async (url, opts) => { seen.push({url, body:JSON.parse(opts.body||"{}")});
      return { ok:true, json: async () => ({ data:{ id:"conf1", name:"vox-cc1" } }) }; };
    assert.strictEqual((await carrier.transferCall("cc1", "+12125550109", mock, env)).ok, true);
    assert.ok(seen[0].url.endsWith("/actions/transfer") && seen[0].body.to === "+12125550109");
    const hold = await carrier.holdMuteCall("cc1", "hold", null, mock, env);
    assert.strictEqual(hold.conferenceId, "conf1");
    assert.ok(seen.some(x => x.url.endsWith("/conferences")));
    assert.ok(seen.some(x => x.url.endsWith("/actions/hold") && x.body.call_control_ids[0] === "cc1"));
    const mute = await carrier.holdMuteCall("cc1", "mute", "conf1", mock, env);
    assert.strictEqual(mute.action, "mute");
    for (const [mode, role] of [["listen","monitor"],["whisper","whisper"],["barge","barge"]]) {
      const r = await carrier.supervisorJoin("cc1", mode, "sup1", "conf1", mock, env);
      assert.strictEqual(r.supervisorRole, role);
    }
    assert.ok(seen.some(x => x.url.endsWith("/actions/join") && x.body.supervisor_role === "whisper" && x.body.whisper_call_control_ids[0] === "cc1"));
    await assert.rejects(() => carrier.transferCall("cc1", "", mock, env), /destination/);
  });

  await t("five9 parity: server guards/reports/sounds wired, no shell alerts", () => {
    const srv = fs.readFileSync("server.js","utf8"), js = fs.readFileSync("public/app.js","utf8"), home = fs.readFileSync("public/index.html","utf8");
    for (const x of ["/api/dnc/check","dnc_blocked","outside_calling_hours","callingWindow","redialPlan","/api/callbacks","/api/queues","virtual hold callback","assign-next","/api/reports","calls.csv","/control","supervisorPhone"]) assert.ok(srv.includes(x), x);
    assert.ok(!js.includes('alert("Supervisor '), "supervisor shell alert gone");
    assert.ok(!js.includes('" ready on live call")'), "callControl shell alert gone");
    for (const x of ["voxSound","incoming","outgoing","connected","disposition","hangup","ai-passed","toggleVoxSound","vox_sound_muted","AudioContext","loadReports","loadQueues"]) assert.ok(js.includes(x), x);
    for (const x of ["vox-sound-toggle","Download call log CSV","Do Not Call","Virtual hold","app.js?v=12"]) assert.ok(home.includes(x), x);
    assert.ok(!srv.includes("/api/owner/recordings"), "owner still no recordings");
  });

  await t("parity2: inbox SMS/chat/email DB, scoped, STOP/workflow records", async () => {
    const u3 = await db.createUser({ businessName:"Inbox Co", email:"inbox@example.com", passwordHash:"x" });
    const m1 = await db.addMessage(u3.id, { channel:"sms", direction:"inbound", from:"+12125550111", to:"+12125550222", body:"hello", status:"new" });
    await db.addMessage(u3.id, { channel:"chat", direction:"inbound", from:"Visitor", body:"pricing?", status:"new" });
    await db.addMessage(u3.id, { channel:"email", direction:"outbound", to:"a@example.com", subject:"Hi", body:"body", status:"queued_config_needed" });
    assert.strictEqual((await db.listMessages(u3.id)).length, 3);
    assert.strictEqual((await db.listMessages(u3.id, "sms")).length, 1);
    assert.strictEqual((await db.updateMessage(u3.id, m1.id, { status:"read" })).status, "read");
    assert.strictEqual((await db.listMessages(user.id)).length, 0);
    const ev = carrier.parseMessageEvent({ data:{ event_type:"message.received", payload:{
      id:"msg1", from:{phone_number:"+12125550111"}, to:[{phone_number:"+12125550222",status:"received"}], text:"STOP", direction:"inbound" } } });
    assert.strictEqual(ev.from, "+12125550111"); assert.strictEqual(ev.text, "STOP");
    // SMS spend guard: no messaging profile = honest refusal, no fetch send
    await assert.rejects(() => carrier.sendSms({ to:"+12125550111", text:"hi" },
      async () => { throw new Error("must not fetch"); },
      { TELNYX_API_KEY:"k", TELNYX_CONNECTION_ID:"c", TELNYX_FROM_NUMBER:"+12125550222" }),
      (e) => e.code === "sms_not_configured");
    const seen=[]; const mock=async(url,opts)=>{seen.push({url,body:JSON.parse(opts.body)});return{ok:true,json:async()=>({data:{id:"sms9",to:[{status:"queued"}]}})};};
    const sent = await carrier.sendSms({ to:"+12125550111", text:"hi" }, mock,
      { TELNYX_API_KEY:"k", TELNYX_CONNECTION_ID:"c", TELNYX_FROM_NUMBER:"+12125550222", TELNYX_MESSAGING_PROFILE_ID:"prof1" });
    assert.strictEqual(sent.carrierId, "sms9"); assert.ok(seen[0].url.endsWith("/messages"));
    assert.strictEqual(seen[0].body.messaging_profile_id, "prof1");
  });

  await t("parity2: AMD config in outbound + voicemail drop + amd parse (mock)", async () => {
    const env = { TELNYX_API_KEY:"k", TELNYX_CONNECTION_ID:"conn1", TELNYX_FROM_NUMBER:"+15550002222" };
    const seen=[]; const mock=async(url,opts)=>{seen.push({url,body:JSON.parse(opts.body||"{}")});return{ok:true,json:async()=>({data:{call_control_id:"ccA",call_leg_id:"legA"}})};};
    await carrier.createOutboundCall({ to:"+12125550111", customerId:"cusA", callId:"callA",
      amd:{ enabled:true, mode:"detect_beep" }, voicemailDrop:{ text:"Please call back" } }, mock, env);
    assert.strictEqual(seen[0].body.answering_machine_detection, "detect_beep");
    assert.ok(seen[0].body.answering_machine_detection_config.total_analysis_time_millis > 0);
    assert.strictEqual(JSON.parse(Buffer.from(seen[0].body.client_state,"base64").toString()).voicemailDrop.text, "Please call back");
    const ev = carrier.parseCallEvent({ data:{ event_type:"call.machine.detection.ended", payload:{
      call_control_id:"ccA", result:"machine",
      client_state:Buffer.from(JSON.stringify({customerId:"cusA",voicemailDrop:{text:"hi"}})).toString("base64") } } });
    assert.strictEqual(ev.amdResult, "machine"); assert.strictEqual(ev.voicemailDrop.text, "hi");
    const drop = await carrier.dropVoicemail("ccA", { text:"Please call back" }, mock, env);
    assert.strictEqual(drop.via, "speak"); assert.ok(seen.some(x=>x.url.endsWith("/actions/speak")));
    await assert.rejects(() => carrier.dropVoicemail("ccA", {}, mock, env), /audio URL or message/);
  });

  await t("parity2: speech analytics, pacing abandon guard, WEM forecast", async () => {
    const srv = require("../server");
    const a = srv.analyzeTranscript("Agent: Hello, great to help. What is your budget?\nCustomer: The price is expensive and I want to cancel. This is a problem.");
    assert.ok(a.agentTalkRatio > 0 && a.customerTalkRatio > 0);
    assert.strictEqual(a.keywords.price >= 1, true); assert.ok(a.keywords.cancel >= 1);
    assert.strictEqual(a.sentiment, "negative"); assert.ok(a.questions >= 1);
    const calls = Array.from({length:100},(_,i)=>({ durationSeconds: i<50?120:0,
      status: i<50?"completed":"initiated", outcome: i>=96?"abandoned":null,
      createdAt:"2026-12-31T15:00:00.000Z" }));
    const pace = srv.pacingPlan(calls, { agents:5 });
    assert.strictEqual(pace.abandonRate, 4); assert.strictEqual(pace.predictiveAllowed, false);
    assert.strictEqual(pace.linesPerAgent, 1); assert.strictEqual(pace.guard, "abandon_guard");
    const paceOk = srv.pacingPlan(calls.slice(0,50), { agents:5 });
    assert.strictEqual(paceOk.predictiveAllowed, true);
    const fc = srv.forecastWem(calls, { historyDays:1, ahtSeconds:300, occupancy:0.85 });
    assert.strictEqual(fc.hours[0].hourUtc, 15); assert.ok(fc.peakAgentsNeeded >= 1);
  });

  await t("parity2: records WEM/QM/workflow/survey/payment/global + server/UI wiring, honest compliance", async () => {
    const u4 = await db.createUser({ businessName:"Records Co", email:"records@example.com", passwordHash:"x" });
    const sched = await db.addRecord(u4.id, "schedule", { agentId:"ag1", day:"2026-12-31", start:"09:00", end:"17:00" });
    assert.strictEqual((await db.listRecords(u4.id, "schedule")).length, 1);
    assert.strictEqual((await db.getRecord(u4.id, sched.id)).data.start, "09:00");
    assert.strictEqual((await db.listRecords(user.id, "schedule")).length, 0);
    const survey = await db.addRecord(u4.id, "survey", { name:"Post-call", questions:["Rate 1-5?"] });
    assert.strictEqual((await db.getRecordById(survey.id)).customerId, u4.id);
    const upd = await db.updateRecord(u4.id, survey.id, { status:"paused", data:{ name:"Paused survey" } });
    assert.strictEqual(upd.status, "paused"); assert.strictEqual(upd.data.name, "Paused survey");
    // secure payment link: unconfigured billing refuses honestly (no fake link)
    await assert.rejects(() => billing.createSecurePaymentLink({ amountCents:2500, description:"x" }), /not set up|disabled/);
    const srv = fs.readFileSync("server.js","utf8"), js = fs.readFileSync("public/app.js","utf8"),
          home = fs.readFileSync("public/index.html","utf8"), comp = fs.readFileSync("public/compliance.html","utf8");
    for (const x of ["/api/inbox","/webhooks/telnyx/messages/","sms STOP","/api/chat/","/api/crm/screen-pop","/api/crm/webhook/",
      "salesforce","hubspot","zoho","/api/wem/forecast","/api/wem/schedules","/api/wem/adherence","/api/qm/scorecards",
      "/api/analytics/transcript","/api/dialer/amd","/api/dialer/pacing","abandon_guard","/api/workflows","runWorkflows",
      "/api/surveys","/api/payment-links","/api/sso/config","sso_not_configured","/api/compliance","/api/global-numbers",
      "/api/interactions","voicemail_drop","predictive"]) assert.ok(srv.includes(x), x);
    for (const x of ["loadInbox","sendInbox","screenPop","addSchedule","analyzeTranscriptUi","addScorecard",
      "loadInteractions","loadPacing","saveAmd","addWorkflow","addSurvey","addPaymentLink","saveSso","loadGlobalNumbers","loadCompliance"])
      assert.ok(js.includes(x), x);
    for (const x of ["Omnichannel Inbox","Screen-Pop","Workforce — forecast","Speech Analytics","Predictive pacing",
      "Workflow automation","Post-call survey","Secure payment link","SSO config","Global numbers","compliance.html","app.js?v=12"])
      assert.ok(home.includes(x), x);
    assert.ok(comp.includes("NOT HIPAA, SOC 2, or PCI certified"));
    assert.ok(!comp.includes("HIPAA certified</") && !home.includes("HIPAA certified"));
    assert.ok(fs.readFileSync("public/sitemap.xml","utf8").includes("compliance.html"));
    assert.ok(!srv.includes("/api/owner/recordings"), "owner still no recordings");
    assert.ok(home.includes("$129") && home.includes("$112"), "pricing unchanged");
  });

  await t("five9 load split: sales/login station/app tabs/owner hidden", async () => {
    const js=fs.readFileSync("public/app.js","utf8"), home=fs.readFileSync("public/index.html","utf8");
    assert.ok(!home.includes('data-page="owner"'), "no public owner button");
    for(const x of ["Station Check","3-tone beep","View My Dashboard","data-sales-nav","topbar-btn",">Home</a>",">Pricing</a>",">Referral</a>",">Login</a>",">Sign Up</a>"]) assert.ok(home.includes(x),x);
    assert.equal((home.match(/box-separator/g)||[]).length,4,"box logo between each topbar button");
    for(const x of ["VOX_MODE","/owner","/app","/login","stationCheck","enterApp","APP_PAGES"]) assert.ok(js.includes(x),x);
  });

  await t("home videos: 3x3 scrollable box, nine clips, poster on every clip", () => {
    const home=fs.readFileSync("public/index.html","utf8"), css=fs.readFileSync("public/styles.css","utf8");
    assert.ok(home.includes('class="vox-video-box"') && home.includes('class="vox-video-grid"'));
    assert.ok(css.includes('grid-template-columns:repeat(3,minmax(0,1fr))'));
    assert.ok(css.includes('overflow-y:auto'));
    const posters=[...home.matchAll(/poster="\/(vox-poster-[^"]+\.jpg)"/g)].map(m=>m[1]);
    assert.strictEqual(posters.length,9,"nine poster images");
    for(const poster of posters) assert.ok(fs.existsSync("public/"+poster),poster);
    for(const clip of ["vox-clip-incoming.mp4","vox-clip-disposition.mp4","vox-clip-recordings.mp4","vox-clip-supervisor.mp4","vox-clip-salesman.mp4","vox-dialer-demo.mp4","vox-clip-ai-dial.mp4","vox-clip-pricing.mp4","vox-clip-referral.mp4"]) {
      assert.ok(home.includes('/'+clip),clip); assert.ok(fs.existsSync("public/"+clip),clip+" file");
    }
    assert.strictEqual((home.match(/preload="none"/g)||[]).length>=9,true,"lazy video loading");
  });
  fs.unlinkSync(process.env.SQLITE_FILE);
  console.log("\n" + passed + " tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
