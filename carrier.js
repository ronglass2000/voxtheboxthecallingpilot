// VoxTheBoxTheCallingPilot — platform carrier (bundled model, Telnyx).
//
// Bundled calling: customers bring NO telephony account. Vox provides
// calling through ONE platform Telnyx account, cost included in the
// subscription. Ready-for-key: set TELNYX_API_KEY, TELNYX_CONNECTION_ID,
// TELNYX_FROM_NUMBER (PLATFORM_CARRIER_* aliases also accepted) and
// outbound calling turns on. Until then: honest unconfigured/demoOnly,
// no call is placed. Webhook signature verification (Ed25519) runs when
// TELNYX_PUBLIC_KEY is set.

const crypto = require("crypto");

function carrierConfig(env = process.env) {
  return {
    apiKey: env.TELNYX_API_KEY || env.PLATFORM_CARRIER_API_KEY || "",
    connectionId: env.TELNYX_CONNECTION_ID || env.PLATFORM_CARRIER_CONNECTION_ID || env.PLATFORM_CARRIER_ACCOUNT_ID || "",
    fromNumber: env.TELNYX_FROM_NUMBER || env.PLATFORM_CARRIER_FROM_NUMBER || "",
    publicKey: env.TELNYX_PUBLIC_KEY || env.PLATFORM_CARRIER_PUBLIC_KEY || "",
    apiBase: (env.TELNYX_API_BASE_URL || "https://api.telnyx.com/v2").replace(/\/$/, ""),
  };
}

function carrierConfigured(env = process.env) {
  const c = carrierConfig(env);
  return Boolean(c.apiKey && c.connectionId && c.fromNumber);
}

function carrierStatus(env = process.env) {
  const configured = carrierConfigured(env);
  return {
    model: "bundled",
    configured,
    carrier: configured ? "telnyx" : "deferred",
    callingIncluded: true,
    demoOnly: !configured,
    message: configured
      ? "Platform carrier (Telnyx) is configured. Calling is included in the subscription."
      : "Calling is included in the subscription. The platform carrier connection is not set up yet, so live calls are not placed from this build — everything shown is sample data.",
  };
}

function unconfiguredError() {
  return Object.assign(
    new Error("Carrier is not configured yet (TELNYX_API_KEY / TELNYX_CONNECTION_ID / TELNYX_FROM_NUMBER). No live call was placed."),
    { statusCode: 503, code: "carrier_unconfigured" }
  );
}

async function telnyxRequest(path, { method = "GET", body } = {}, fetchImpl = fetch, env = process.env) {
  const c = carrierConfig(env);
  if (!carrierConfigured(env)) throw unconfiguredError();
  const res = await fetchImpl(c.apiBase + path, {
    method,
    headers: { Authorization: "Bearer " + c.apiKey, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data && data.errors && data.errors[0] ? data.errors[0].detail || data.errors[0].title : "";
    throw Object.assign(new Error("Telnyx request failed (" + res.status + ")" + (detail ? ": " + detail : "")), { statusCode: 502 });
  }
  return data;
}

// Outbound call via Telnyx Call Control. clientState carries our
// customer/call ids through webhooks (base64 JSON, Telnyx convention).
async function createOutboundCall({ to, customerId, callId, webhookUrl, amd, voicemailDrop }, fetchImpl = fetch, env = process.env) {
  const c = carrierConfig(env);
  if (!carrierConfigured(env)) throw unconfiguredError();
  if (!to) throw Object.assign(new Error("A destination number (to) is required."), { statusCode: 400 });
  const body = {
    connection_id: c.connectionId,
    to: String(to),
    from: c.fromNumber,
    client_state: Buffer.from(JSON.stringify({ customerId: customerId || null, callId: callId || null })).toString("base64"),
  };
  if (webhookUrl) body.webhook_url = webhookUrl;
  // Answering-machine detection (Telnyx AMD). Config-ready: only sent
  // when the customer enabled it; carrier charges are buyer-day spend.
  if (amd && amd.enabled) {
    body.answering_machine_detection = amd.mode || "detect_beep";
    body.answering_machine_detection_config = {
      total_analysis_time_millis: Number(amd.totalAnalysisTimeMillis) || 5000,
      after_greeting_silence_millis: Number(amd.afterGreetingSilenceMillis) || 800,
      between_words_silence_millis: Number(amd.betweenWordsSilenceMillis) || 50,
      greeting_duration_millis: Number(amd.greetingDurationMillis) || 3500,
      initial_silence_millis: Number(amd.initialSilenceMillis) || 3500,
      maximum_number_of_words: Number(amd.maximumNumberOfWords) || 5,
      maximum_word_length_millis: Number(amd.maximumWordLengthMillis) || 3500,
      silence_threshold: Number(amd.silenceThreshold) || 256,
    };
    if (voicemailDrop) body.client_state = Buffer.from(JSON.stringify({ customerId: customerId || null, callId: callId || null, voicemailDrop })).toString("base64");
  }
  const data = await telnyxRequest("/calls", { method: "POST", body }, fetchImpl, env);
  const call = data.data || {};
  return { callControlId: call.call_control_id || null, callLegId: call.call_leg_id || null, status: "initiated", to: String(to), from: c.fromNumber };
}

async function getCallStatus(callControlId, fetchImpl = fetch, env = process.env) {
  if (!callControlId) throw Object.assign(new Error("callControlId is required."), { statusCode: 400 });
  const data = await telnyxRequest("/calls/" + encodeURIComponent(callControlId), {}, fetchImpl, env);
  return data.data || data;
}

// Telnyx signs `${timestamp}|${rawBody}` with Ed25519; headers are
// telnyx-signature-ed25519 (base64) and telnyx-timestamp. The public key
// from the Telnyx portal is base64 raw 32-byte Ed25519.
function verifyTelnyxWebhook(rawBody, signatureB64, timestamp, publicKeyB64) {
  if (!publicKeyB64) return { verified: false, reason: "no_public_key" };
  if (!signatureB64 || !timestamp) return { verified: false, reason: "missing_signature_headers" };
  try {
    const raw = Buffer.from(publicKeyB64, "base64");
    const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
    const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
    const payload = Buffer.concat([Buffer.from(String(timestamp) + "|"), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody))]);
    const ok = crypto.verify(null, payload, key, Buffer.from(signatureB64, "base64"));
    return { verified: ok, reason: ok ? "ok" : "bad_signature" };
  } catch {
    return { verified: false, reason: "verify_error" };
  }
}

function decodeClientState(value) {
  try { return JSON.parse(Buffer.from(String(value || ""), "base64").toString("utf8")); } catch { return {}; }
}

// Normalize a Telnyx webhook event into the fields Vox needs.
function parseCallEvent(payload) {
  const data = (payload && payload.data) || {};
  const p = data.payload || {};
  const state = decodeClientState(p.client_state);
  let durationSeconds = null;
  if (Number.isFinite(Number(p.duration_seconds))) durationSeconds = Number(p.duration_seconds);
  else if (p.start_time && p.end_time) {
    const secs = Math.round((new Date(p.end_time) - new Date(p.start_time)) / 1000);
    if (Number.isFinite(secs) && secs >= 0) durationSeconds = secs;
  }
  return {
    eventType: data.event_type || null,
    callControlId: p.call_control_id || null,
    callLegId: p.call_leg_id || null,
    direction: p.direction || null,
    from: p.from || null,
    to: p.to || null,
    hangupCause: p.hangup_cause || null,
    durationSeconds,
    customerId: state.customerId || null, voicemailDrop: state.voicemailDrop || null,
    amdResult: p.result || p.detection_result || (p.answering_machine_detection && p.answering_machine_detection.result) || null,
    callId: state.callId || p.call_control_id || null,
    ended: /hangup|ended|completed/i.test(data.event_type || ""),
    answered: /answered/i.test(data.event_type || ""),
    recording: (() => {
      const urls = p.recording_urls || p.public_recording_urls || {};
      const url = p.recording_url || urls.mp3 || urls.wav || (Array.isArray(urls) ? urls[0] : null) || null;
      if (!url && !p.recording_id) return null;
      return { recordingId: p.recording_id || null, url, format: p.format || (urls.mp3 ? "mp3" : urls.wav ? "wav" : null),
        channels: p.channels || null, durationSeconds: p.duration_millis ? Math.round(Number(p.duration_millis)/1000) : durationSeconds };
    })(),
  };
}

async function answerInbound(callControlId, fetchImpl) {
  const cfg = carrierConfig(); if (!cfg.apiKey || !callControlId) return { ok:false };
  const doFetch = fetchImpl || fetch;
  const headers = { Authorization: "Bearer " + cfg.apiKey, "Content-Type": "application/json" };
  await doFetch("https://api.telnyx.com/v2/calls/" + callControlId + "/actions/answer", { method:"POST", headers, body:"{}" });
  // Auto-answer (Ron Dec 31): incoming pops up already connected, no
  // Answer tap, agent only dispositions. No greeting leg in between.
  return { ok:true, autoAnswered:true };
}
async function startRecording(callControlId, fetchImpl, env) {
  if (!callControlId) return { ok:false };
  try { await telnyxRequest("/calls/" + encodeURIComponent(callControlId) + "/actions/record_start",
    { method:"POST", body:{ format:"mp3", channels:"dual" } }, fetchImpl || fetch, env || process.env); return { ok:true }; }
  catch (e) { return { ok:false, error:e.message }; }
}
async function stopRecording(callControlId, fetchImpl, env) {
  if (!callControlId) return { ok:false };
  try { await telnyxRequest("/calls/" + encodeURIComponent(callControlId) + "/actions/record_stop",
    { method:"POST", body:{} }, fetchImpl || fetch, env || process.env); return { ok:true }; }
  catch (e) { return { ok:false, error:e.message }; }
}

// Call controls via Telnyx. Transfer/bridge/enqueue are per-leg actions.
// Hold/mute exist on conference participants, so Vox converts the leg
// to a conference first, then holds/mutes that participant. Listen /
// whisper / barge join a supervisor leg to that conference with
// supervisor_role. Honest errors bubble up — no fake success.
async function callAction(callControlId, action, body, fetchImpl, env) {
  if (!callControlId) throw Object.assign(new Error("Live call not found."), { statusCode: 404 });
  return telnyxRequest("/calls/" + encodeURIComponent(callControlId) + "/actions/" + action,
    { method: "POST", body: body || {} }, fetchImpl || fetch, env || process.env);
}
async function createConference(callControlId, name, fetchImpl, env) {
  const data = await telnyxRequest("/conferences", { method: "POST",
    body: { call_control_id: callControlId, name: name || ("vox-" + callControlId), start_conference_on_create: true } },
    fetchImpl || fetch, env || process.env);
  const c = data.data || {};
  return { conferenceId: c.id || c.conference_id || null, name: c.name || name || null };
}
async function conferenceAction(conferenceId, action, body, fetchImpl, env) {
  if (!conferenceId) throw Object.assign(new Error("Conference not started yet."), { statusCode: 409 });
  return telnyxRequest("/conferences/" + encodeURIComponent(conferenceId) + "/actions/" + action,
    { method: "POST", body: body || {} }, fetchImpl || fetch, env || process.env);
}
async function transferCall(callControlId, to, fetchImpl, env) {
  if (!to) throw Object.assign(new Error("Transfer destination number is required."), { statusCode: 400 });
  await callAction(callControlId, "transfer", { to: String(to) }, fetchImpl, env);
  return { ok: true, action: "transfer", to: String(to) };
}
async function holdMuteCall(callControlId, action, conferenceId, fetchImpl, env) {
  let confId = conferenceId || null;
  if (!confId) confId = (await createConference(callControlId, "vox-" + callControlId, fetchImpl, env)).conferenceId;
  await conferenceAction(confId, action, { call_control_ids: [callControlId] }, fetchImpl, env);
  return { ok: true, action, conferenceId: confId };
}
const SUPERVISOR_ROLES = { listen: "monitor", whisper: "whisper", barge: "barge" };
async function supervisorJoin(callControlId, mode, supervisorCallControlId, conferenceId, fetchImpl, env) {
  const role = SUPERVISOR_ROLES[mode];
  if (!role) throw Object.assign(new Error("Supervisor mode must be listen, whisper, or barge."), { statusCode: 400 });
  if (!supervisorCallControlId) throw Object.assign(new Error("Supervisor phone leg is required — supervisor must be called in first."), { statusCode: 400 });
  let confId = conferenceId || null;
  if (!confId) confId = (await createConference(callControlId, "vox-" + callControlId, fetchImpl, env)).conferenceId;
  const body = { call_control_id: supervisorCallControlId, supervisor_role: role,
    mute: mode === "listen", whisper_call_control_ids: mode === "whisper" ? [callControlId] : undefined };
  await conferenceAction(confId, "join", body, fetchImpl, env);
  return { ok: true, action: mode, supervisorRole: role, conferenceId: confId };
}

// SMS via Telnyx Messaging. Spend guard lives in server.js: this is
// only called when the customer enabled SMS and a messaging profile
// is configured (buyer money). No profile = no send, honest error.
function messagingConfig(env = process.env) {
  return { profileId: env.TELNYX_MESSAGING_PROFILE_ID || env.PLATFORM_CARRIER_MESSAGING_PROFILE_ID || "",
    fromNumber: env.TELNYX_SMS_FROM_NUMBER || carrierConfig(env).fromNumber || "" };
}
async function sendSms({ to, text, from }, fetchImpl = fetch, env = process.env) {
  const c = carrierConfig(env); const m = messagingConfig(env);
  if (!c.apiKey) throw unconfiguredError();
  if (!m.profileId) throw Object.assign(new Error("SMS is config-ready but no Telnyx messaging profile is set yet (TELNYX_MESSAGING_PROFILE_ID). Message saved as queued, nothing sent or charged."), { statusCode: 503, code: "sms_not_configured" });
  if (!to || !text) throw Object.assign(new Error("SMS destination and text are required."), { statusCode: 400 });
  const data = await telnyxRequest("/messages", { method: "POST",
    body: { from: from || m.fromNumber, to: String(to), text: String(text).slice(0, 1600), messaging_profile_id: m.profileId } }, fetchImpl, env);
  const d = data.data || {};
  return { ok: true, carrierId: d.id || null, status: d.to && d.to[0] ? d.to[0].status : "queued" };
}
function parseMessageEvent(payload) {
  const data = (payload && payload.data) || {}; const p = data.payload || {};
  const addr = (v) => Array.isArray(v) ? (v[0] && (v[0].phone_number || v[0])) : (v && (v.phone_number || v));
  return { eventType: data.event_type || null, carrierId: p.id || null,
    from: addr(p.from) || null, to: addr(p.to) || null,
    text: p.text || p.body || "", direction: p.direction || (/received/i.test(data.event_type || "") ? "inbound" : "outbound"),
    status: (Array.isArray(p.to) && p.to[0] && p.to[0].status) || p.status || null };
}
// Voicemail drop: play a recorded file or speak text, then hang up.
async function dropVoicemail(callControlId, { audioUrl, text, voice } = {}, fetchImpl, env) {
  if (!callControlId) throw Object.assign(new Error("Live call not found for voicemail drop."), { statusCode: 404 });
  if (audioUrl) await callAction(callControlId, "playback_start", { audio_url: audioUrl }, fetchImpl, env);
  else if (text) await callAction(callControlId, "speak", { payload: String(text).slice(0, 1000), voice: voice || "female", language: "en-US" }, fetchImpl, env);
  else throw Object.assign(new Error("Voicemail drop needs an audio URL or message text."), { statusCode: 400 });
  return { ok: true, action: "voicemail_drop", via: audioUrl ? "audio" : "speak" };
}

module.exports = { sendSms, parseMessageEvent, messagingConfig, dropVoicemail, answerInbound, startRecording, stopRecording, callAction, createConference, conferenceAction, transferCall, holdMuteCall, supervisorJoin, SUPERVISOR_ROLES,
  carrierConfig, carrierConfigured, carrierStatus,
  createOutboundCall, getCallStatus, verifyTelnyxWebhook, parseCallEvent,
};
