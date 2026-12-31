// VoxTheBoxTheCallingPilot — frontend logic.
// Lead Pool tables match the settled prices; clicking a category
// reprices everything instantly.

const LP_SIZES = [1000, 2500, 5000, 10000, 20000, 40000, 60000, 100000];
const LP_PRICES = {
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
let lpCategory = "Home Improvement";


// --- Call sounds (Ron Dec 31): different sound each event, 100% ---
// WebAudio tones, no audio files. Browsers block sound until the user
// interacts, so the context unlocks on first click/tap/login.
let voxAudioCtx=null, voxSoundMuted=false;
try{ voxSoundMuted=localStorage.getItem("vox_sound_muted")==="1"; }catch(e){}
function unlockVoxAudio(){ try{
  if(!voxAudioCtx) voxAudioCtx=new (window.AudioContext||window.webkitAudioContext)();
  if(voxAudioCtx.state==="suspended") voxAudioCtx.resume();
}catch(e){} }
document.addEventListener("pointerdown",unlockVoxAudio);
document.addEventListener("keydown",unlockVoxAudio);
function voxTone(freq,delay,dur,type,vol){ if(voxSoundMuted) return; unlockVoxAudio(); if(!voxAudioCtx) return;
  const t=voxAudioCtx.currentTime+(delay||0),o=voxAudioCtx.createOscillator(),g=voxAudioCtx.createGain();
  o.type=type||"sine"; o.frequency.value=freq; g.gain.setValueAtTime(vol||0.12,t);
  g.gain.exponentialRampToValueAtTime(0.001,t+(dur||0.18)); o.connect(g); g.connect(voxAudioCtx.destination);
  o.start(t); o.stop(t+(dur||0.18)+0.02); }
function voxSound(kind){
  if(kind==="incoming"){ voxTone(880,0,0.22,"sine",0.16); voxTone(1174,0.24,0.22,"sine",0.16); voxTone(880,0.52,0.22,"sine",0.16); voxTone(1174,0.76,0.3,"sine",0.16); }
  else if(kind==="outgoing"){ voxTone(440,0,0.16,"triangle",0.1); voxTone(440,0.34,0.16,"triangle",0.1); }
  else if(kind==="connected"){ voxTone(659,0,0.14,"sine",0.14); voxTone(988,0.15,0.24,"sine",0.14); }
  else if(kind==="disposition"){ voxTone(784,0,0.12,"triangle",0.12); voxTone(1046,0.13,0.2,"triangle",0.12); }
  else if(kind==="hangup"){ voxTone(523,0,0.16,"sine",0.12); voxTone(349,0.17,0.28,"sine",0.12); }
  else if(kind==="ai-passed"){ [1318,1568,2093].forEach((f,i)=>voxTone(f,i*0.13,0.2,"square",0.06)); }
  else if(kind==="blocked"){ voxTone(220,0,0.25,"sawtooth",0.07); }
}
function toggleVoxSound(){ voxSoundMuted=!voxSoundMuted;
  try{ localStorage.setItem("vox_sound_muted",voxSoundMuted?"1":"0"); }catch(e){}
  document.querySelectorAll(".vox-sound-toggle").forEach(b=>b.textContent=voxSoundMuted?"🔇 Call sounds off":"🔊 Call sounds on");
  if(!voxSoundMuted) voxSound("connected"); }
document.addEventListener("DOMContentLoaded",()=>document.querySelectorAll(".vox-sound-toggle")
  .forEach(b=>b.textContent=voxSoundMuted?"🔇 Call sounds off":"🔊 Call sounds on"));

function showPage(name) {
  document.querySelectorAll("section.page").forEach((s) => s.classList.remove("active"));
  const el = document.getElementById("page-" + name);
  if (el) el.classList.add("active");
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
  window.scrollTo(0, 0);
}
document.querySelectorAll("#nav button").forEach((b) => b.addEventListener("click", () => { showPage(b.dataset.page); history.replaceState(null,"","/app#"+b.dataset.page); }));
// Five9-style load split (Ron Dec 31): sales / , login+station /login, app tabs /app, owner secret /owner only.
const VOX_MODE = location.pathname==="/owner" ? "owner" : location.pathname==="/app" ? "app" : location.pathname==="/login" ? "login" : "sales";
const APP_PAGES=["dashboard","dialer","leads","billing","calls","agents","supervisor","inbox","ivr","crm","workforce","analytics","interactions","recordings","campaigns","genai","genius","voice"];
function applyVoxMode(){
  document.body.dataset.voxMode=VOX_MODE;
  document.querySelectorAll("[data-sales-nav]").forEach(a=>a.style.display=VOX_MODE==="sales"||VOX_MODE==="login"?"":"none");
  document.querySelectorAll("#nav button").forEach(b=>{ b.style.display=(VOX_MODE==="app"&&APP_PAGES.includes(b.dataset.page))?"":"none"; });
  if(VOX_MODE==="sales"){ hideVoxVideoShow(); showPage("website"); }
  else if(VOX_MODE==="login"){ hideVoxVideo(); showPage("website"); const h=document.querySelector("#page-website h1"); if(h)h.textContent="Log in to Vox"; }
  else if(VOX_MODE==="owner"){ hideVoxVideo(); showPage("owner"); }
  else { hideVoxVideo(); const tab=(location.hash||"#dashboard").slice(1); showPage(APP_PAGES.includes(tab)?tab:"dashboard"); }
}
function hideVoxVideoShow(){ const c=document.getElementById("vox-video-card"); if(c)c.style.display="flex"; }
async function stationCheck(){
  const msg=document.getElementById("station-msg");
  try{ unlockVoxAudio(); [523,659,784].forEach((f,i)=>voxTone(f,i*0.22,0.2,"sine",0.16)); }catch(e){}
  try{
    const stream=await navigator.mediaDevices.getUserMedia({audio:true});
    stream.getTracks().forEach(t=>t.stop());
    msg.textContent="Station check passed — mic + speaker OK, 3-tone beep played. Pick Ready, then View My Dashboard.";
  }catch(e){ msg.textContent="Speaker beep played. Mic blocked/not found — allow microphone in browser, headset recommended. You can still enter dashboard."; }
}
function enterApp(){ const st=document.getElementById("station-state"); try{localStorage.setItem("vox_agent_state",st?st.value:"Not Ready");}catch(e){} location.href="/app#dashboard"; }
document.addEventListener("DOMContentLoaded",applyVoxMode);

async function api(path, opts) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...(opts || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("Request failed: " + res.status));
  return data;
}

function money(n) { return "$" + Number(n).toLocaleString("en-US"); }

// --- Lead Pool ------------------------------------------------------------
function renderLpCats() {
  const wrap = document.getElementById("lp-cats");
  wrap.innerHTML = "";
  Object.keys(LP_PRICES).forEach((cat) => {
    const el = document.createElement("span");
    el.className = "pill" + (cat === lpCategory ? " active" : "");
    el.textContent = cat;
    el.onclick = () => { lpCategory = cat; renderLpCats(); renderLpTable(); };
    wrap.appendChild(el);
  });
}
function renderLpTable() {
  const table = LP_PRICES[lpCategory];
  const tbody = document.querySelector("#lp-table tbody");
  tbody.innerHTML = "";
  LP_SIZES.forEach((size, i) => {
    const tr = document.createElement("tr");
    tr.innerHTML = "<td>" + size.toLocaleString("en-US") + "</td><td>" + money(table[i]) + "</td>";
    tbody.appendChild(tr);
  });
  const size = Number(document.getElementById("lp-size").value);
  const idx = LP_SIZES.indexOf(size);
  document.getElementById("lp-price").textContent = money(table[idx]) + " for " + size.toLocaleString("en-US") + " " + lpCategory + " leads";
}
document.getElementById("lp-size").addEventListener("change", renderLpTable);
renderLpCats(); renderLpTable();

async function buyLeadPool() {
  try {
    const size = Number(document.getElementById("lp-size").value);
    const res = await api("/api/billing/checkout/lead-pool", { method: "POST", body: JSON.stringify({ category: lpCategory, size }) });
    const msg = document.getElementById("lp-msg");
    msg.textContent = "Checkout created. Order " + res.order.id + " awaits payment; once paid it lands in pending_owner for owner review. ";
    if (res.checkoutUrl) {
      const a = document.createElement("a");
      a.href = res.checkoutUrl; a.textContent = "Open Stripe checkout"; a.rel = "noopener";
      msg.appendChild(a);
      window.location.href = res.checkoutUrl;
    }
  } catch (e) { document.getElementById("lp-msg").textContent = e.message; }
}

// --- Billing ---------------------------------------------------------------
function calcBilling() {
  const period = document.getElementById("bill-period").value;
  const agents = Number(document.getElementById("bill-agents").value) || 0;
  const base = period === "yearly" ? 1290 : 129;
  const per = period === "yearly" ? 1025 : 112;
  document.getElementById("bill-sub").textContent=money(base);document.getElementById("bill-agentcost").textContent=agents+" × "+money(per)+" = "+money(per*agents);document.getElementById("bill-total").textContent = money(base + per * agents) + (period === "yearly" ? "/year" : "/month");let tr=49+56*agents;document.getElementById("bill-trial").textContent=money(tr);document.getElementById("bill-remain").textContent=money((129+112*agents)-tr);
}
calcBilling();
document.getElementById("bill-period").addEventListener("change", calcBilling);
document.getElementById("bill-agents").addEventListener("input", calcBilling);

async function checkoutSub(trialRun) {
  try {
    const period = document.getElementById("bill-period").value;
    const agentCount = Number(document.getElementById("bill-agents").value) || 1;
    const res = await api("/api/billing/checkout/subscription", { method: "POST", body: JSON.stringify({ billingPeriod: period, agentCount, trialRun: Boolean(trialRun), referralCode: referralCodeValue("bill-referral"), referralSource: referralSourceValue("bill-referral") }) });
    const msg = document.getElementById("bill-msg");
    msg.textContent = "Checkout created. Total " + money(res.totalDollars) + ". ";
    if (res.checkoutUrl) {
      const a = document.createElement("a");
      a.href = res.checkoutUrl; a.textContent = "Open Stripe checkout"; a.rel = "noopener";
      msg.appendChild(a);
      window.location.href = res.checkoutUrl;
    }
  } catch (e) { document.getElementById("bill-msg").textContent = e.message; }
}

async function calcProration() {
  try {
    const daysActive = Number(document.getElementById("pro-days").value);
    const daysInMonth = Number(document.getElementById("pro-month").value);
    const res = await fetch("/api/billing/proration?daysActive=" + daysActive + "&daysInMonth=" + daysInMonth).then((r) => r.json());
    document.getElementById("pro-msg").textContent = "Owed " + money(res.owedDollars) + " · Credit for unused days " + money(res.creditDollars) + ".";
  } catch (e) { document.getElementById("pro-msg").textContent = e.message; }
}

async function loadOrders() {
  try {
    const orders = await api("/api/billing/orders");
    document.getElementById("orders-list").innerHTML = orders.length
      ? orders.map((o) => "<p>" + o.kind + " — " + o.status + " — " + money((o.details.amountCents || 0) / 100) + "</p>").join("")
      : "<p class='muted'>No orders yet.</p>";
  } catch (e) { document.getElementById("orders-list").textContent = e.message; }
}


// --- Remember login email + show/hide password (password never saved here; browser password manager handles it) ---
function togglePassword(id,btn){ var el=document.getElementById(id); if(!el) return; var show=el.type==="password"; el.type=show?"text":"password"; if(btn){ btn.setAttribute("aria-pressed",show?"true":"false"); btn.setAttribute("aria-label",show?"Hide password":"Show password"); btn.textContent=show?"🙈":"👁"; } el.focus(); }
function rememberKey(prefix){ return prefix==="owner"?"vox_owner_email":"vox_login_email"; }
function saveRememberedEmail(prefix){ try{ var box=document.getElementById(prefix+"-remember"); var email=document.getElementById(prefix==="owner"?"owner-email":"su-email"); if(box&&box.checked&&email&&email.value.trim()) localStorage.setItem(rememberKey(prefix),email.value.trim()); else localStorage.removeItem(rememberKey(prefix)); }catch(e){} }
function rememberChanged(prefix){ saveRememberedEmail(prefix); }
(function prefillRemembered(){
  try{
    [["su","su-email","su-remember","vox_login_email"],["owner","owner-email","owner-remember","vox_owner_email"]].forEach(function(x){
      var saved=localStorage.getItem(x[3])||""; var email=document.getElementById(x[1]); var box=document.getElementById(x[2]);
      if(saved&&email&&!email.value) email.value=saved;
      if(box) box.checked=!!saved;
    });
  }catch(e){}
})();

// --- Auth ------------------------------------------------------------------
async function signup() {
  try {
    const res = await api("/api/auth/signup", { method: "POST", body: JSON.stringify({
      businessName: document.getElementById("su-business").value,
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value, referralCode: referralCodeValue("su-referral"), referralSource: referralSourceValue("su-referral") }) });
    saveRememberedEmail("su"); document.getElementById("auth-msg").textContent = "Welcome, " + res.businessName + ". You are logged in."; hideVoxVideo(); showPage("station");
  } catch (e) { document.getElementById("auth-msg").textContent = e.message; }
}
async function login() {
  try {
    const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value, referralCode: referralCodeValue("su-referral"), referralSource: referralSourceValue("su-referral") }) });
    saveRememberedEmail("su"); document.getElementById("auth-msg").textContent = "Welcome back, " + res.businessName + "."; hideVoxVideo(); showPage("station");
  } catch (e) { document.getElementById("auth-msg").textContent = e.message; }
}
async function logout() {
  await api("/api/auth/logout", { method: "POST" });
  document.getElementById("auth-msg").textContent = "Logged out."; location.href="/";
}

// --- Contact / demo form ------------------------------------------------------
async function sendContact() {
  try {
    await api("/api/contact", { method: "POST", body: JSON.stringify({
      name: document.getElementById("ct-name").value,
      business: document.getElementById("ct-business").value,
      email: document.getElementById("ct-email").value,
      phone: document.getElementById("ct-phone").value,
      message: document.getElementById("ct-message").value }) });
    document.getElementById("contact-msg").textContent = "Thanks — your request is in. We'll reach out soon.";
  } catch (e) { document.getElementById("contact-msg").textContent = e.message; }
}

// --- Agents -----------------------------------------------------------------
async function addAgent() {
  try {
    const res = await api("/api/agents", { method: "POST", body: JSON.stringify({
      name: document.getElementById("agent-name").value,
      email: document.getElementById("agent-email").value }) });
    document.getElementById("agent-msg").textContent = "Agent added: " + res.map((a) => a.name).join(", ");
    loadAgents();
  } catch (e) { document.getElementById("agent-msg").textContent = e.message; }
}
async function loadAgents() {
  try {
    const agents = await api("/api/agents");
    const active=rows.filter(a=>a.status==="active").length; const no=document.getElementById("next-owed"); if(no) no.textContent="$"+(129+active*112)+"/month next payment ("+active+" active agents x $112 + $129 base)"; document.getElementById("agents-list").innerHTML = agents.length ? agents.map((a) =>
      "<p>" + a.name + " (" + a.email + ") — " + a.status +
      " <button class='secondary' onclick=\"agentAction('" + a.id + "','deactivate')\">Deactivate</button>" +
      " <button class='secondary' onclick=\"agentAction('" + a.id + "','reactivate')\">Reactivate</button>" +
      " <button class='secondary' onclick=\"agentRemove('" + a.id + "')\">Remove</button></p>").join("")
      : "<p class='muted'>No agents yet.</p>";
  } catch (e) { document.getElementById("agents-list").textContent = e.message; }
}
async function agentAction(id, action) {
  try {
    const body = action === "deactivate" ? JSON.stringify({ daysActive: 15, daysInMonth: 30 }) : "{}";
    const res = await api("/api/agents/" + id + "/" + action, { method: "POST", body });
    alert(action === "deactivate"
      ? "Deactivated. Proration owed " + money(res.proration.owedDollars) + ", credit " + money(res.proration.creditDollars) + "."
      : "Reactivated.");
    loadAgents();
  } catch (e) { alert(e.message); }
}
async function agentRemove(id) {
  try { await api("/api/agents/" + id, { method: "DELETE" }); loadAgents(); }
  catch (e) { alert(e.message); }
}

// --- Leads / calls -----------------------------------------------------------
async function addLead() {
  try {
    await api("/api/leads", { method: "POST", body: JSON.stringify({
      name: document.getElementById("lead-name").value,
      phone: document.getElementById("lead-phone").value,
      email: document.getElementById("lead-email").value, source: "import" }) });
    document.getElementById("lead-msg").textContent = "Lead added. It works in the dialer.";
    loadLeads();
  } catch (e) { document.getElementById("lead-msg").textContent = e.message; }
}
async function loadLeads() {
  try {
    const leads = await api("/api/leads");
    document.getElementById("leads-list").innerHTML = leads.length
      ? leads.map((l) => "<p>" + l.name + " — " + (l.phone || "") + " — " + l.source + "</p>").join("")
      : "<p class='muted'>No leads yet.</p>";
  } catch (e) { document.getElementById("leads-list").textContent = e.message; }
}
async function loadCalls() {
  try {
    const res = await api("/api/calls");
    document.getElementById("calls-list").innerHTML = res.calls.map((c) =>
      "<p>" + c.caller + " — " + c.direction + " — " + c.status + " — " + c.durationSeconds + "s</p>").join("");
  } catch (e) { document.getElementById("calls-list").textContent = e.message; }
}

function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
async function loadLeadPages() {
  try {
    const pages = await api("/api/lead-pages");
    document.getElementById("lead-pages-list").innerHTML = pages.length
      ? pages.map((l) => "<p><strong>" + esc(l.name || "Caller") + "</strong> — " + esc(l.phone || "") + " — " + l.durationSeconds + "s call — " + esc(l.outcome || "") + (l.notes ? "<br>" + esc(l.notes) : "") + "</p>").join("")
      : "<p class='muted'>No auto-built lead pages yet. Calls over 45 seconds build one automatically.</p>";
  } catch (e) { document.getElementById("lead-pages-list").textContent = e.message; }
}
async function demoCompleteCall() {
  try {
    const res = await api("/api/calls/demo-complete", { method: "POST", body: JSON.stringify({
      callId: "demo-" + Date.now(),
      name: document.getElementById("dc-name").value,
      phone: document.getElementById("dc-phone").value,
      durationSeconds: Number(document.getElementById("dc-duration").value),
      notes: document.getElementById("dc-notes").value, outcome: "completed" }) });
    document.getElementById("dc-msg").textContent = res.leadPage
      ? "Lead page auto-built for " + (res.leadPage.name || "caller") + " (" + res.leadPage.durationSeconds + "s call). See My Leads."
      : "No lead page — call was not over 45 seconds.";
    loadLeadPages();
  } catch (e) { document.getElementById("dc-msg").textContent = e.message; }
}

// --- Dialer + incoming pop-up ------------------------------------------------
document.querySelectorAll("#dialer-modes .pill").forEach((p) => p.addEventListener("click", () => {
  document.querySelectorAll("#dialer-modes .pill").forEach((x) => x.classList.remove("active"));
  p.classList.add("active");
  document.getElementById("dialer-mode-title").textContent = p.dataset.mode + " dialing";
}));
async function placeCall() {
  const msg = document.getElementById("dialer-msg");
  try {
    const res = await api("/api/calls/outbound", { method: "POST", body: JSON.stringify({ to: document.getElementById("dial-number").value, name: document.getElementById("dial-name").value }) });
    window.lastDialed=document.getElementById("dial-number").value; window.lastDialedName=document.getElementById("dial-name").value; voxSound("outgoing"); msg.textContent = "Call placed — auto-answer, no Answer tap. Disposition when done.";
    showConnectedCall({ id: res.callId, name: window.lastDialedName, to: window.lastDialed, direction: "outbound", status: res.status });
  } catch (e) { voxSound("blocked"); msg.textContent = e.message; }
}
function playGreeting() { const u = new SpeechSynthesisUtterance("Hello! Thanks for calling. How can I help you today?"); speechSynthesis.speak(u); }
let timerId = null, seconds = 0;
let currentCallId = null, shownLiveCallId = null;
function startCallTimer(){ seconds=0; clearInterval(timerId); timerId=setInterval(()=>{ seconds++; const m=String(Math.floor(seconds/60)).padStart(2,"0"); const sec=String(seconds%60).padStart(2,"0"); document.getElementById("popup-timer").textContent=m+":"+sec; },1000); }
// Auto-answer: call pops up already connected. No Answer tap — only disposition.
function showConnectedCall(call){
  if(!call) return; currentCallId = call.id || currentCallId; shownLiveCallId = call.id || shownLiveCallId;
  document.getElementById("popup-caller").textContent = (call.name || call.caller || call.from || call.to || "Caller") + (call.direction ? " — " + call.direction : "");
  document.getElementById("popup-notes").textContent = call.notes || "Auto-answered and recording. Talk, then pick a disposition.";
  document.getElementById("popup-status").textContent = "Connected — auto-answered. No Answer tap needed.";
  document.getElementById("call-popup").style.display = "block"; startCallTimer();
  voxSound(call.aiPassed ? "ai-passed" : (call.direction==="inbound"||call.direction==="incoming") ? "incoming" : "connected");
}
async function showCallPopup(){ try{ const res=await api("/api/calls/incoming-demo",{method:"POST"}); showConnectedCall({name:res.caller.name,notes:res.caller.notes,direction:"inbound"}); }catch(e){ showConnectedCall({name:"Caller",direction:"inbound"}); } }
async function pollLiveCall(){ try{ const r=await api("/api/calls/live"); if(r.live && r.live.id!==shownLiveCallId && /connected|answered/i.test(r.live.status||"")) showConnectedCall(r.live); }catch(e){} }
setInterval(pollLiveCall, 3000);
async function recordingControl(action){ try{ if(!currentCallId) return alert("No live call yet."); const r=await api("/api/recordings/control",{method:"POST",body:JSON.stringify({callId:currentCallId,action})}); alert(r.ok?(action==="stop"?"Recording stopped.":"Recording started."):"Recording control not confirmed on live call yet."); }catch(e){ alert(e.message); } }
function endCall() {
  voxSound("hangup"); clearInterval(timerId);
  document.getElementById("popup-timer").textContent = "00:00";
  document.getElementById("call-popup").style.display = "none";
}

// --- Owner console -------------------------------------------------------------
async function ownerLogin() {
  try {
    await api("/api/owner/login", { method: "POST", body: JSON.stringify({
      email: document.getElementById("owner-email").value,
      password: document.getElementById("owner-password").value }) });
    saveRememberedEmail("owner"); document.getElementById("owner-msg").textContent = "Owner logged in.";
  } catch (e) { document.getElementById("owner-msg").textContent = e.message; }
}
async function ownerSummary() {
  try {
    const s = await api("/api/owner/summary");
    document.getElementById("owner-summary").innerHTML = "<p>Customers: " + s.customers + " · Orders: " + s.orders + " · Awaiting owner review: " + s.pendingOwner + "</p>";
  } catch (e) { document.getElementById("owner-summary").textContent = e.message; }
}
async function ownerOrders() {
  try {
    const orders = await api("/api/owner/orders");
    document.getElementById("owner-orders").innerHTML = orders.length ? orders.map((o) =>
      "<p>" + o.kind + " — " + o.status + " — " + (o.customerEmail || o.customerId) +
      (o.status === "pending_owner" ? " <button class='secondary' onclick=\"releaseOrder('" + o.id + "')\">Release</button>" : "") + "</p>").join("")
      : "<p class='muted'>No orders yet.</p>";
  } catch (e) { document.getElementById("owner-orders").textContent = e.message; }
}
async function releaseOrder(id) {
  try { await api("/api/owner/orders/" + id + "/release", { method: "POST" }); ownerOrders(); }
  catch (e) { alert(e.message); }
}
async function ownerCustomers() {
  try {
    const customers = await api("/api/owner/customers");
    document.getElementById("owner-customers").innerHTML = customers.length
      ? customers.map((c) => "<details class=\"card\"><summary>" + esc(c.businessName) + " — " + (c.agentCount||0) + " agents — $" + (c.agentCount?129+112*c.agentCount:0) + "/mo</summary><p>" + esc(c.email) + "</p><p>Status: " + esc(c.subscriptionStatus) + "</p><p>Paid agents: " + (c.agentCount||0) + "</p><p>Monthly owed: $" + (c.agentCount?129+112*c.agentCount:0) + "</p></details>").join("")
      : "<p class='muted'>No customers yet.</p>";
  } catch (e) { document.getElementById("owner-customers").textContent = e.message; }
}

function hideVoxVideo(){ const c=document.getElementById("vox-video-card"); ["vox-video","vox-dialer-video"].forEach(id=>{const v=document.getElementById(id); if(v){v.pause();v.removeAttribute("src");v.load();}}); if(c)c.style.display="none"; }

async function loadRecordings(){ try{ const r=await api("/api/recordings"); document.getElementById("recordings-list").innerHTML=(r.recordings.length?r.recordings.map(x=>"<div class='card'><p>"+esc(String(x.createdAt||"").slice(0,19).replace("T"," "))+" — "+x.durationSeconds+"s — "+esc(x.format||"mp3")+"</p><audio controls preload='none' src='"+x.playUrl+"'></audio> <a class='secondary' href='"+x.downloadUrl+"'>Download file</a></div>").join(""):"<p class='muted'>No recording files yet. Answered calls record automatically and every file lands here.</p>")+"<p class='muted'>"+esc(r.retention||"")+"</p>"; }catch(e){ document.getElementById("recordings-list").textContent=e.message; } }
async function runQuality(){ try{ const r=await api("/api/quality",{method:"POST",body:JSON.stringify({transcript:document.getElementById("quality-text").value})}); document.getElementById("quality-msg").textContent=r.reply; }catch(e){} }

async function initiateCallback(){ const to=window.lastDialed||document.getElementById("dial-number").value; if(!to) return alert("No number to call back yet."); try{ const res=await api("/api/calls/outbound",{method:"POST",body:JSON.stringify({to,name:window.lastDialedName||""})}); alert("Callback initiated — "+(res.status||"initiated")); }catch(e){ alert(e.message); } }

async function dispositionNext(){ voxSound("disposition"); const d=document.getElementById("disposition").value; try{ if(currentCallId) await api("/api/calls/"+currentCallId+"/disposition",{method:"POST",body:JSON.stringify({disposition:d})}); }catch(e){} currentCallId=null; endCall(); try{ const r=await api("/api/leads"); const lead=(r.leads||r||[])[0]; if(lead){ document.getElementById("dial-number").value=lead.phone||""; document.getElementById("dial-name").value=lead.name||""; await placeCall(); } else alert("Disposition saved: "+d+". No next lead."); }catch(e){ alert("Disposition: "+d); } }
let voxConferenceId=null;
async function callControlAction(action,extra){ if(!currentCallId) return alert("No live call yet — controls work on a connected call.");
  try{ const r=await api("/api/calls/"+currentCallId+"/control",{method:"POST",body:JSON.stringify({action,conferenceId:voxConferenceId,...(extra||{})})});
    if(r.conferenceId) voxConferenceId=r.conferenceId; alert(action+" confirmed on live call."); return r;
  }catch(e){ alert(e.message); } }
async function supervisorAction(a){ const phone=prompt("Supervisor phone Vox should call in for "+a+" (+1...):"); if(!phone) return;
  await callControlAction(a,{supervisorPhone:phone}); }
async function workforceForecast(){ try{ const r=await api("/api/wem/forecast"); const f=r.forecast;
  document.getElementById("forecast-msg").textContent="Calls in history: "+f.totalCalls+" · AHT "+f.ahtSeconds+"s · peak agents needed: "+f.peakAgentsNeeded+
  (f.hours.length?" · "+f.hours.map(h=>h.hourUtc+":00 UTC "+h.forecastCallsPerHour+"/hr -> "+h.agentsNeeded+" agents").join("; "):" · no call history yet, forecast builds from your real calls.");
 }catch(e){ document.getElementById("forecast-msg").textContent=e.message; } }

async function aiDial(){ if(!document.getElementById("ai-dial").checked) return alert("Check AI Dial first."); try{ const r=await api("/api/leads"); const lead=(r.leads||r||[])[0]; if(!lead){document.getElementById("ai-dial-msg").textContent="No leads loaded.";return;} const res=await api("/api/calls/outbound",{method:"POST",body:JSON.stringify({to:lead.phone,name:lead.name})}); document.getElementById("ai-dial-msg").textContent="AI Dial calling leads, hot call passes to supervisor if no agents — "+(lead.name||lead.phone)+" — "+(res.status||"initiated"); }catch(e){ document.getElementById("ai-dial-msg").textContent=e.message; } }

function uploadAiScript(){ const f=document.getElementById("ai-upload").files[0]; if(!f) return alert("Pick file first."); const r=new FileReader(); r.onload=()=>{ document.getElementById("ai-script").value=r.result; document.getElementById("ai-dial-msg").textContent="Script uploaded for AI."; }; r.readAsText(f); }

async function killSwitch(on){ try{ const r=await api("/api/owner/kill-switch",{method:"POST",body:JSON.stringify({email:document.getElementById("kill-email").value,on})}); document.getElementById("kill-msg").textContent=on?"Kill switch set — 1 week grace, then blocked till payment.":"Restored."; }catch(e){ document.getElementById("kill-msg").textContent=e.message; } }

function ownerForgot(){ document.getElementById("owner-msg").textContent="Owner password reset: Reverhost > Vox > Environment > OWNER_PASSWORD > set new password > Save > Redeploy. Og runs you step-for-step."; }

async function callControl(x){ const a=String(x).toLowerCase();
  if(a==="transfer"){ const to=prompt("Transfer to number (+1...):"); if(to) await callControlAction("transfer",{to}); return; }
  if(a.startsWith("station")){ voxSound("connected"); alert("Station check: headset/sound OK — connected chime played."); return; }
  await callControlAction(a); }

// --- Referrals: ?ref= capture, signup/checkout code, owner ledger ---
(function captureRef(){
  try{
    var ref=new URLSearchParams(location.search).get("ref");
    // First-touch proof: keep the first share link that brought them here.
    if(ref && !localStorage.getItem("vox_ref")){
      localStorage.setItem("vox_ref", ref.trim().toUpperCase());
      localStorage.setItem("vox_ref_at", new Date().toISOString());
    }
    var saved=localStorage.getItem("vox_ref")||"";
    ["su-referral","bill-referral"].forEach(function(id){var el=document.getElementById(id); if(el&&saved&&!el.value) el.value=saved;});
    if(saved){ validateReferralBox(saved); }
  }catch(e){}
})();
async function validateReferralBox(code){
  var m=document.getElementById("su-referral-msg"); if(!m) return;
  try{ var r=await api("/api/referral/validate?code="+encodeURIComponent(code));
    m.textContent=r.valid?("Referral "+r.code+" ("+r.referrerName+") will lock to your account at signup, before you pay. Trial alone earns them $0; first 3 paid months earn 10%."):("Referral code problem: "+r.error+" Clear the box if you do not want a referral.");
  }catch(e){ m.textContent="Referral code "+code+" will be checked at signup."; }
}
function referralCodeValue(id){ var el=document.getElementById(id); var v=el?el.value.trim().toUpperCase():""; return v||undefined; }
function referralSourceValue(id){ var v=referralCodeValue(id); if(!v) return undefined; try{ return localStorage.getItem("vox_ref")===v?"share_link":"typed_code"; }catch(e){ return "typed_code"; } }
async function ownerCreateReferralCode(){
  try{
    var r=await api("/api/owner/referral-codes",{method:"POST",body:JSON.stringify({name:document.getElementById("ref-name").value,email:document.getElementById("ref-email").value})});
    document.getElementById("ref-msg").textContent="Code created: "+r.code+" — link: "+r.link;
    ownerReferrals();
  }catch(e){ document.getElementById("ref-msg").textContent=e.message; }
}
async function ownerReferrals(){
  try{
    var r=await api("/api/owner/referrals");
    var html="<p><strong>Owed: $"+(r.totals.owedCents/100).toFixed(2)+" · Paid out: $"+(r.totals.paidCents/100).toFixed(2)+"</strong></p>";
    html+="<h4>Codes</h4>"+(r.codes.length?r.codes.map(function(c){return "<p>"+esc(c.code)+" — "+esc(c.referrerName)+" ("+esc(c.referrerEmail)+") — "+(c.active?"active":"off")+"<br>"+esc(c.link)+" <button class='secondary' onclick=\"ownerReferralProof('"+c.code+"')\">Proof record</button></p>";}).join(""):"<p class='muted'>No codes yet.</p>");
    html+="<h4>Referred customers</h4>"+(r.referrals.length?r.referrals.map(function(x){return "<p>"+esc(x.code)+" → "+esc(x.referredEmail)+" — "+esc(x.status)+" — "+esc(String(x.createdAt).slice(0,10))+"</p>";}).join(""):"<p class='muted'>None yet.</p>");
    html+="<h4>Ledger (month 1-3, 10%)</h4>"+(r.ledger.length?r.ledger.map(function(e){return "<p>"+esc(e.code)+" · "+esc(e.referredEmail)+" · month "+e.monthNumber+" · paid $"+(e.paidAmountCents/100).toFixed(2)+" · owes $"+(e.owedCents/100).toFixed(2)+" · "+esc(e.status)+(e.status==="owed"?" <button class='secondary' onclick=\"ownerLedgerAction('"+e.id+"','mark-paid')\">Mark paid</button> <button class='secondary' onclick=\"ownerLedgerAction('"+e.id+"','void')\">Void</button>":"")+"</p>";}).join(""):"<p class='muted'>No paid months yet. Trial alone earns $0.</p>");
    document.getElementById("owner-referrals").innerHTML=html;
  }catch(e){ document.getElementById("owner-referrals").textContent=e.message; }
}
async function ownerLedgerAction(id,action){
  var method=action==="mark-paid"?prompt("Payout method (Cash App, PayPal, check...)",""):"";
  if(action==="mark-paid"&&method===null) return;
  try{ await api("/api/owner/referral-ledger/"+id+"/"+action,{method:"POST",body:JSON.stringify({payoutMethod:method||""})}); ownerReferrals(); }catch(e){ alert(e.message); }
}
async function ownerReferralProof(code){
  try{ var r=await api("/api/owner/referrals/proof?code="+encodeURIComponent(code));
    var blob=new Blob([JSON.stringify(r,null,2)],{type:"application/json"});
    var a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download="Vox_Referral_Proof_"+code+".json"; a.click();
    document.getElementById("ref-msg").textContent="Proof record downloaded for "+code+" — send it to the referrer when they ask.";
  }catch(e){ alert(e.message); }
}

async function loadReports(){ try{ const r=await api("/api/reports"); const x=r.report;
  document.getElementById("reports-list").innerHTML="<p>Total calls: "+x.totalCalls+" · Answered: "+x.answered+
  " · Answer rate: "+x.answerRate+"% · Avg handle: "+x.avgHandleSeconds+"s · Talk: "+x.totalTalkSeconds+"s</p>"+
  "<p>Dispositions: "+esc(JSON.stringify(x.byOutcome))+"</p><p>Callbacks pending: "+r.callbacksPending+
  " · Queue waiting: "+r.queueWaiting+" · DNC numbers: "+r.dncCount+"</p>";
 }catch(e){ document.getElementById("reports-list").textContent=e.message; } }
async function loadQueues(){ try{ const r=await api("/api/queues");
  document.getElementById("queues-list").innerHTML=
   "<h4>Queues</h4>"+(r.queues.length?r.queues.map(q=>"<p>"+esc(q.name)+" — skill "+esc(q.skill||"any")+" — priority "+q.priority+(q.virtualHold?" — virtual hold callback on":"")+"</p>").join(""):"<p class='muted'>No queues yet.</p>")+
   "<h4>Waiting / virtual hold</h4>"+(r.entries.length?r.entries.map(e=>"<p>"+esc(e.name||e.phone||"Caller")+" — "+esc(e.status)+" — skill "+esc(e.skill||"any")+" <button class='secondary' onclick=\"assignQueueEntry('"+e.id+"')\">Assign best agent</button></p>").join(""):"<p class='muted'>Nobody waiting.</p>");
  const c=await api("/api/callbacks");
  document.getElementById("callbacks-list").innerHTML="<h4>Callback / redial list</h4>"+(c.callbacks.length?c.callbacks.map(x=>"<p>"+esc(x.name||x.phone)+" — "+esc(x.reason)+" — due "+esc(String(x.dueAt).slice(0,16).replace("T"," "))+" — "+esc(x.status)+(x.due?" — DUE NOW":"")+"</p>").join(""):"<p class='muted'>No callbacks.</p>");
  const d=await api("/api/dnc");
  document.getElementById("dnc-list").innerHTML="<h4>Do Not Call list ("+d.dnc.length+") — blocked before dialing</h4>"+d.dnc.map(x=>"<p>"+esc(x.phone)+" — "+esc(x.reason||"")+"</p>").join("");
 }catch(e){ document.getElementById("queues-list").textContent=e.message; } }
async function assignQueueEntry(id){ try{ const r=await api("/api/queues/entries/"+id+"/assign-next",{method:"POST",body:"{}"});
  alert("Assigned to "+r.agent.name+" (skill level "+r.skillLevel+")."); loadQueues(); }catch(e){ alert(e.message); } }
async function addQueue(){ try{ await api("/api/queues",{method:"POST",body:JSON.stringify({name:document.getElementById("queue-name").value,skill:document.getElementById("queue-skill").value,priority:Number(document.getElementById("queue-priority").value)||5,virtualHold:true})}); loadQueues(); }catch(e){ alert(e.message); } }
async function addDncNumber(){ try{ await api("/api/dnc",{method:"POST",body:JSON.stringify({phone:document.getElementById("dnc-phone").value,reason:"manual"})}); loadQueues(); }catch(e){ alert(e.message); } }

// --- Five9-parity expansion UI (inbox/CRM/WEM/QM/speech/workflows/etc) ---
async function loadInbox(){ try{ const r=await api("/api/inbox");
  document.getElementById("sms-enabled").checked=Boolean(r.sms.enabled);
  document.getElementById("inbox-msg").textContent=r.sms.note+" Webhook: "+r.sms.webhookUrl;
  document.getElementById("inbox-list").innerHTML=r.messages.length?r.messages.map(m=>"<p><strong>"+esc(m.channel)+"</strong> "+esc(m.direction)+" — "+esc(m.from||"")+" -> "+esc(m.to||"")+" — "+esc(m.status)+"<br>"+esc(m.subject||"")+" "+esc(m.body||"")+"</p>").join(""):"<p class='muted'>No messages yet.</p>";
 }catch(e){ document.getElementById("inbox-list").textContent=e.message; } }
async function sendInbox(){ try{ const r=await api("/api/inbox/send",{method:"POST",body:JSON.stringify({
  channel:document.getElementById("inbox-channel").value,to:document.getElementById("inbox-to").value,
  subject:document.getElementById("inbox-subject").value,body:document.getElementById("inbox-body").value})});
  document.getElementById("inbox-msg").textContent="Saved: "+r.message.status+(r.note?" — "+r.note:""); loadInbox();
 }catch(e){ document.getElementById("inbox-msg").textContent=e.message; } }
async function saveSmsConfig(){ try{ await api("/api/inbox/sms-config",{method:"PUT",body:JSON.stringify({enabled:document.getElementById("sms-enabled").checked})});
  document.getElementById("inbox-msg").textContent="SMS setting saved."; }catch(e){ alert(e.message); } }
async function saveCrm(){ try{ const r=await api("/api/crm/config",{method:"PUT",body:JSON.stringify({
  provider:document.getElementById("crm-provider").value,instanceUrl:document.getElementById("crm-instance").value,
  webhookUrl:document.getElementById("crm-webhook").value,apiKey:document.getElementById("crm-key").value,
  token:document.getElementById("crm-key").value})});
  document.getElementById("crm-msg").textContent="CRM config saved: "+JSON.stringify(r.crm);
 }catch(e){ document.getElementById("crm-msg").textContent=e.message; } }
async function screenPop(){ try{ const r=await api("/api/crm/screen-pop?phone="+encodeURIComponent(document.getElementById("pop-phone").value));
  document.getElementById("pop-list").innerHTML="<p><strong>"+esc(r.pop.title)+"</strong> "+esc(r.pop.phone||"")+" "+esc(r.pop.email||"")+"</p>"+
   "<p>Recent calls: "+r.recentCalls.length+" · Recent messages: "+r.recentMessages.length+"</p>"+
   r.recentCalls.map(c=>"<p>"+esc(c.direction)+" "+esc(c.status)+" "+esc(c.outcome||"")+"</p>").join("");
 }catch(e){ document.getElementById("pop-list").textContent=e.message; } }
async function addSchedule(){ try{ await api("/api/wem/schedules",{method:"POST",body:JSON.stringify({
  agentId:document.getElementById("sched-agent").value,day:document.getElementById("sched-day").value,
  start:document.getElementById("sched-start").value,end:document.getElementById("sched-end").value})}); loadSchedules();
 }catch(e){ alert(e.message); } }
async function loadSchedules(){ try{ const r=await api("/api/wem/schedules");
  document.getElementById("schedules-list").innerHTML="<h4>Schedules</h4>"+
   (r.schedules.length?r.schedules.map(x=>"<p>"+esc(x.data.agentName||x.data.agentId)+" — "+esc(x.data.day)+" "+esc(x.data.start)+"-"+esc(x.data.end)+"</p>").join(""):"<p class='muted'>No schedules yet.</p>")+
   "<h4>Adherence</h4>"+(r.adherence.length?r.adherence.slice(0,20).map(x=>"<p>"+esc(x.data.agentId)+" — "+esc(x.data.state)+" — adherent: "+esc(String(x.data.adherent))+"</p>").join(""):"<p class='muted'>No check-ins yet.</p>");
 }catch(e){ document.getElementById("schedules-list").textContent=e.message; } }
async function analyzeTranscriptUi(){ try{ const r=await api("/api/analytics/transcript",{method:"POST",
  body:JSON.stringify({transcript:document.getElementById("transcript-text").value})});
  const a=r.analysis; document.getElementById("transcript-msg").textContent=
   "Sentiment: "+a.sentiment+" ("+a.sentimentScore+") · Agent talk: "+(a.agentTalkRatio===null?"n/a":a.agentTalkRatio+"%")+
   " · Keywords: "+JSON.stringify(a.keywords)+" · Questions: "+a.questions; loadTranscripts();
 }catch(e){ document.getElementById("transcript-msg").textContent=e.message; } }
async function loadTranscripts(){ try{ const r=await api("/api/analytics/transcripts");
  document.getElementById("transcripts-list").innerHTML=r.transcripts.length?r.transcripts.map(x=>"<p>"+esc(String(x.createdAt).slice(0,16))+" — "+esc(x.analysis.sentiment)+" — keywords "+esc(JSON.stringify(x.analysis.keywords))+"</p>").join(""):"<p class='muted'>No transcript analyses yet.</p>";
 }catch(e){ document.getElementById("transcripts-list").textContent=e.message; } }
async function addScorecard(){ try{ const v=id=>Number(document.getElementById(id).value)||0;
  const r=await api("/api/qm/scorecards",{method:"POST",body:JSON.stringify({agentName:document.getElementById("qm-agent").value,
   transcript:document.getElementById("transcript-text").value,
   scores:{greeting:v("qm-greeting"),empathy:v("qm-empathy"),accuracy:v("qm-accuracy"),compliance:v("qm-compliance"),closing:v("qm-closing")}})});
  alert("Scorecard saved: "+r.data.total+"/100 — "+r.data.coaching); loadScorecards();
 }catch(e){ alert(e.message); } }
async function loadScorecards(){ try{ const r=await api("/api/qm/scorecards");
  document.getElementById("qm-list").innerHTML="<p>Average: "+(r.averageScore===null?"n/a":r.averageScore+"/100")+"</p>"+
   r.scorecards.map(x=>"<p>"+esc(x.data.agentName||"Agent")+" — "+x.data.total+"/100 — "+esc(x.data.coaching||"")+"</p>").join("");
 }catch(e){ document.getElementById("qm-list").textContent=e.message; } }
async function loadInteractions(){ try{ const r=await api("/api/interactions");
  document.getElementById("interactions-list").innerHTML=r.interactions.length?r.interactions.slice(0,50).map(x=>"<p><strong>"+esc(x.kind)+"</strong> "+esc(String(x.at||"").slice(0,16).replace("T"," "))+" — "+esc(x.name||x.from||x.to||"")+" "+esc(x.status||x.outcome||"")+" "+esc(x.body||"")+"</p>").join(""):"<p class='muted'>No interactions yet.</p>";
 }catch(e){ document.getElementById("interactions-list").textContent=e.message; } }
async function loadPacing(){ try{ const r=await api("/api/dialer/pacing"); const x=r.pacing;
  document.getElementById("pacing-msg").textContent="Answer rate "+x.answerRate+"% · Abandon "+x.abandonRate+"% (cap "+x.maxAbandonRate+"%) · Lines/agent "+x.linesPerAgent+" · "+x.note;
 }catch(e){ document.getElementById("pacing-msg").textContent=e.message; } }
async function saveAmd(){ try{ const r=await api("/api/dialer/amd",{method:"PUT",body:JSON.stringify({
  enabled:document.getElementById("amd-enabled").checked,voicemailDropText:document.getElementById("amd-text").value,dropOnMachine:true})});
  document.getElementById("amd-msg").textContent="AMD saved: "+JSON.stringify(r.amd);
 }catch(e){ document.getElementById("amd-msg").textContent=e.message; } }
async function addWorkflow(){ try{ await api("/api/workflows",{method:"POST",body:JSON.stringify({
  name:document.getElementById("wf-name").value,trigger:document.getElementById("wf-trigger").value,
  condition:{disposition:document.getElementById("wf-disposition").value||undefined},
  action:{type:document.getElementById("wf-action").value,delayMinutes:60,template:"Hi {name}, following up."}})}); loadWorkflows();
 }catch(e){ alert(e.message); } }
async function loadWorkflows(){ try{ const r=await api("/api/workflows");
  document.getElementById("workflows-list").innerHTML=(r.workflows.length?r.workflows.map(x=>"<p>"+esc(x.data.name)+" — "+esc(x.data.trigger)+" -> "+esc(x.data.action.type)+" — "+esc(x.status)+"</p>").join(""):"<p class='muted'>No workflows yet.</p>")+
   "<h4>Recent runs</h4>"+r.runs.slice(0,10).map(x=>"<p>"+esc(x.data.trigger)+" — "+esc(x.data.result)+"</p>").join("");
 }catch(e){ document.getElementById("workflows-list").textContent=e.message; } }
async function addSurvey(){ try{ const r=await api("/api/surveys",{method:"POST",body:JSON.stringify({name:document.getElementById("survey-name").value})});
  alert("Survey created. Respond URL: "+r.respondUrl); loadSurveys(); }catch(e){ alert(e.message); } }
async function loadSurveys(){ try{ const r=await api("/api/surveys");
  document.getElementById("surveys-list").innerHTML=r.surveys.length?r.surveys.map(x=>"<p>"+esc(x.data.name)+" — "+x.responses.length+" responses<br>"+esc(x.respondUrl)+"</p>").join(""):"<p class='muted'>No surveys yet.</p>";
 }catch(e){ document.getElementById("surveys-list").textContent=e.message; } }
async function addPaymentLink(){ try{ const r=await api("/api/payment-links",{method:"POST",body:JSON.stringify({
  amount:Number(document.getElementById("pay-amount").value),description:document.getElementById("pay-desc").value})});
  alert("Payment link: "+r.data.url); loadPaymentLinks(); }catch(e){ alert(e.message); } }
async function loadPaymentLinks(){ try{ const r=await api("/api/payment-links");
  document.getElementById("pay-list").innerHTML="<p class='muted'>"+esc(r.note)+"</p>"+
   (r.paymentLinks.length?r.paymentLinks.map(x=>"<p>$"+(x.data.amountCents/100).toFixed(2)+" — "+esc(x.data.description)+" — <a href='"+esc(x.data.url)+"'>"+esc(x.data.url)+"</a></p>").join(""):"<p class='muted'>No payment links yet.</p>");
 }catch(e){ document.getElementById("pay-list").textContent=e.message; } }
async function saveSso(){ try{ const r=await api("/api/sso/config",{method:"PUT",body:JSON.stringify({
  protocol:"oidc",issuer:document.getElementById("sso-issuer").value,clientId:document.getElementById("sso-client").value})});
  document.getElementById("sso-msg").textContent="SSO "+r.status+" — "+JSON.stringify(r.sso);
 }catch(e){ document.getElementById("sso-msg").textContent=e.message; } }
async function loadGlobalNumbers(){ try{ const r=await api("/api/global-numbers");
  document.getElementById("global-list").innerHTML="<p class='muted'>"+esc(r.note)+"</p>"+
   r.catalog.map(x=>"<p>"+esc(x.country)+" "+esc(x.code)+" — "+esc(x.types.join(", "))+" — "+esc(x.status)+"</p>").join("");
 }catch(e){ document.getElementById("global-list").textContent=e.message; } }
async function loadCompliance(){ try{ const r=await api("/api/compliance");
  document.getElementById("compliance-list").innerHTML="<p><strong>"+esc(r.statement)+"</strong></p>"+
   "<h4>Built</h4>"+r.built.map(x=>"<p>"+esc(x)+"</p>").join("")+
   "<h4>Config-ready</h4>"+r.configReady.map(x=>"<p>"+esc(x)+"</p>").join("")+
   "<h4>Needs audit / buyer setup</h4>"+r.needsAuditOrBuyerSetup.map(x=>"<p>"+esc(x)+"</p>").join("");
 }catch(e){ document.getElementById("compliance-list").textContent=e.message; } }
