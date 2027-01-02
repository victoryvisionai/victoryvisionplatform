/* Victory Vision shared calling module (v3, 2027-01-02).
 * One implementation for calls.html, contacts.html and deals.html.
 *
 * Usage (unchanged from v2; every v2 call still works):
 *   <script src="https://unpkg.com/@telnyx/webrtc@2.27.8/lib/bundle.js"></script>
 *   <script src="vv-call.js"></script>
 *   VVCall.init({ customerId: CUSTOMER_ID });
 *   VVCall.dial(contactObject);
 *
 * New in v3:
 *  - Incoming calls. v2 ignored every Telnyx notification that was not the call it had placed, so
 *    calls to the member's number rang nowhere. Now a ringing screen shows who is calling (pages can
 *    pass lookupCaller to show their history), with Answer and Decline. Decline, or no answer, lets
 *    Telnyx's on-failure forwarding send the call to the member's phone.
 *  - Prepare before dialing: VVCall.prepare(contact, {objective, instruction, revise, previous})
 *    returns the conversation guide; VVCall.dial(contact, {guide, script, objective}) calls at once.
 *    Dialing never waits for the script any more.
 *  - Live delivery coaching measured in the browser from both audio streams: talk share, current
 *    monologue length, interruptions, pace (from your own words), and whether you paused after a
 *    question. One tip at a time, in Quiet, Balanced or Practice mode. The AI coach still runs for
 *    conversation advice, less often, and a failed request never touches the call.
 *  - The panel stays open after hang-up for notes and the next step; the call is logged when you
 *    save (or automatically after 10 minutes, or when the page closes).
 *
 * v2 (2026-11-16) notes kept: every dial confirms the client is logged in (telnyx.ready) and
 * rebuilds it if not; a watchdog catches a call that never reaches Telnyx, reconnects and retries
 * once; the timer starts on answer; dead attempts are not logged.
 */
(function (global) {
  'use strict';

  var EP = {
    user:  'https://victoryvision.app.n8n.cloud/webhook/user/get',
    script:'https://victoryvision.app.n8n.cloud/webhook/call/script',
    coach: 'https://victoryvision.app.n8n.cloud/webhook/call/coach',
    log:   'https://victoryvision.app.n8n.cloud/webhook/calls/log',
    draft: 'https://victoryvision.app.n8n.cloud/webhook/drafts/generate'
  };

  var READY_TIMEOUT_MS = 12000;   // login must finish within this
  var REACH_TIMEOUT_MS = 15000;   // call must leave "new/requesting" within this
  var AUTOSAVE_MS = 10 * 60 * 1000;

  var cfg = { customerId: null, onEnd: null, lookupCaller: null, onIncoming: null, onMissed: null, onStatus: null,
              onCoachMode: null, onFollowUp: null, coachMode: 'balanced', receiveCalls: true, available: true };
  var client = null, ready = false, lastError = '', connecting = null, session = 0;
  var call = null, dialAt = null, answeredAt = null, reached = false, attempt = 0, direction = 'outbound', fromNumber = '';
  var timerId = null, coachId = null, watchdogId = null, recog = null, keepAliveId = null, autoSaveId = null;
  var heard = '', script = '', guide = null, objective = '', contact = null, logged = true, dialDest = '', dialFrom = '';
  var pending = null;           // a finished call waiting for notes: {c, dur, sessionId, legId, ccId}
  var incoming = null;          // {call, number, name, info}
  var ring = null;              // ringtone state
  var ourCalls = {};            // ids of calls this page placed, so their late events are never mistaken for incoming

  function sameCall(a, b) { return !!(a && b && (a === b || (a.id && a.id === b.id))); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function e164(p) {
    var d = String(p || '').replace(/[^0-9]/g, '');
    if (!d) return '';
    if (d.length === 10) return '+1' + d;
    return '+' + d;
  }
  function prettyNum(p) {
    var d = String(p || '').replace(/[^0-9]/g, '').replace(/^1(?=[0-9]{10}$)/, '');
    return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(p || '');
  }
  function $(id) { return document.getElementById(id); }
  function setStatus(t, isError) {
    var el = $('vvcStatus'); if (!el) return;
    el.textContent = t || ''; el.style.color = isError ? '#bb133e' : '#5e6876';
  }
  function errText(e) {
    if (!e) return 'unknown error';
    if (typeof e === 'string') return e;
    return e.message || e.description || (e.error && (e.error.message || e.error)) || JSON.stringify(e).slice(0, 160);
  }
  function emit(fn, a, b) { try { if (typeof fn === 'function') fn(a, b); } catch (e) { console.warn('VVCall callback failed', e); } }
  function statusUpdate() { emit(cfg.onStatus, { ready: isLive(), error: lastError, inCall: !!call, ringing: !!incoming, available: cfg.available, number: cfg.vvnumber || null }); }

  // ---------- modal ----------
  function ensureModal() {
    if ($('vvCallModal')) return;
    var css = document.createElement('style');
    css.textContent =
      '#vvCallModal{position:fixed;inset:0;background:rgba(10,20,40,.55);display:none;align-items:center;justify-content:center;z-index:10000;font-family:"Segoe UI",system-ui,sans-serif}' +
      '#vvCallModal .vvc{background:#fff;border-radius:12px;width:min(1040px,96vw);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.35);overflow:hidden}' +
      '#vvCallModal .vvc-h{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:14px 18px;border-bottom:1px solid #e3e7ee;background:#f6f8fb}' +
      '#vvCallModal .vvc-n{font-size:19px;font-weight:700;color:#0a3161}#vvCallModal .vvc-m{font-size:13px;color:#5e6876;margin-top:2px}' +
      '#vvCallModal .vvc-t{font-size:22px;font-weight:700;color:#0a3161;font-variant-numeric:tabular-nums;text-align:right}' +
      '#vvCallModal .vvc-s{font-size:12.5px;color:#5e6876;text-align:right;margin-top:2px}' +
      '#vvCallModal .vvc-b{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:0;min-height:0;flex:1;overflow:hidden}' +
      '#vvCallModal .vvc-g{padding:14px 18px;overflow-y:auto;border-right:1px solid #e3e7ee}' +
      '#vvCallModal .vvc-r{padding:14px 18px;overflow-y:auto;display:flex;flex-direction:column;gap:10px}' +
      '#vvCallModal .gsec{margin-bottom:11px}#vvCallModal .gsec h5{margin:0 0 3px;font-size:10.5px;letter-spacing:.6px;text-transform:uppercase;color:#5e6876}' +
      '#vvCallModal .say{font-size:15.5px;line-height:1.45;color:#1a1a2e}#vvCallModal .say.q{font-weight:600;color:#0a3161}' +
      '#vvCallModal .gsec ul{margin:0;padding-left:18px;font-size:13.5px;line-height:1.45}' +
      '#vvCallModal details{border:1px solid #e3e7ee;border-radius:8px;padding:6px 10px;margin-bottom:8px}#vvCallModal summary{cursor:pointer;font-size:13px;font-weight:600;color:#0a3161}' +
      '#vvCallModal .resp{font-size:13.5px;margin:6px 0}#vvCallModal .resp b{display:block;color:#5e6876;font-weight:600;font-size:12.5px}' +
      '#vvCallModal .tip{border-radius:10px;padding:11px 13px;background:#eef3fb;border-left:4px solid #0a3161;min-height:54px;font-size:14px;line-height:1.4;transition:opacity .3s}' +
      '#vvCallModal .tip.warn{background:#fff6e5;border-left-color:#d99a1c}#vvCallModal .tip.idle{background:#f6f8fb;border-left-color:#c9d1dd;color:#5e6876}' +
      '#vvCallModal .tip b{display:block;font-size:13px;margin-bottom:2px}' +
      '#vvCallModal .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}#vvCallModal .st{background:#f6f8fb;border-radius:8px;padding:6px 8px;text-align:center}' +
      '#vvCallModal .st .v{font-size:17px;font-weight:700;color:#0a3161;font-variant-numeric:tabular-nums}#vvCallModal .st .l{font-size:10.5px;color:#5e6876;text-transform:uppercase;letter-spacing:.4px}' +
      '#vvCallModal .st.bad .v{color:#bb133e}' +
      '#vvCallModal .modes{display:flex;gap:4px;font-size:12px}#vvCallModal .modes button{border:1px solid #c9d1dd;background:#fff;border-radius:12px;padding:3px 9px;cursor:pointer;font:inherit}' +
      '#vvCallModal .modes button.on{background:#0a3161;color:#fff;border-color:#0a3161}' +
      '#vvCallModal textarea,#vvCallModal input[type=text]{width:100%;box-sizing:border-box;border:1px solid #c9d1dd;border-radius:7px;padding:8px;font:inherit;font-size:13.5px}' +
      '#vvCallModal textarea{min-height:90px;resize:vertical}' +
      '#vvCallModal .vvc-f{display:flex;gap:8px;align-items:center;padding:11px 18px;border-top:1px solid #e3e7ee;background:#fff;flex-wrap:wrap}' +
      '#vvCallModal .btn{border:0;border-radius:7px;padding:9px 15px;font:inherit;font-size:14px;font-weight:600;cursor:pointer}' +
      '#vvCallModal .btn.red{background:#bb133e;color:#fff}#vvCallModal .btn.navy{background:#0a3161;color:#fff}#vvCallModal .btn.green{background:#1f7a3a;color:#fff}' +
      '#vvCallModal .btn.ghost{background:#fff;color:#0a3161;border:1px solid #c9d1dd}#vvCallModal .btn:disabled{opacity:.5;cursor:default}' +
      '#vvCallModal .ringbox{padding:34px 24px;text-align:center}#vvCallModal .ringbox .who{font-size:26px;font-weight:700;color:#0a3161}' +
      '#vvCallModal .ringbox .ctx{max-width:560px;margin:14px auto;text-align:left;font-size:14px;line-height:1.5;background:#f6f8fb;border-radius:10px;padding:12px 14px}' +
      '#vvCallModal .pulse{display:inline-block;width:12px;height:12px;border-radius:50%;background:#1f7a3a;margin-right:8px;animation:vvcpulse 1s infinite}' +
      '@keyframes vvcpulse{0%{opacity:1}50%{opacity:.2}100%{opacity:1}}' +
      '#vvCallModal .wait{position:absolute;right:20px;top:20px;background:#fff6e5;border:1px solid #f0d28a;border-radius:8px;padding:8px 12px;font-size:13px;display:none}' +
      '@media (max-width:760px){#vvCallModal .vvc-b{grid-template-columns:1fr}#vvCallModal .vvc-g{border-right:0;border-bottom:1px solid #e3e7ee}}';
    document.head.appendChild(css);
    var m = document.createElement('div');
    m.id = 'vvCallModal';
    m.innerHTML =
      '<div class="vvc" style="position:relative">' +
        '<div class="wait" id="vvcWait"></div>' +
        '<div id="vvcRing" style="display:none"></div>' +
        '<div id="vvcMain" style="display:flex;flex-direction:column;min-height:0;flex:1">' +
          '<div class="vvc-h"><div><div class="vvc-n" id="vvcName"></div><div class="vvc-m" id="vvcMeta"></div></div>' +
            '<div><div class="vvc-t" id="vvcTimer">00:00</div><div class="vvc-s" id="vvcStatus"></div></div></div>' +
          '<div class="vvc-b">' +
            '<div class="vvc-g" id="vvcGuide"></div>' +
            '<div class="vvc-r">' +
              '<div id="vvcLive">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px"><span style="font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#5e6876">Live coach</span>' +
                  '<span class="modes" id="vvcModes"><button data-m="quiet">Quiet</button><button data-m="balanced">Balanced</button><button data-m="practice">Practice</button></span></div>' +
                '<div class="tip idle" id="vvcTip">Tips appear here, one at a time.</div>' +
                '<div class="stats" style="margin-top:8px"><div class="st" id="vvcStShare"><div class="v">-</div><div class="l">Your talk</div></div>' +
                  '<div class="st" id="vvcStPace"><div class="v">-</div><div class="l">Words/min</div></div>' +
                  '<div class="st" id="vvcStRun"><div class="v">-</div><div class="l">Talking now</div></div>' +
                  '<div class="st" id="vvcStInt"><div class="v">0</div><div class="l">Interrupts</div></div></div>' +
              '</div>' +
              '<div id="vvcPost" style="display:none">' +
                '<div style="font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#5e6876;margin-bottom:4px">Next step</div>' +
                '<input type="text" id="vvcNext" placeholder="What happens next, who does it, and when?">' +
                '<div style="font-size:12px;color:#5e6876;margin-top:6px" id="vvcPostNote">The recording is reviewed within a couple of hours: pace, talk share, what worked and one thing to try.</div>' +
              '</div>' +
              '<div><div style="font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#5e6876;margin-bottom:4px">Notes</div>' +
                '<textarea id="vvcNotes" placeholder="Notes during the call. Saved with the call."></textarea></div>' +
            '</div>' +
          '</div>' +
          '<div class="vvc-f" id="vvcFoot">' +
            '<button class="btn red" id="vvcHangup">Hang up</button>' +
            '<button class="btn ghost" id="vvcMute">Mute</button>' +
            '<span style="flex:1"></span>' +
            '<button class="btn navy" id="vvcSave" style="display:none">Save and close</button>' +
            '<button class="btn ghost" id="vvcFollow" style="display:none">Draft follow-up</button>' +
            '<button class="btn ghost" id="vvcClose">Close</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<audio id="vvcRemoteAudio" autoplay playsinline></audio>';
    document.body.appendChild(m);
    $('vvcHangup').addEventListener('click', function () { VVCall.hangup(); });
    $('vvcMute').addEventListener('click', toggleMute);
    $('vvcSave').addEventListener('click', function () { savePending(true); });
    $('vvcFollow').addEventListener('click', draftFollowUp);
    $('vvcClose').addEventListener('click', function () {
      if (call) { VVCall.hangup(); return; }
      if (pending) { savePending(true); return; }
      hideModal();
    });
    Array.prototype.forEach.call(document.querySelectorAll('#vvcModes button'), function (b) {
      b.addEventListener('click', function () { VVCall.setCoachMode(b.dataset.m, true); });
    });
    markModes();
  }
  function showModal() { ensureModal(); $('vvCallModal').style.display = 'flex'; }
  function hideModal() { var m = $('vvCallModal'); if (m) m.style.display = 'none'; }
  function markModes() { Array.prototype.forEach.call(document.querySelectorAll('#vvcModes button'), function (b) { b.classList.toggle('on', b.dataset.m === cfg.coachMode); }); }
  function setMode(mode) { // 'call' | 'post' | 'ring'
    $('vvcRing').style.display = mode === 'ring' ? 'block' : 'none';
    $('vvcMain').style.display = mode === 'ring' ? 'none' : 'flex';
    $('vvcLive').style.display = mode === 'call' ? 'block' : 'none';
    $('vvcPost').style.display = mode === 'post' ? 'block' : 'none';
    $('vvcHangup').style.display = mode === 'call' ? '' : 'none';
    $('vvcMute').style.display = mode === 'call' ? '' : 'none';
    $('vvcSave').style.display = mode === 'post' ? '' : 'none';
    $('vvcFollow').style.display = mode === 'post' && contact && (contact.id || contact.contact_id) ? '' : 'none';
    $('vvcClose').textContent = mode === 'post' ? 'Close' : 'Close';
  }

  // ---------- guide rendering ----------
  function renderGuide(g, txt) {
    var el = $('vvcGuide'); if (!el) return;
    if (!g && !txt) { el.innerHTML = '<div style="color:#5e6876;font-size:13.5px">Preparing your conversation guide. You can start talking: open with their first name and yours, one reason that fits them, then one question.</div>'; return; }
    if (!g) { el.innerHTML = '<div class="say" style="white-space:pre-wrap;font-size:14px">' + esc(txt) + '</div>'; return; }
    var arr = function (v) { return Array.isArray(v) ? v.filter(Boolean) : []; };
    var h = '';
    if (g.purpose) h += '<div class="gsec"><h5>Purpose</h5><div style="font-size:13.5px;color:#1a1a2e">' + esc(g.purpose) + '</div></div>';
    h += '<div class="gsec"><h5>Opening</h5><div class="say">' + esc(g.opening) + '</div></div>';
    if (g.first_question) h += '<div class="gsec"><h5>Ask, then stop talking</h5><div class="say q">' + esc(g.first_question) + '</div></div>';
    if (arr(g.listen_for).length) h += '<div class="gsec"><h5>Listen for</h5><ul>' + arr(g.listen_for).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>';
    if (arr(g.responses).length) h += '<details open><summary>If they say...</summary>' + arr(g.responses).map(function (r) { return '<div class="resp"><b>' + esc(r.if) + '</b>' + esc(r.say) + '</div>'; }).join('') + '</details>';
    if (g.close) h += '<div class="gsec"><h5>Close</h5><div class="say q">' + esc(g.close) + '</div></div>';
    if (g.voicemail) h += '<details><summary>Voicemail</summary><div class="say" style="font-size:14px;margin-top:6px">' + esc(g.voicemail) + '</div></details>';
    if (arr(g.prep_notes).length || arr(g.check_first).length || arr(g.avoid).length) {
      h += '<details><summary>Private notes (not to say)</summary>' +
        (arr(g.check_first).length ? '<div class="gsec" style="margin-top:6px"><h5>Check first</h5><ul>' + arr(g.check_first).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '') +
        (arr(g.avoid).length ? '<div class="gsec"><h5>Avoid</h5><ul>' + arr(g.avoid).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '') +
        (arr(g.prep_notes).length ? '<div class="gsec"><h5>Background</h5><ul>' + arr(g.prep_notes).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '') +
        '</details>';
    }
    el.innerHTML = h;
  }

  // ---------- credentials ----------
  function loadUser() {
    // user/get is a GET with a query param. Posting to it triggers a CORS
    // preflight the endpoint does not answer, which fails the whole load.
    return fetch(EP.user + '?customer_id=' + encodeURIComponent(cfg.customerId), { method: 'GET' })
      .then(function (r) { return r.json(); })
      .then(function (u) {
        var uu = Array.isArray(u) ? u[0] : u;
        cfg.vvnumber = uu && uu.vvnumber ? uu.vvnumber : null;
        cfg.sipUser  = uu && uu.sip_username ? uu.sip_username : null;
        cfg.sipPass  = uu && uu.sip_password ? uu.sip_password : null;
        if (uu && uu.coach_mode && !cfg._modeSet) cfg.coachMode = uu.coach_mode;
        if (!cfg.sipUser || !cfg.sipPass) {
          lastError = 'No phone login on this account (sip_username / sip_password missing)';
          console.warn('VVCall: ' + lastError);
        }
        markModes();
        return uu;
      })
      .catch(function (e) { lastError = 'Could not load your phone settings'; console.warn('VVCall: user load failed', e); });
  }

  // ---------- remote audio ----------
  function ensureRemoteAudio() {
    ensureModal();
    var a = $('vvcRemoteAudio');
    if (!a) return;
    a.autoplay = true;
    var p = a.play && a.play();
    if (p && p.catch) { p.catch(function () {}); }
  }

  // ---------- telnyx ----------
  function isLive() {
    return !!(client && ready && (typeof client.connected === 'undefined' || client.connected));
  }
  function dropClient() {
    var c = client;
    client = null; ready = false;
    if (c) { try { c.disconnect(); } catch (e) {} }
  }
  function ensureClient() {
    if (isLive()) return Promise.resolve(client);
    if (connecting) return connecting;
    if (!cfg.sipUser || !cfg.sipPass) return Promise.reject(new Error(lastError || 'No phone login on this account'));
    if (!global.TelnyxWebRTC || !global.TelnyxWebRTC.TelnyxRTC) {
      return Promise.reject(new Error('Telnyx phone library did not load (check ad/script blockers)'));
    }
    dropClient();
    connecting = new Promise(function (resolve, reject) {
      var settled = false;
      function ok() { if (settled) return; settled = true; clearTimeout(t); resolve(client); statusUpdate(); }
      function fail(msg) {
        if (settled) return; settled = true; clearTimeout(t);
        lastError = msg; dropClient(); reject(new Error(msg)); statusUpdate();
      }
      var t = setTimeout(function () { fail('Phone login timed out (no response from Telnyx)'); }, READY_TIMEOUT_MS);
      try {
        var c = new global.TelnyxWebRTC.TelnyxRTC({
          login: cfg.sipUser, password: cfg.sipPass,
          ringtoneFile: null, ringbackFile: null
        });
        client = c;
        c.on('telnyx.ready', function () {
          if (client !== c) return;
          ready = true; lastError = '';
          console.log('VVCall: Telnyx logged in');
          ok();
        });
        c.on('telnyx.error', function (e) {
          if (client !== c) return;
          ready = false;
          var msg = 'Phone login failed: ' + errText(e);
          console.error('VVCall: Telnyx error', e);
          lastError = msg;
          if (!settled) fail(msg);
          else if (call) setStatus(msg, true);
          statusUpdate();
        });
        c.on('telnyx.socket.close', function () {
          if (client !== c) return;
          console.warn('VVCall: Telnyx socket closed');
          ready = false; statusUpdate();
        });
        c.on('telnyx.socket.error', function (e) {
          if (client !== c) return;
          console.warn('VVCall: Telnyx socket error', e);
          ready = false;
          if (!settled) fail('Could not reach Telnyx (network or firewall)');
          statusUpdate();
        });
        c.on('telnyx.notification', onNotification);
        var p = c.connect();
        if (p && p.catch) p.catch(function (e) { if (client === c) fail('Could not connect to Telnyx: ' + errText(e)); });
      } catch (e) {
        fail('Phone init failed: ' + errText(e));
      }
    });
    connecting.then(function () { connecting = null; }, function () { connecting = null; });
    return connecting;
  }

  function onNotification(n) {
    if (n && n.type === 'userMediaError') {
      setStatus('Microphone blocked - allow mic access for this site and try again', true);
      abortAttempt(false);
      return;
    }
    var c = n && n.call ? n.call : null;
    if (!c) return;
    if (!sameCall(c, call)) { onOtherCall(c); return; }
    var st = c.state;
    console.log('VVCall:', n.type, '| state:', st, '| cause:', c.cause, '| sip:', c.sipCode, c.sipReason || '');

    if (st === 'trying' || st === 'ringing' || st === 'early' || st === 'answering' || st === 'active') {
      reached = true;
      clearTimeout(watchdogId);
    }
    if (st === 'trying') setStatus('Dialing...');
    if ((st === 'ringing' || st === 'early') && direction === 'outbound') setStatus('Ringing...');
    if (st === 'active') {
      if (!answeredAt) { answeredAt = Date.now(); startTimer(); startLive(c); startCoach(); }
      setStatus('Connected');
    }
    if (st === 'hangup' || st === 'destroy') {
      var bad = c.cause && c.cause !== 'NORMAL_CLEARING' && c.cause !== 'USER_BUSY';
      finish(bad ? ('Call ended: ' + c.cause + (c.sipCode ? ' (SIP ' + c.sipCode + (c.sipReason ? ' ' + c.sipReason : '') + ')' : '')) : 'Call ended', bad);
    }
  }

  // ---------- incoming ----------
  function callerOf(c) {
    var o = c.options || {};
    return {
      number: o.remoteCallerNumber || o.callerNumber || c.remoteCallerNumber || '',
      name: o.remoteCallerName || o.callerName || c.remoteCallerName || '',
      to: o.destinationNumber || ''
    };
  }
  function onOtherCall(c) {
    var st = c.state;
    if (incoming && sameCall(c, incoming.call)) {
      if (st === 'hangup' || st === 'destroy') {
        var was = incoming; incoming = null; stopRing(); hideWait();
        if (!was.answered) {
          if ($('vvcRing') && $('vvcRing').style.display === 'block') { setMode('call'); hideModal(); }
          emit(cfg.onMissed, { number: was.number, name: was.name, info: was.info, declined: !!was.declined });
        }
        statusUpdate();
      }
      return;
    }
    if (c.id && ourCalls[c.id]) return;     // a late event from one of our own outgoing attempts
    var inbound = c.direction ? c.direction === 'inbound' : (!call && st === 'ringing');
    if (!inbound || (st !== 'ringing' && st !== 'new')) return;
    var who = callerOf(c);
    incoming = { call: c, number: who.number, name: who.name, to: who.to, info: null, answered: false };
    statusUpdate();
    if (!cfg.available) { incoming.declined = true; try { c.hangup(); } catch (e) {} return; }   // do not disturb: straight to forwarding
    if (call || pending) { showWait(); return; }    // already on a call: show a banner; unanswered calls forward
    showRinging();
    startRing();
    if (typeof cfg.lookupCaller === 'function' && who.number) {
      Promise.resolve(cfg.lookupCaller(who.number)).then(function (info) {
        if (!incoming || !sameCall(incoming.call, c)) return;
        incoming.info = info || null; showRinging();
      }).catch(function () {});
    }
    emit(cfg.onIncoming, { number: who.number, name: who.name });
  }
  function showWait() {
    var w = $('vvcWait'); if (!w || !incoming) return;
    w.innerHTML = '<b>' + esc(incoming.name || prettyNum(incoming.number)) + '</b> is calling. If you do not answer it goes to your phone. <button class="btn ghost" style="padding:3px 8px;font-size:12px" id="vvcWaitDecline">Send to phone</button>';
    w.style.display = 'block';
    var b = $('vvcWaitDecline'); if (b) b.onclick = function () { VVCall.decline(); };
  }
  function hideWait() { var w = $('vvcWait'); if (w) w.style.display = 'none'; }
  function showRinging() {
    if (!incoming) return;
    showModal();
    var info = incoming.info || {}, ct = info.contact || null;
    var title = ct ? ct.name : (incoming.name || 'Unknown caller');
    var sub = ct ? [ct.title, ct.company].filter(Boolean).join(' - ') : '';
    var ctx = '';
    if (ct) {
      if (ct.next_steps) ctx += '<div><b>Open next step:</b> ' + esc(String(ct.next_steps).slice(0, 320)) + '</div>';
      if (info.last_call) ctx += '<div style="margin-top:6px"><b>Last call</b> ' + esc(new Date(info.last_call.created_at).toLocaleDateString()) + (info.last_call.summary ? ': ' + esc(info.last_call.summary) : '') + '</div>';
      if (info.last_email) ctx += '<div style="margin-top:6px"><b>Last email</b> (' + esc(info.last_email.dir) + ', ' + esc(new Date(info.last_email.at).toLocaleDateString()) + '): ' + esc(info.last_email.subject || '') + '</div>';
      if (!ctx) ctx = '<div>In your contacts. No recent history recorded.</div>';
    } else {
      ctx = '<div>Not in your contacts. You can still answer; the call is logged and you can add them after.</div>';
    }
    var to = incoming.to && cfg.vvnumber && e164(incoming.to) !== e164(cfg.vvnumber) ? '<div style="font-size:12.5px;color:#9a5b00;margin-top:6px">Calling your other number ' + esc(prettyNum(incoming.to)) + '</div>' : '';
    $('vvcRing').innerHTML = '<div class="ringbox"><div style="font-size:13px;color:#1f7a3a;font-weight:600"><span class="pulse"></span>Incoming call</div>' +
      '<div class="who" style="margin-top:10px">' + esc(title) + '</div>' +
      '<div style="color:#5e6876;margin-top:4px">' + esc(sub) + (sub ? ' · ' : '') + esc(prettyNum(incoming.number)) + '</div>' + to +
      '<div class="ctx">' + ctx + '</div>' +
      '<div style="display:flex;gap:10px;justify-content:center;margin-top:6px">' +
        '<button class="btn green" id="vvcAnswer" style="min-width:140px">Answer</button>' +
        '<button class="btn ghost" id="vvcDecline" style="min-width:140px">Send to my phone</button></div>' +
      '<div style="font-size:12px;color:#5e6876;margin-top:10px">If you do not answer, the call forwards to your phone, then its voicemail.</div></div>';
    setMode('ring');
    $('vvcAnswer').onclick = function () { VVCall.answer(); };
    $('vvcDecline').onclick = function () { VVCall.decline(); };
  }
  function startRing() {
    stopRing();
    try {
      var AC = global.AudioContext || global.webkitAudioContext; if (!AC) return;
      var ctx = new AC(); var on = true;
      var beep = function () {
        if (!ring || !on) return;
        var g = ctx.createGain(); g.gain.value = 0.06; g.connect(ctx.destination);
        [440, 480].forEach(function (f) { var o = ctx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); o.stop(ctx.currentTime + 1.6); });
      };
      ring = { ctx: ctx, id: setInterval(beep, 4000), title: document.title, flash: setInterval(function () { document.title = (document.title.indexOf('Incoming') === 0 ? ring.title : 'Incoming call...'); }, 1000) };
      if (ctx.resume) ctx.resume(); beep();
      if (global.Notification && Notification.permission === 'granted' && document.hidden) {
        try { new Notification('Incoming call', { body: (incoming && (incoming.name || prettyNum(incoming.number))) || '' }); } catch (e) {}
      }
    } catch (e) { ring = null; }
  }
  function stopRing() {
    if (!ring) return;
    clearInterval(ring.id); clearInterval(ring.flash); document.title = ring.title;
    try { ring.ctx.close(); } catch (e) {}
    ring = null;
  }

  // ---------- timer ----------
  function startTimer() {
    clearInterval(timerId);
    var from = answeredAt || Date.now();
    timerId = setInterval(function () {
      var s = Math.floor((Date.now() - from) / 1000);
      var e = $('vvcTimer');
      if (e) e.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 1000);
  }

  // ---------- speech (your side only) ----------
  var words = [];   // {t, n} final recognised words from your microphone
  var QUESTION = /^(what|how|why|when|where|who|which|do you|did you|does|are you|is it|is there|can you|could you|would you|will you|have you|any )/i;
  function startListening() {
    var SR = global.SpeechRecognition || global.webkitSpeechRecognition;
    if (!SR) return;
    try {
      recog = new SR();
      recog.continuous = true; recog.interimResults = false; recog.lang = 'en-US';
      recog.onresult = function (e) {
        for (var i = e.resultIndex; i < e.results.length; i++) {
          if (!e.results[i].isFinal) continue;
          var t = String(e.results[i][0].transcript || '').trim();
          if (!t) continue;
          heard += t + ' ';
          words.push({ t: Date.now(), n: t.split(/\s+/).length });
          if (QUESTION.test(t)) live.lastQuestionAt = Date.now();
        }
      };
      recog.onerror = function (e) { if (e.error !== 'no-speech') console.warn('VVCall: speech', e.error); };
      recog.onend = function () { if (call && recog) { try { recog.start(); } catch (e) {} } };
      recog.start();
    } catch (e) { console.warn('VVCall: speech init', e); }
  }
  function stopListening() { if (recog) { var r = recog; recog = null; try { r.stop(); } catch (e) {} } }

  // ---------- live delivery measurement (both audio streams) ----------
  var live = null;
  var TH = {
    quiet:    { run: 60, pace: 999, share: 101, interrupt: false, pause: false, llm: 0 },
    balanced: { run: 45, pace: 185, share: 65, interrupt: true, pause: true, llm: 45000 },
    practice: { run: 30, pace: 170, share: 60, interrupt: true, pause: true, llm: 25000 }
  };
  function meter(stream, ctx) {
    if (!stream || !stream.getAudioTracks || !stream.getAudioTracks().length) return null;
    var src = ctx.createMediaStreamSource(stream), an = ctx.createAnalyser();
    an.fftSize = 1024; src.connect(an);
    return { an: an, buf: new Float32Array(an.fftSize), floor: 0.01, on: false, last: 0, since: 0 };
  }
  function rms(m) {
    m.an.getFloatTimeDomainData(m.buf);
    var s = 0; for (var i = 0; i < m.buf.length; i++) s += m.buf[i] * m.buf[i];
    return Math.sqrt(s / m.buf.length);
  }
  function startLive(c) {
    stopLive();
    words = [];
    live = { t0: Date.now(), you: 0, them: 0, run: 0, runStart: 0, interrupts: 0, lastQuestionAt: 0, youStoppedAt: 0, themSince: 0,
             tip: null, cool: {}, id: null, ctx: null, me: null, them_m: null, ticks: [] };
    try {
      var AC = global.AudioContext || global.webkitAudioContext;
      live.ctx = new AC();
      live.me = meter(c.localStream, live.ctx);
      live.them_m = meter(c.remoteStream, live.ctx);
    } catch (e) { console.warn('VVCall: live audio unavailable', e); }
    if (!live.me && !live.them_m) { setTip(null, 'Live measurements are not available in this browser. The recording is still reviewed after the call.', 'idle'); }
    live.id = setInterval(tickLive, 100);
  }
  function stopLive() {
    if (!live) return;
    clearInterval(live.id);
    try { if (live.ctx) live.ctx.close(); } catch (e) {}
    live = null;
  }
  function vad(m, now) {
    if (!m) return false;
    var r = rms(m);
    if (!m.on) m.floor = m.floor * 0.995 + Math.min(r, m.floor * 2) * 0.005;   // track the quiet level
    var th = Math.max(0.012, m.floor * 3.2);
    if (r > th) { if (!m.on) { m.on = true; m.since = now; } m.last = now; }
    else if (m.on && now - m.last > 350) m.on = false;   // hangover so pauses between words do not count
    return m.on;
  }
  function tickLive() {
    if (!live || !call) return;
    var now = Date.now(), dt = 0.1, mode = TH[cfg.coachMode] || TH.balanced;
    var you = vad(live.me, now), them = vad(live.them_m, now);
    if (you) live.you += dt;
    if (them) { live.them += dt; if (!live.themSince) live.themSince = now; } else live.themSince = 0;
    live.ticks.push({ t: now, you: you ? 1 : 0 });
    if (live.ticks.length > 700) live.ticks.splice(0, live.ticks.length - 700);
    // Current monologue: you keep the floor through short gaps; it ends when you stop for 1.5s or they talk for 1s.
    if (you) {
      if (!live.runStart) {
        // Starting to talk while they have been talking for over a second = interruption.
        if (them && live.themSince && now - live.themSince > 1000) {
          live.interrupts++;
          if (mode.interrupt) nudge('interrupt', 'Let them finish', 'You started while they were mid-sentence.', 'warn', 60000);
        }
        // Resuming fast after your own question = not waiting for the answer.
        if (mode.pause && live.lastQuestionAt && live.youStoppedAt && live.youStoppedAt - live.lastQuestionAt < 4000 && now - live.youStoppedAt < 1200 && !live.heardThemSince) {
          nudge('pause', 'Pause here', 'You asked a question. Give them time to answer.', 'warn', 45000);
        }
        live.runStart = now; live.heardThemSince = false;
      }
      live.run = (now - live.runStart) / 1000;
    } else if (live.runStart && now - (live.me ? live.me.last : now) > 1500) {
      live.youStoppedAt = live.me ? live.me.last : now; live.runStart = 0; live.run = 0;
    }
    if (them && live.themSince && now - live.themSince > 1000) { if (live.runStart) { live.runStart = 0; live.run = 0; } live.heardThemSince = true; }
    var total = live.you + live.them, share = total > 5 ? Math.round(100 * live.you / total) : null;
    // Pace: your recognised words in the last 60s over your talking time in the last 60s.
    var since = now - 60000, n = 0, talk = 0;
    for (var i = words.length - 1; i >= 0 && words[i].t >= since; i--) n += words[i].n;
    for (var j = live.ticks.length - 1; j >= 0 && live.ticks[j].t >= since; j--) talk += live.ticks[j].you * 0.1;
    var pace = talk > 8 && n >= 20 ? Math.round(n / (talk / 60)) : null;
    if (live.run >= mode.run) nudge('run', 'Ask a question', 'You have been talking ' + Math.round(live.run) + ' seconds. Land the point and hand it to them.', 'warn', 40000);
    if (pace && pace > mode.pace && n >= 40) nudge('pace', 'Slow down a little', 'About ' + pace + ' words a minute. Aim for 130 to 165.', 'warn', 60000);
    if (share !== null && share > mode.share && now - live.t0 > 120000) nudge('share', 'Listen more', 'You have had ' + share + '% of the airtime. Ask, then let them talk.', 'warn', 120000);
    if (now % 1000 < 100) paintStats(share, pace);
    if (live.tip && now > live.tip.until) clearTip();
  }
  function paintStats(share, pace) {
    var set = function (id, v, bad) { var e = $(id); if (!e) return; e.querySelector('.v').textContent = v; e.classList.toggle('bad', !!bad); };
    set('vvcStShare', share === null ? '-' : share + '%', share !== null && share > 65);
    set('vvcStPace', pace === null ? '-' : pace, pace !== null && pace > 185);
    set('vvcStRun', live && live.run ? Math.round(live.run) + 's' : '-', live && live.run > 45);
    set('vvcStInt', live ? live.interrupts : 0, live && live.interrupts > 3);
  }
  function nudge(kind, title, text, cls, cooldown) {
    if (!live) return;
    var now = Date.now();
    if (live.cool[kind] && now - live.cool[kind] < cooldown) return;
    live.cool[kind] = now;
    setTip(title, text, cls || '', 20000);
  }
  function setTip(title, text, cls, ttl) {
    var e = $('vvcTip'); if (!e) return;
    e.className = 'tip ' + (cls || '');
    e.innerHTML = (title ? '<b>' + esc(title) + '</b>' : '') + esc(text);
    if (live) live.tip = { until: Date.now() + (ttl || 20000) };
  }
  function clearTip() { var e = $('vvcTip'); if (e) { e.className = 'tip idle'; e.textContent = 'Going well. Tips appear here when useful.'; } if (live) live.tip = null; }

  // ---------- AI coach (conversation advice) ----------
  var lastCoachLen = 0;
  function startCoach() {
    clearInterval(coachId);
    var ms = (TH[cfg.coachMode] || TH.balanced).llm;
    if (!ms) return;
    lastCoachLen = 0;
    coachId = setInterval(askCoach, ms);
  }
  function askCoach() {
    if (!call || heard.length - lastCoachLen < 60) return;   // only when something new was said
    lastCoachLen = heard.length;
    fetch(EP.coach, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_id: cfg.customerId, contact: contact, script: script, guide: guide, objective: objective, heard: heard.slice(-4000), mode: cfg.coachMode,
        elapsed_seconds: answeredAt ? Math.floor((Date.now() - answeredAt) / 1000) : 0 })
    }).then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !call) return;
        var text = d.nudge || d.say || d.flag || '';
        if (!text) return;
        if (live && live.tip && Date.now() < live.tip.until) return;   // never stack on a live delivery tip
        setTip(d.flag ? 'Heads up' : 'Try this', text + (d.say && d.nudge ? ' "' + d.say + '"' : ''), d.flag ? 'warn' : '', 25000);
      })
      .catch(function (e) { console.warn('VVCall: coach (ignored)', e); });
  }

  // ---------- mute ----------
  var muted = false;
  function toggleMute() {
    if (!call) return;
    muted = !muted;
    try { if (muted) call.muteAudio(); else call.unmuteAudio(); } catch (e) {}
    $('vvcMute').textContent = muted ? 'Unmute' : 'Mute';
  }

  // ---------- logging ----------
  function sendLog(p, useBeacon) {
    if (!p || !p.contact) return Promise.resolve();
    var notes = ($('vvcNotes') ? $('vvcNotes').value : '') || '';
    var next = ($('vvcNext') ? $('vvcNext').value : '') || '';
    if (next) notes = (notes ? notes + '\n\n' : '') + 'Next step: ' + next;
    var body = JSON.stringify({
      customer_id: cfg.customerId,
      contact_id: p.contact.id || p.contact.contact_id || null,
      person_called: p.contact.name || '',
      number_called: p.contact.phone_number || '',
      duration_seconds: p.dur,
      notes: notes,
      transcript: p.heard,
      script: p.script,
      session_id: p.sessionId, leg_id: p.legId, call_control_id: p.ccId,
      direction: p.direction, from_number: p.fromNumber || null,
      objective: p.objective || null, guide: p.guide || null
    });
    if (useBeacon && navigator.sendBeacon) {
      try { navigator.sendBeacon(EP.log, new Blob([body], { type: 'text/plain' })); return Promise.resolve(); } catch (e) {}
    }
    return fetch(EP.log, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true })
      .then(function (r) { console.log('VVCall: log status ' + r.status); emit(cfg.onEnd, p.contact, p.dur); })
      .catch(function (e) { console.warn('VVCall: log failed', e); });
  }
  function savePending(close) {
    clearTimeout(autoSaveId);
    var p = pending; pending = null;
    var done = sendLog(p, false);
    if (close) hideModal();
    if (incoming && !incoming.answered) { hideWait(); showRinging(); startRing(); }
    return done;
  }
  global.addEventListener && global.addEventListener('pagehide', function () { if (pending) { var p = pending; pending = null; sendLog(p, true); } });

  function draftFollowUp() {
    var c = contact || (pending && pending.contact);
    if (!c) return;
    if (typeof cfg.onFollowUp === 'function') { emit(cfg.onFollowUp, c, { notes: $('vvcNotes').value, next: $('vvcNext').value }); return; }
    var b = $('vvcFollow'); b.disabled = true; b.textContent = 'Writing draft...';
    var instr = 'Follow-up after a phone call just now. What was discussed and agreed, from the caller notes: ' + ($('vvcNotes').value || '(no notes)') + (($('vvcNext').value) ? ' Next step: ' + $('vvcNext').value : '') + '. Keep it short and specific to the call.';
    fetch(EP.draft, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customer_id: cfg.customerId, contact_ids: [c.id || c.contact_id], instructions: instr, draft_only: true }) })
      .then(function (r) { return r.json(); })
      .then(function (d) { b.textContent = d && d.drafts && d.drafts.length ? 'Draft saved in Messages' : 'No draft created'; })
      .catch(function () { b.disabled = false; b.textContent = 'Draft follow-up'; });
  }

  function clearTimers() {
    clearInterval(timerId); clearInterval(coachId); clearTimeout(watchdogId);
  }

  // Ends a call that did reach Telnyx (or was answered): keep the panel open for notes, then log.
  function finish(statusText, isError) {
    var c = call;
    clearTimers();
    stopListening();
    stopLive();
    var wasReached = reached;
    call = null;
    var start = answeredAt || dialAt;
    var dur = start ? Math.max(1, Math.floor((Date.now() - start) / 1000)) : 0;
    var ids = (c && c.telnyxIDs) ? c.telnyxIDs : {};
    dialAt = null; answeredAt = null; muted = false;
    setStatus(statusText || 'Call ended', !!isError);
    statusUpdate();
    if (!wasReached || !contact) { logged = true; return; }   // never reached Telnyx: not a call
    pending = { contact: contact, dur: dur, heard: heard, script: script, guide: guide, objective: objective, direction: direction, fromNumber: fromNumber,
                sessionId: ids.telnyxSessionId || null, legId: ids.telnyxLegId || null, ccId: ids.telnyxCallControlId || null };
    logged = true;
    setMode('post');
    var note = $('vvcPostNote');
    if (note) note.textContent = dur < 20 ? 'Short call: add a note if it went to voicemail or a gatekeeper.' : 'The recording is reviewed within a couple of hours: pace, talk share, what worked and one thing to try.';
    clearTimeout(autoSaveId);
    autoSaveId = setTimeout(function () { if (pending) savePending(false); }, AUTOSAVE_MS);
    if (incoming && !incoming.answered) { showWait(); }
  }

  // Kills an attempt that never reached Telnyx. Leaves the modal open with the reason.
  function abortAttempt(dropConnection) {
    var c = call;
    clearTimers();
    stopListening();
    stopLive();
    call = null; dialAt = null; answeredAt = null; logged = true;
    if (c) { try { c.hangup(); } catch (e) {} }
    if (dropConnection) dropClient();
    statusUpdate();
  }

  function placeCall(my) {
    if (my !== session) return;
    attempt++;
    reached = false; logged = false; answeredAt = null;
    setStatus(attempt > 1 ? 'Reconnected - calling again...' : 'Calling...');
    try {
      dialAt = Date.now();
      ensureRemoteAudio();
      call = client.newCall({
        destinationNumber: dialDest,
        callerNumber: dialFrom,
        audio: true,
        video: false,
        remoteElement: 'vvcRemoteAudio'
      });
      if (call && call.id) ourCalls[call.id] = 1;
      statusUpdate();
      startListening();
    } catch (e) {
      console.error('VVCall: dial failed', e);
      abortAttempt(true);
      setStatus('Call failed: ' + errText(e), true);
      return;
    }
    clearTimeout(watchdogId);
    watchdogId = setTimeout(function () {
      if (!call || reached) return;
      console.warn('VVCall: call never reached Telnyx after ' + REACH_TIMEOUT_MS + 'ms (attempt ' + attempt + ')');
      abortAttempt(true);
      if (attempt < 2) {
        setStatus('Phone connection was stale - reconnecting...');
        ensureClient().then(function () { placeCall(my); }, function (e) {
          if (my === session) setStatus('Call did not go out: ' + errText(e), true);
        });
      } else {
        setStatus('Call did not go out - Telnyx never received it. ' + (lastError ? lastError : 'Check your internet connection and try again.'), true);
      }
    }, REACH_TIMEOUT_MS);
  }

  function fetchGuide(c, opts) {
    opts = opts || {};
    return fetch(EP.script, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_id: cfg.customerId, phone_number: c.phone_number, contact_id: c.id || c.contact_id || null, contact: c,
        objective: opts.objective || null, instruction: opts.instruction || null, revise: opts.revise || null, previous: opts.previous || null })
    }).then(function (r) { return r.json(); })
      .then(function (d) {
        var s = d && (d.script || d.text || d.output);
        if (s && typeof s === 'object') s = s.script || s.text || JSON.stringify(s);
        return { script: String(s || '').trim(), guide: d && d.guide && typeof d.guide === 'object' ? d.guide : null };
      });
  }

  function beginCallUi(c) {
    showModal(); setMode('call');
    $('vvcName').textContent = c.name || prettyNum(c.phone_number) || '(no name)';
    $('vvcMeta').textContent = [c.title, c.company].filter(Boolean).join(' - ') || (direction === 'inbound' ? 'Incoming call' : ' ');
    $('vvcTimer').textContent = '00:00';
    $('vvcNotes').value = ''; $('vvcNext').value = '';
    $('vvcMute').textContent = 'Mute';
    var f = $('vvcFollow'); if (f) { f.disabled = false; f.textContent = 'Draft follow-up'; }
    clearTip(); paintStats(null, null);
    hideWait();
  }

  // ---------- public ----------
  var VVCall = {
    init: function (opts) {
      opts = opts || {};
      cfg.customerId = opts.customerId || null;
      ['onEnd', 'lookupCaller', 'onIncoming', 'onMissed', 'onStatus', 'onCoachMode', 'onFollowUp'].forEach(function (k) { if (opts[k]) cfg[k] = opts[k]; });
      if (opts.coachMode) { cfg.coachMode = opts.coachMode; cfg._modeSet = true; }
      if (opts.receiveCalls === false) cfg.receiveCalls = false;
      ensureModal();
      // Stay signed in so incoming calls can ring: reconnect every minute if the socket dropped
      // (laptop sleep, Wi-Fi change). Outgoing dials re-check the connection anyway.
      clearInterval(keepAliveId);
      if (cfg.receiveCalls) keepAliveId = setInterval(function () {
        if (!isLive() && !connecting && cfg.sipUser && !call) ensureClient().catch(function () {});
      }, 60000);
      return loadUser().then(function () {
        return ensureClient().catch(function (e) { console.warn('VVCall: warm-up login failed -', errText(e)); return null; });
      }).then(function () { statusUpdate(); });
    },

    // Fetch the conversation guide without calling. Resolves { guide, script }.
    prepare: function (c, opts) { if (!c) return Promise.reject(new Error('no contact')); return fetchGuide(c, opts); },

    dial: function (c, opts) {
      opts = opts || {};
      if (!c) { console.warn('VVCall: no contact'); return; }
      if (call) { setStatus('A call is already in progress'); showModal(); return; }
      if (pending) savePending(false);
      var my = ++session;
      contact = c; heard = ''; logged = false; reached = false; direction = 'outbound'; fromNumber = '';
      script = opts.script || ''; guide = opts.guide || null; objective = opts.objective || (guide && guide.objective) || '';
      dialAt = null; answeredAt = null; attempt = 0;
      beginCallUi(c);
      renderGuide(guide, script);
      setStatus('Connecting phone...');

      dialDest = e164(c.phone_number);
      if (!dialDest) { setStatus('No valid phone number on this contact', true); return; }

      // The guide never blocks the call: if none was prepared, fetch it while dialing.
      if (!guide && !script) {
        fetchGuide(c, { objective: objective }).then(function (r) {
          if (my !== session) return;
          guide = r.guide; script = r.script || String(c.script || '').trim() || 'Open with their first name and yours, one reason that fits them, then one question. Then stop talking.';
          objective = objective || (guide && guide.objective) || '';
          renderGuide(guide, script);
        }).catch(function () { if (my === session) { script = 'Open with their first name and yours, one reason that fits them, then one question. Then stop talking.'; renderGuide(null, script); } });
      }

      (cfg.sipUser ? Promise.resolve() : loadUser())
        .then(ensureClient)
        .then(function () { return null; }, function (e) { return e; })
        .then(function (phoneErr) {
          if (my !== session) return;         // hung up or redialled meanwhile
          if (phoneErr) { setStatus('Phone system not connected: ' + errText(phoneErr), true); return; }
          dialFrom = e164(cfg.vvnumber);
          if (!dialFrom) { setStatus('No caller number set in Settings', true); return; }
          placeCall(my);
        });
    },

    answer: function () {
      if (!incoming || call) return;
      var inc = incoming; inc.answered = true;
      stopRing();
      if (pending) savePending(false);
      var ct = inc.info && inc.info.contact;
      contact = ct ? { id: ct.id, name: ct.name, title: ct.title, company: ct.company, phone_number: ct.phone_number || inc.number, email: ct.email }
                   : { name: inc.name || prettyNum(inc.number), phone_number: inc.number };
      direction = 'inbound'; fromNumber = inc.number; heard = ''; script = ''; guide = null; objective = 'Incoming call';
      reached = true; logged = false; answeredAt = null; dialAt = Date.now();
      call = inc.call; incoming = null; session++;
      beginCallUi(contact);
      renderGuide(null, ct && ct.next_steps ? 'Open next step with them:\n' + ct.next_steps : 'Incoming call. Find out why they called before anything else: "Thanks for calling back. What is on your mind?"');
      setStatus('Answering...');
      ensureRemoteAudio();
      try {
        if (call.options) call.options.remoteElement = 'vvcRemoteAudio';
        call.answer({ video: false });
      } catch (e) { setStatus('Could not answer: ' + errText(e), true); }
      startListening();
      statusUpdate();
    },

    decline: function () {
      if (!incoming) return;
      var inc = incoming; inc.declined = true;
      stopRing(); hideWait();
      try { inc.call.hangup(); } catch (e) {}
      if (!call && !pending) hideModal();
    },

    hangup: function () {
      session++;
      var c = call;
      if (c) { try { c.hangup(); } catch (e) {} }
      if (c) finish('Call ended', false);
      else { clearTimers(); stopListening(); stopLive(); if (!pending) hideModal(); }
    },

    setCoachMode: function (m, fromUi) {
      if (!TH[m]) return;
      cfg.coachMode = m; cfg._modeSet = true; markModes();
      if (call) startCoach();
      if (fromUi) emit(cfg.onCoachMode, m);
    },
    setAvailable: function (on) { cfg.available = !!on; statusUpdate(); },
    requestNotifications: function () { try { if (global.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) {} },
    reconnect: function () { dropClient(); return ensureClient(); },
    close: function () { if (pending) savePending(true); else hideModal(); },
    isReady: function () { return isLive(); },
    lastError: function () { return lastError; },
    state: function () { return { ready: isLive(), inCall: !!call, ringing: !!incoming, pending: !!pending, number: cfg.vvnumber || null, coachMode: cfg.coachMode, available: cfg.available }; },
    endpoints: EP
  };

  global.VVCall = VVCall;

  // Gold path (contextual Gold explanations, upgrade prompts). Loaded once, fails open.
  try {
    if (!global.VVGold && !document.querySelector('script[src*="gold-path.js"]')) {
      var gp = document.createElement('script'); gp.src = '/gold-path.js?v=1'; gp.defer = true;
      (document.head || document.documentElement).appendChild(gp);
    }
  } catch (e) {}
})(window);
