const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const srv = http.createServer(app);
const io = new Server(srv);
app.use(express.json({ limit: '45mb' }));
app.use(express.static('public'));

const hosts = {}, starts = {}, transcripts = {}, sessions = {};
const scheduledReminders = [];
const agentState = {};
const pendingJoinRequests = new Map();

// ---- Site Wise IST Time Slots (24-hr HH:MM) ----
const SITE_TIME_SLOTS = {
  arc: { start: '10:00', end: '11:00' },
  vrc: { start: '11:00', end: '12:00' }
};

function getISTMinutesNow() {
  const hhmm = new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function checkSiteTimeSlot(roomOrDept) {
  const target = String(roomOrDept || '').trim().toLowerCase();
  for (const [siteKey, slot] of Object.entries(SITE_TIME_SLOTS)) {
    if (target.includes(siteKey)) {
      const nowMin = getISTMinutesNow();
      const startMin = toMinutes(slot.start);
      const endMin = toMinutes(slot.end);
      const open = nowMin >= startMin && nowMin <= endMin;
      return {
        matched: true,
        open,
        site: siteKey.toUpperCase(),
        window: `${slot.start} - ${slot.end} IST`
      };
    }
  }
  return { matched: false, open: true };
}

// ---- Google Sheet Helpers ----
async function sheet(api, p = {}) {
  const u = new URL(process.env.SHEET_API);
  Object.entries({ ...p, api, key: process.env.API_KEY }).forEach(([k, v]) => u.searchParams.set(k, String(v ?? '')));
  return (await fetch(u)).json();
}
async function sheetPost(api, body) {
  const r = await fetch(process.env.SHEET_API, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ ...body, api, key: process.env.API_KEY })
  });
  return r.json();
}
const log = (a, p) => process.env.SHEET_API && sheet(a, p).catch(() => {});
const mine = (d, email) => ({
  today: d.today,
  tasks: (d.tasks || []).filter(t => t.email === email),
  team: (d.tasks || []).filter(t => t.email !== email).map(t => ({ name: t.name, task: t.task, status: t.status, due: t.due }))
});
const wrap = fn => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) { res.status(500).json({ error: 'unavailable', why: String(e.message).slice(0, 300) }); }
};

// ---- Fast Smart AI Helper (gemini-3.5-flash-lite + fallback) ----
async function askSmartAI(promptText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { text: null, reason: 'GEMINI_API_KEY missing in Render' };

  const models = [
    process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash'
  ];
  const uniqueModels = [...new Set(models.map(m => String(m || '').replace(/^models\//, '').trim()).filter(Boolean))];
  let lastErr = '';

  for (const model of uniqueModels) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }],
          generationConfig: { maxOutputTokens: 600, temperature: 0.4 }
        })
      });
      const data = await res.json();
      if (!res.ok) {
        lastErr = data?.error?.message || `HTTP ${res.status}`;
        continue;
      }
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return { text, reason: '' };
      lastErr = 'Empty response from model';
    } catch (e) {
      lastErr = String(e.message || e);
    }
  }
  return { text: null, reason: lastErr || 'AI request failed' };
}

app.get('/api/config', (q, r) => r.json({ ai: true, password: !!process.env.MEETING_PASSWORD }));

app.get('/api/health', async (q, r) => {
  const out = {
    node: process.version,
    hasSheetApi: !!process.env.SHEET_API,
    hasKey: !!process.env.API_KEY,
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    ai: true
  };
  try {
    const d = await sheet('list');
    out.sheet = d.error ? 'Apps Script says: ' + d.error + ' (API_KEY does not match)' : 'OK';
  } catch (e) {
    out.sheet = 'Failed: ' + String(e.message).slice(0, 100);
  }
  r.json(out);
});

let engCache = { at: 0, list: [] };
async function canon(email) {
  const e = String(email || '').trim().toLowerCase();
  if (Date.now() - engCache.at > 60000) {
    const d = await sheet('list');
    if (d.error) throw new Error('Sheet says "' + d.error + '": API_KEY in Render does not match Apps Script');
    engCache = { at: Date.now(), list: d.engineers || [] };
  }
  const hit = engCache.list.find(x => String(x.email).toLowerCase() === e);
  return hit ? hit.email : null;
}

function getEngineerRecord(email) {
  const e = String(email || '').trim().toLowerCase();
  return engCache.list.find(x => String(x.email).toLowerCase() === e) || {};
}

// Strict Department check: respects Engineers sheet Department column (ALL, ARC, VRC, etc.)
function isAllowedInDepartment(eng, roomOrDept) {
  const target = String(roomOrDept || '').trim().toLowerCase();
  if (!target || target === 'all') return true;

  const deptField = String(eng.department || 'ALL').trim().toLowerCase();
  if (!deptField || deptField === 'all') return true;

  const allowedDepts = deptField.split(',').map(s => s.trim()).filter(Boolean);
  return allowedDepts.some(d => target.includes(d) || d.includes(target));
}

const who = async b => {
  await canon('');
  if (b.uid !== undefined && b.uid !== null && b.uid !== '') {
    const x = engCache.list[+b.uid]; if (x) return x.email;
  }
  const e = await canon(b.email);
  if (!e) throw new Error('Email not found in Engineers sheet.');
  return e;
};

app.get('/api/engineers', wrap(async () => {
  await canon('');
  return {
    list: engCache.list.map((x, i) => ({
      i,
      name: x.name,
      email: x.email,
      department: x.department || 'ALL',
      role: x.role || 'Member'
    }))
  };
}));
app.get('/api/tasks', wrap(async r => { const e = await who(r.query); return mine(await sheet('list'), e); }));
app.post('/api/add', wrap(async r => {
  const e = await who(r.body), { text, due } = r.body;
  return mine(await sheet('add', { email: e, text, due }), e);
}));
app.post('/api/status', wrap(async r => {
  const e = await who(r.body), { id, status, session } = r.body;
  return mine(await sheet('status', { id, status, session }), e);
}));

// ---- Save Full Screen+Audio Recording Metadata/File to Google Sheet/Drive ----
app.post('/api/recording', wrap(async r => {
  const { name, email, uid, room, session, durationSec, sizeKB, recordedAtIST, audioBase64, mimeType } = r.body || {};
  let resolvedEmail = email || '';
  try { resolvedEmail = await who({ uid, email }); } catch (e) {}
  if (process.env.SHEET_API) {
    await sheetPost('recording', {
      email: resolvedEmail,
      name: name || '',
      room: room || 'daily-meeting',
      session: session || '',
      durationSec: durationSec || 0,
      sizeKB: sizeKB || 0,
      recordedAtIST: recordedAtIST || '',
      mimeType: mimeType || 'video/webm',
      audioBase64: audioBase64 || ''
    }).catch(() => {});
  }
  return { ok: true };
}));

// ---- Direct & Fast AI Agent (Answers Anything + Explicit Task Add) ----
app.post('/api/agent', wrap(async r => {
  const e = await who(r.body);
  const msg = String(r.body.message || '').trim();
  const now = new Date();
  const istFull = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const hr = +now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).slice(0, 2);
  const ses = r.body.session === 'morning' || r.body.session === 'evening' ? r.body.session : (hr < 14 ? 'morning' : 'evening');
  const eng = getEngineerRecord(e);
  const name = eng.name || 'Engineer';
  const st = agentState[e] = agentState[e] || { lastTaskId: null };
  const lower = msg.toLowerCase();

  if (msg && st.lastTaskId && (lower === 'yes' || lower === 'ho' || lower === 'done' || lower === 'zale' || lower === 'complete')) {
    const d = await sheet('status', { id: st.lastTaskId, status: 'Done', session: ses });
    st.lastTaskId = null;
    return { reply: `Done ${name}!`, ...mine(d, e) };
  }

  if (msg && st.lastTaskId && (lower === 'no' || lower === 'nahi' || lower === 'baki' || lower === 'pending')) {
    const d = await sheet('status', { id: st.lastTaskId, status: 'Pending', session: ses });
    st.lastTaskId = null;
    return { reply: `Pending thevla ${name}.`, ...mine(d, e) };
  }

  const explicitTaskMatch = msg.match(/^(?:add\s+task|task)\s*:\s*(.+)$/i);
  if (msg && explicitTaskMatch) {
    const cleanTask = explicitTaskMatch[1].trim();
    if (cleanTask) {
      const d = await sheet('add', { email: e, text: cleanTask, due: '' });
      return { reply: `Task added: "${cleanTask}"`, ...mine(d, e) };
    }
  }

  if (msg) {
    const roomName = String(r.body.room || 'daily-meeting');
    const roomTranscript = (transcripts[roomName] || []).slice(-12).join('\n');
    const prompt = `You are a helpful, clear, direct AI assistant. Answer whatever the user asks completely and naturally in the user's language (Marathi, English, or Hinglish). Never treat questions as tasks.
Current IST Date & Time: ${istFull}
User: ${name} (${ses})
Recent Meeting Context: ${roomTranscript || 'None'}
User: ${msg}`;

    const ai = await askSmartAI(prompt);
    if (ai.text) return { reply: ai.text };
    return { reply: `AI uttar deta ale nahi (${ai.reason}).` };
  }

  const data = await sheet('list');
  const pending = (data.tasks || []).filter(t => t.email === e && t.status === 'Pending');
  if (pending.length > 0) {
    st.lastTaskId = pending[0].id;
    return { reply: `Namaskar ${name}! "${pending[0].task}" zala ka? (Ho/Nahi kiva kontahi prashna vichara)`, ...mine(data, e) };
  }
  return { reply: `Namaskar ${name}! Mi ready ahe—kahi hi vichara (kiva task sathi "task: ..." liha).`, ...mine(data, e) };
}));

// ---- Schedule Agent: Save now, trigger ONLY at exact scheduled date & IST time ----
app.post('/api/schedule', wrap(async r => {
  const { name, email, schedDate, schedTime, topic, room } = r.body;
  if (process.env.SHEET_API) {
    await sheet('schedule', { name, email, schedDate, schedTime, topic });
  }
  scheduledReminders.push({
    id: Date.now() + '_' + Math.random(),
    name: name || 'Team Member',
    email: email || '',
    schedDate: schedDate || '',
    schedTime: schedTime || '',
    topic: topic || 'Site Visit',
    room: room || 'daily-meeting',
    triggered: false
  });
  return { ok: true };
}));

setInterval(() => {
  const now = new Date();
  const todayIST = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const timeIST = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

  scheduledReminders.forEach(item => {
    if (!item.triggered && item.schedDate === todayIST && item.schedTime === timeIST) {
      item.triggered = true;
      const msg = `⏰ REMINDER (${item.schedTime}): ${item.name} — ${item.topic}`;
      io.to(item.room).emit('schedule_reminder', { name: 'AI Schedule Agent', m: msg });
    }
  });
}, 10000);

// ---- Story Summary & Report ----
function buildStorySummary(lines, ses) {
  if (!lines.length) return 'Aajchya meeting madhe ajun kontehi captions/notes record zalele nahit.';
  const dateStr = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
  let story = `📖 AI Meeting Story Summary (${dateStr} - ${ses || 'Session'}):\n\n`;
  story += `Aajchya meeting madhe team sobat pudhil pramane charcha zhali:\n`;
  lines.forEach((line) => {
    story += `• ${line}\n`;
  });
  story += `\nSarva mudde ani site tasks AI Agent ne Google Sheet madhe nondavle ahet.`;
  return story;
}

async function report(room, session, started, lines) {
  if (!process.env.SHEET_API || !started) return;
  const duration = Math.max(1, Math.round((Date.now() - started) / 60000));
  const summary = buildStorySummary(lines, session);
  sheetPost('report', {
    session, room, duration,
    workPct: 100, workMin: duration, offMin: 0,
    topics: 'Site & Engineering Tasks',
    summary,
    transcript: lines.join('\n')
  }).catch(() => {});
}

const members = room => [...(io.sockets.adapter.rooms.get(room) || [])];
const push = room => io.to(room).emit('roster', {
  elapsed: Date.now() - (starts[room] || Date.now()),
  list: members(room).map(id => {
    const x = io.sockets.sockets.get(id);
    return { id, name: x.name, hand: !!x.hand, host: id === hosts[room] };
  })
});

function admitSocketToRoom(s, cleanRoom, name, em, ses) {
  s.room = cleanRoom;
  s.name = String(name || em).slice(0, 40);
  s.email = em;
  s.session = String(ses || '').slice(0, 10);
  s.cemail = em;

  const peers = members(s.room).map(id => ({ id, name: io.sockets.sockets.get(id).name }));
  s.join(s.room);
  if (!hosts[s.room]) { hosts[s.room] = s.id; starts[s.room] = Date.now(); sessions[s.room] = s.session; }
  s.emit('join_approved');
  s.emit('peers', peers);
  push(s.room);
  log('join', { email: em, name: s.name, session: s.session, room: s.room });
}

io.on('connection', s => {
  s.on('join', ({ room, department, name, email, uid, session, pass }) => {
    if (process.env.MEETING_PASSWORD && pass !== process.env.MEETING_PASSWORD) return s.emit('denied');
    const cleanRoom = String(room || department || 'daily-meeting').slice(0, 50);
    const deptScope = String(department || cleanRoom).trim();

    const slotCheck = checkSiteTimeSlot(deptScope || cleanRoom);
    if (slotCheck.matched && !slotCheck.open) {
      return s.emit('slot_closed', {
        site: slotCheck.site,
        window: slotCheck.window
      });
    }

    who({ uid, email }).then(em => {
      const eng = getEngineerRecord(em);
      const displayName = String(name || eng.name || em).trim();

      if (!isAllowedInDepartment(eng, deptScope)) {
        const roomMembers = members(cleanRoom);
        if (roomMembers.length > 0) {
          const reqId = 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
          pendingJoinRequests.set(reqId, {
            socket: s,
            cleanRoom,
            deptScope,
            displayName,
            em,
            ses: session,
            allowedDept: eng.department || 'None'
          });
          s.emit('waiting_owner_approval', {
            department: deptScope,
            allowedDept: eng.department || 'None'
          });
          roomMembers.forEach(mid => {
            io.to(mid).emit('join_request', {
              reqId,
              name: displayName,
              email: em,
              department: deptScope,
              allowedDept: eng.department || 'None'
            });
          });
          return;
        }
        return s.emit('dept_denied', {
          department: deptScope,
          allowed: eng.department || 'None'
        });
      }

      admitSocketToRoom(s, cleanRoom, displayName, em, session);
    }).catch(() => {
      return s.emit('dept_denied', { department: deptScope, allowed: 'None' });
    });
  });

  s.on('respond_join_request', ({ reqId, allow }) => {
    const req = pendingJoinRequests.get(reqId);
    if (!req) return;
    pendingJoinRequests.delete(reqId);

    if (allow) {
      admitSocketToRoom(req.socket, req.cleanRoom, req.displayName, req.em, req.ses);
    } else {
      req.socket.emit('dept_denied', {
        department: req.deptScope,
        allowed: req.allowedDept
      });
    }
  });

  s.on('signal', ({ to, data }) => io.to(to).emit('signal', { from: s.id, name: s.name, data }));
  s.on('chat', m => s.room && io.to(s.room).emit('chat', { name: s.name, m: String(m).slice(0, 500) }));
  s.on('react', e => s.room && io.to(s.room).emit('react', { id: s.id, e: String(e).slice(0, 4) }));
  s.on('hand', v => { if (s.room) { s.hand = !!v; push(s.room); } });
  s.on('muteall', () => s.room && hosts[s.room] === s.id && s.to(s.room).emit('muteall'));
  s.on('cap', t => {
    if (!s.room) return;
    t = String(t).slice(0, 300);
    const a = transcripts[s.room] = transcripts[s.room] || [];
    a.push(s.name + ': ' + t); if (a.length > 800) a.shift();
    io.to(s.room).emit('cap', { name: s.name, t });
  });
  s.on('notes', () => {
    if (!s.room) return;
    const lines = transcripts[s.room] || [];
    const story = buildStorySummary(lines, sessions[s.room]);
    io.to(s.room).emit('notes', story);
    log('note', { session: s.session, text: story.slice(0, 1500) });
  });
  s.on('disconnect', () => {
    for (const [k, v] of pendingJoinRequests.entries()) {
      if (v.socket && v.socket.id === s.id) pendingJoinRequests.delete(k);
    }
    if (!s.room) return;
    s.to(s.room).emit('left', s.id);
    const m = members(s.room);
    if (!m.length) {
      const lines = transcripts[s.room] || [], started = starts[s.room], ses = sessions[s.room];
      delete hosts[s.room]; delete starts[s.room]; delete transcripts[s.room]; delete sessions[s.room];
      report(s.room, ses, started, lines);
    } else { if (hosts[s.room] === s.id) hosts[s.room] = m[0]; push(s.room); }
    if (s.cemail) log('leave', { email: s.cemail });
  });
});

srv.listen(process.env.PORT || 3000, () => console.log('Running'));
