import {
  getUser, login, signup, logout, requestPasswordRecovery, handleAuthCallback,
  updateUser, getSettings, oauthLogin, refreshSession, AuthError, MissingIdentityError,
} from '@netlify/identity';

const $ = s => document.querySelector(s);
const S = { chats: [], cur: null, user: null, admin: false, cfg: { prompt: '', banner: '', paused: false }, img: null, mode: 'chat', busy: false, ctl: null, filter: '', signup: false };
const saveT = {};
const vis = (s, on) => { const e = $(s); if (s === '#chat') e.style.display = on ? 'flex' : 'none'; else e.classList.toggle('hide', !on); };
const svgUrl = s => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s);
const newId = () => 'c' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2));
$('#yr').textContent = new Date().getFullYear();

// ---------- API ----------
async function api(path, opts = {}, retry = true) {
  try { await refreshSession(); } catch (e) {}
  const res = await fetch(path, {
    credentials: 'same-origin', ...opts,
    headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401 && retry) {
    try { await refreshSession(); } catch (e) {}
    return api(path, opts, false);
  }
  return res;
}
async function apiJson(path, opts) {
  const r = await api(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || 'error'), { status: r.status, code: data.error });
  return data;
}

// ---------- Auth UI ----------
const gerr = t => { $('#gerr').textContent = t || ''; if (t) $('#gok').textContent = ''; };
const gok = t => { $('#gok').textContent = t || ''; if (t) $('#gerr').textContent = ''; };

function setTab(up) {
  S.signup = up;
  $('#tIn').classList.toggle('on', !up); $('#tUp').classList.toggle('on', up);
  $('#tIn').setAttribute('aria-selected', String(!up)); $('#tUp').setAttribute('aria-selected', String(up));
  $('#aName').classList.toggle('hide', !up);
  $('#aPass').autocomplete = up ? 'new-password' : 'current-password';
  $('#bAuth').textContent = up ? 'Create account' : 'Sign in';
  $('#bForgot').classList.toggle('hide', up);
  gerr(''); gok('');
}
$('#tIn').onclick = () => setTab(false);
$('#tUp').onclick = () => setTab(true);

function authMessage(e) {
  if (e instanceof MissingIdentityError) return 'Sign-in is not available right now. Please try again later.';
  if (e instanceof AuthError) {
    const m = (e.message || '').toLowerCase();
    if (m.includes('not confirmed')) return 'Please confirm your email first — check your inbox for the confirmation link.';
    if (e.status === 401 || e.status === 400 && m.includes('invalid')) return 'Invalid email or password.';
    if (e.status === 403) return 'New sign-ups are closed right now.';
    if (e.status === 422) return e.message || 'Please check your email and password (at least 6 characters).';
    if (e.status === 429) return 'Too many attempts. Please wait a few minutes and try again.';
    return e.message || 'Something went wrong. Please try again.';
  }
  return 'Something went wrong. Please try again.';
}

$('#fAuth').onsubmit = async ev => {
  ev.preventDefault();
  const email = $('#aEmail').value.trim(), pass = $('#aPass').value, name = $('#aName').value.trim();
  if (!email || !pass) return gerr('Please enter your email and password.');
  if (pass.length < 6) return gerr('Your password must have at least 6 characters.');
  $('#bAuth').disabled = true; gerr(''); gok('');
  try {
    if (S.signup) {
      const u = await signup(email, pass, name ? { full_name: name } : {});
      if (u && u.emailVerified) await enter();
      else { gok('Almost there! We sent a confirmation link to ' + email + '. Open it to activate your account.'); setTab(false); $('#aEmail').value = email; }
    } else {
      await login(email, pass);
      await enter();
    }
  } catch (e) { gerr(authMessage(e)); }
  $('#bAuth').disabled = false;
};

$('#bForgot').onclick = async () => {
  const email = $('#aEmail').value.trim();
  if (!email) { gerr('Type your email above, then tap “Forgot your password?” again.'); $('#aEmail').focus(); return; }
  try { await requestPasswordRecovery(email); gok('If an account exists for ' + email + ', a reset link is on its way.'); }
  catch (e) { gerr(e instanceof AuthError && e.status === 429 ? 'A reset email was sent recently. Please check your inbox or try again in a few minutes.' : authMessage(e)); }
};

$('#bGoogle').onclick = () => { try { oauthLogin('google'); } catch (e) { gerr(authMessage(e)); } };

$('#fReset').onsubmit = async ev => {
  ev.preventDefault();
  const p = $('#rPass').value;
  if (p.length < 6) return gerr('Your password must have at least 6 characters.');
  try { await updateUser({ password: p }); vis('#fReset', false); await enter(); }
  catch (e) { gerr(authMessage(e)); }
};

$('#bOut').onclick = async () => {
  try { await logout(); } catch (e) {}
  location.href = '/';
};

// ---------- Startup ----------
async function init() {
  let cb = null;
  try { cb = await handleAuthCallback(); }
  catch (e) { gerr('That link is invalid or has expired. Please try again.'); }
  if (cb && cb.type === 'recovery') {
    vis('#authLoading', false); vis('#fReset', true); $('#rPass').focus(); return;
  }
  if (cb && cb.type === 'confirmation') gok('Email confirmed — welcome to Tilor IA!');

  let u = null;
  try { u = await getUser(); } catch (e) {}
  if (u) { try { await enter(); return; } catch (e) {} }

  vis('#authLoading', false); vis('#authBox', true);
  try { const st = await getSettings(); if (st && st.providers && st.providers.google) vis('#bGoogle', true); if (st && st.disableSignup) vis('#tUp', false); } catch (e) {}
}

async function enter() {
  let me;
  try { me = await apiJson('/api/me'); }
  catch (e) { gerr('Could not sign in. Please try again.'); vis('#authLoading', false); vis('#authBox', true); throw e; }
  S.user = me.user; S.admin = !!me.admin; Object.assign(S.cfg, me.config || {});
  try { S.chats = (await apiJson('/api/chats')).map(c => ({ ...c, m: Array.isArray(c.m) ? c.m : [] })); } catch (e) { S.chats = []; }
  vis('#gate', false); vis('#chat', true); vis('#side', true); vis('#bOut', true); $('#menu').classList.remove('hide');
  if (S.admin) { vis('#adm', true); vis('#bAdmin', true); }
  applyCfg(); newChat();
}

function applyCfg() { const b = $('#banner'); b.style.display = S.cfg.banner ? 'block' : 'none'; b.textContent = S.cfg.banner || ''; }

// ---------- Chats ----------
function newChat() {
  const e = S.chats.find(c => !c.m.length);
  if (e) S.cur = e; else { S.cur = { id: newId(), title: 'New chat', ts: Date.now(), m: [] }; S.chats.unshift(S.cur); }
  openChat(S.cur);
}
function openChat(c) { S.cur = c; vis('#admin', false); vis('#chat', true); $('#side').classList.remove('open'); renderAll(); renderHist(); $('#inp').focus(); }
function renderHist() {
  const box = $('#hist'); box.innerHTML = ''; const f = S.filter.toLowerCase();
  S.chats.filter(c => c.m.length && (!f || c.title.toLowerCase().includes(f))).forEach(c => {
    const r = document.createElement('div'); r.className = 'h' + (c === S.cur ? ' cur' : '');
    const s = document.createElement('span'); s.textContent = c.title; s.onclick = () => openChat(c);
    const x = document.createElement('button'); x.textContent = '🗑'; x.title = 'Delete chat'; x.setAttribute('aria-label', 'Delete chat'); x.onclick = () => delChat(c);
    r.append(s, x); box.appendChild(r);
  });
  if (!box.children.length) { const p = document.createElement('div'); p.className = 'mut'; p.style.padding = '8px'; p.textContent = f ? 'No matches.' : 'Your chats will appear here.'; box.appendChild(p); }
}
async function delChat(c) {
  if (!confirm('Delete this chat?')) return;
  clearTimeout(saveT[c.id]);
  try { await api('/api/chats/' + encodeURIComponent(c.id), { method: 'DELETE' }); } catch (e) {}
  S.chats = S.chats.filter(x => x !== c); if (S.cur === c) newChat(); else renderHist();
}
$('#bClear').onclick = async () => {
  if (!S.chats.some(c => c.m.length) || !confirm('Delete ALL your chats? This cannot be undone.')) return;
  Object.values(saveT).forEach(clearTimeout);
  try { await api('/api/chats', { method: 'DELETE' }); } catch (e) {}
  S.chats = []; newChat();
};
$('#q').oninput = e => { S.filter = e.target.value; renderHist(); };
$('#menu').onclick = () => $('#side').classList.toggle('open');

function downloadSvg(svg) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  const a = document.createElement('a'); a.href = url; a.download = 'tilor-illustration.svg';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function bubble(m) {
  const d = document.createElement('div'); d.className = 'm ' + (m.r === 'user' ? 'u' : 'a');
  const src = m.svg ? svgUrl(m.svg) : (m.img || m.th);
  if (src) { const i = document.createElement('img'); i.src = src; i.alt = m.svg ? 'Generated illustration' : 'Uploaded photo'; d.appendChild(i); }
  const t = document.createElement('div'); t.className = 'tx'; t.textContent = m.t; d.appendChild(t);
  if (m.svg) { const b = document.createElement('button'); b.className = 'dl'; b.textContent = '⬇ Download SVG'; b.onclick = () => downloadSvg(m.svg); d.appendChild(b); }
  m.el = d; return d;
}
function renderAll() {
  const box = $('#msgs'); box.innerHTML = '';
  if (!S.cur.m.length) { box.innerHTML = '<div class="empty"><h2>How can I help you today?</h2><div>Ask a question, add a photo 📷, or tap 🎨 to create an illustration</div></div>'; return; }
  S.cur.m.forEach(m => box.appendChild(bubble(m))); box.scrollTop = box.scrollHeight;
}
function setTxt(m, t) { m.t = t; const e = m.el && m.el.querySelector('.tx'); if (e) e.textContent = t; const b = $('#msgs'); if (b.scrollHeight - b.scrollTop - b.clientHeight < 160) b.scrollTop = b.scrollHeight; }
function persist(c) {
  clearTimeout(saveT[c.id]); saveT[c.id] = setTimeout(async () => {
    const pack = lite => c.m.map(m => ({ r: m.r, t: m.t, th: lite ? undefined : m.th, svg: lite ? undefined : m.svg }));
    let messages = pack(false); if (JSON.stringify(messages).length > 1_400_000) messages = pack(true);
    try { await api('/api/chats/' + encodeURIComponent(c.id), { method: 'PUT', body: JSON.stringify({ title: c.title, messages }) }); } catch (e) {}
  }, 500);
}

// ---------- Photos & modes ----------
function imgFrom(file, max, q) {
  return new Promise((res, rej) => {
    const r = new FileReader(); r.onerror = rej; r.onload = () => {
      const im = new Image(); im.onerror = rej; im.onload = () => {
        const k = Math.min(1, max / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
        const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(im, 0, 0, c.width, c.height); res(c.toDataURL('image/jpeg', q));
      }; im.src = r.result;
    }; r.readAsDataURL(file);
  });
}
$('#bImg').onclick = () => $('#file').click();
$('#file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { S.img = { full: await imgFrom(f, 1280, .85), th: await imgFrom(f, 320, .7) }; $('#pimg').src = S.img.th; $('#prev').style.display = 'block'; setMode('chat'); }
  catch (x) { alert('Could not read that photo.'); }
};
$('#bX').onclick = () => { S.img = null; $('#prev').style.display = 'none'; };
function setMode(m) {
  S.mode = m; $('#bMode').classList.toggle('on', m === 'img');
  $('#inp').placeholder = m === 'img' ? 'Describe the illustration you want…' : 'Message Tilor IA…';
  $('#note').textContent = m === 'img' ? 'Illustration mode: creates detailed vector artwork (SVG), not photographs.' : '';
  if (m === 'img') $('#bX').onclick();
}
$('#bMode').onclick = () => setMode(S.mode === 'img' ? 'chat' : 'img');
$('#inp').addEventListener('input', e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(140, e.target.scrollHeight) + 'px'; });
$('#inp').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
$('#bSend').onclick = () => S.busy ? (S.ctl && S.ctl.abort()) : send();

function failText(code, status) {
  if (code === 'paused') return 'Tilor IA is paused right now. Please try again later.';
  if (code === 'rate_limited' || status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status === 401) return 'Your session has expired. Please sign in again.';
  return 'Sorry, something went wrong. Please try again.';
}

// Streams the assistant's reply; calls onText with the full text so far.
async function streamAI(payload, signal, onText) {
  const res = await api('/api/chat', { method: 'POST', body: JSON.stringify(payload), signal });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw { code: d.error, status: res.status }; }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', text = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const ln = buf.slice(0, i); buf = buf.slice(i + 1); if (!ln.trim()) continue;
      const ev = JSON.parse(ln);
      if (ev.d) { text += ev.d; onText(text); }
      if (ev.error) throw { code: ev.error, partial: text };
    }
  }
  return text;
}

async function send() {
  if (S.busy) return; const text = $('#inp').value.trim(); if (!text && !S.img) return;
  const c = S.cur, mode = S.mode, im = S.img;
  const um = { r: 'user', t: text || 'What is in this photo?' }; if (im) { um.img = im.full; um.th = im.th; }
  const rm = { r: 'assistant', t: mode === 'img' ? 'Creating your illustration… this can take a minute ✨' : '…' };
  $('#inp').value = ''; $('#inp').style.height = 'auto'; S.img = null; $('#prev').style.display = 'none';
  if (S.cfg.paused && !S.admin) { rm.t = failText('paused'); c.m.push(um, rm); renderAll(); return; }
  if (!c.m.length) { c.title = um.t.slice(0, 48); c.ts = Date.now(); }
  c.m.push(um, rm); renderAll(); renderHist();
  S.busy = true; S.ctl = new AbortController(); $('#bSend').textContent = 'Stop';
  try {
    if (mode === 'img') {
      const out = await streamAI({ mode: 'img', messages: [{ role: 'user', content: um.t }] }, S.ctl.signal, () => {});
      const mt = out.match(/<svg[\s\S]*<\/svg>/i);
      if (!mt) throw { code: 'bad' };
      rm.svg = mt[0].replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '');
      rm.t = 'Here is your illustration ✨';
      if (c === S.cur) renderAll();
    } else {
      const hist = c.m.slice(-21, -1).map(x => ({ role: x.r === 'user' ? 'user' : 'assistant', content: x.svg ? '(illustration)' : x.t }));
      const r = await streamAI({ mode: 'chat', messages: hist, image: im ? im.full : undefined }, S.ctl.signal, t => setTxt(rm, t));
      setTxt(rm, r || 'Sorry, I could not answer that. Please try again.');
    }
  } catch (e) {
    if (S.ctl.signal.aborted) setTxt(rm, rm.t === '…' || rm.t.startsWith('Creating') ? 'Stopped.' : rm.t);
    else if (e && e.code === 'bad') setTxt(rm, 'I could not draw that one. Try describing it a little differently.');
    else if (e && e.partial) setTxt(rm, e.partial + '\n\n⚠️ ' + failText(e.code));
    else setTxt(rm, failText(e && e.code, e && e.status));
  }
  delete um.img;
  S.busy = false; S.ctl = null; $('#bSend').textContent = 'Send'; c.ts = Date.now(); persist(c); renderHist();
}

// ---------- Admin ----------
$('#bAdmin').onclick = async () => {
  vis('#chat', false); vis('#admin', true); $('#side').classList.remove('open');
  try { Object.assign(S.cfg, await apiJson('/api/admin/settings')); } catch (e) {}
  $('#cPrompt').value = S.cfg.prompt || ''; $('#cBanner').value = S.cfg.banner || ''; $('#cOff').checked = !!S.cfg.paused;
  const box = $('#users'); box.textContent = 'Loading…';
  try {
    const list = await apiJson('/api/admin/users');
    if (!list.length) { box.textContent = 'No users yet.'; return; }
    box.innerHTML = '';
    list.forEach(u => {
      const r = document.createElement('div'); r.className = 'u-row';
      const a = document.createElement('span'); a.textContent = u.name && u.name !== u.email ? `${u.name} (${u.email})` : (u.email || 'User');
      const b = document.createElement('span'); b.className = 'mut'; b.textContent = (u.visits || 0) + ' visits';
      r.append(a, b); box.appendChild(r);
    });
  } catch (e) { box.textContent = 'Could not load users.'; }
};
$('#bBack').onclick = () => { vis('#admin', false); vis('#chat', true); };
$('#bNew').onclick = newChat;
$('#bSave').onclick = async () => {
  const cfg = { prompt: $('#cPrompt').value, banner: $('#cBanner').value, paused: $('#cOff').checked };
  try { Object.assign(S.cfg, await apiJson('/api/admin/settings', { method: 'PUT', body: JSON.stringify(cfg) })); applyCfg(); $('#sOk').textContent = 'Saved ✓'; }
  catch (e) { $('#sOk').textContent = 'Could not save.'; }
  setTimeout(() => $('#sOk').textContent = '', 2500);
};

// ---------- Cookie notice ----------
(function () {
  let seen = false; try { seen = !!localStorage.getItem('tilor-cookies'); } catch (e) {}
  if (seen) return; const b = $('#ck'); b.style.display = 'block';
  const done = v => { try { localStorage.setItem('tilor-cookies', v); } catch (e) {} b.style.display = 'none'; };
  $('#ckY').onclick = () => done('all'); $('#ckN').onclick = () => done('essential');
})();

init();
