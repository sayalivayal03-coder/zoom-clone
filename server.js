const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const srv = http.createServer(app);
const io = new Server(srv);
app.use(express.json({ limit: '50kb' }));
app.use(express.static('public'));

const hosts = {}, starts = {}, transcripts = {}, sessions = {};
const scheduledReminders = [];
const agentState = {};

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

// ---- ChatGPT-Style Smart AI Helper (Gemini API with updated models) ----
async function askSmartAI(promptText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { text: null, reason: 'GEMINI_API_KEY missing in Render' };

  const models = [
    process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    'gemini-3.8-flash'
  ];
  let lastErr = '';

  for (const model of models) {
    try {
      const cleanModel = String(model).replace(/^models\//, '');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }]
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
  return { list: engCache.list.map((x, i) => ({ i, name: x.name, email: x.email })) };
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

// ---- Full Knowledge + Task + ChatGPT-Style AI Agent ----
app.post('/api/agent', wrap(async r => {
  const e = await who(r.body);
  const msg = String(r.body.message || '').trim();
  const hr = +new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).slice(0, 2);
  const ses = r.body.session === 'morning' || r.body.session === 'evening' ? r.body.session : (hr < 14 ? 'morning' : 'evening');
  const data = await sheet('list');
  const allTasks = data.tasks || [];
  const my = allTasks.filter(t => t.email === e);
  const name = (engCache.list.find(x => x.email === e) || {}).name || 'Engineer';
  const pending = my.filter(t => t.status === 'Pending');
  const st = agentState[e] = agentState[e] || { lastTaskId: null };
  const lower = msg.toLowerCase();

  // 1. Task Done / Pending quick update when a task prompt is active
  if (msg && st.lastTaskId && (lower === 'yes' || lower === 'ho' || lower === 'done' || lower === 'zale' || lower === 'complete')) {
    await sheet('status', { id: st.lastTaskId, status: 'Done', session: ses });
    st.lastTaskId = null;
    const reply = `Chhan ${name}! Tumcha task Done mark kela ahe. Ajun kahi vicharayche ahe ka?`;
    return { reply, ...mine(await sheet('list'), e) };
  }

  if (msg && st.lastTaskId && (lower === 'no' || lower === 'nahi' || lower === 'baki' || lower === 'pending')) {
    await sheet('status', { id: st.lastTaskId, status: 'Pending', session: ses });
    st.lastTaskId = null;
    const reply = `Thik ahe ${name}, task Pending thevla ahe. Ajun kahi madat havi ahe ka?`;
    return { reply, ...mine(await sheet('list'), e) };
  }

  // 2. Explicit Task Add ("task: ...", "add task: ...", "task add ...", "kam add ...")
  const explicitTaskMatch = msg.match(/^(?:add\s+task|task\s*add|kam\s*add|task|kam)\s*[:\-]?\s*(.+)$/i);
  const looksLikeQuestion =
    /\?/.test(msg) ||
    /\b(kay|kasa|ka|kuthe|kevha|kon|koni|kitva|kiti|mhnje|mhantat|what|why|how|when|where|who|which|explain|meaning|define|tell me)\b/i.test(msg);

  if (msg && explicitTaskMatch && !looksLikeQuestion) {
    const cleanTask = explicitTaskMatch[1].trim();
    if (cleanTask) {
      await sheet('add', { email: e, text: cleanTask, due: '' });
      return {
        reply: `Task add kela: "${cleanTask}".`,
        ...mine(await sheet('list'), e)
      };
    }
  }

  // 3. Answer ANY question or message directly with full context (no accidental question-to-task saving)
  if (msg) {
    const roomName = String(r.body.room || 'daily-meeting');
    const roomTranscript = (transcripts[roomName] || []).slice(-30).join('\n');
    const upcomingSched = scheduledReminders
      .filter(x => !x.triggered)
      .map(x => `${x.name} (${x.schedDate} ${x.schedTime}): ${x.topic}`)
      .join('; ');

    const contextPrompt = `You are a helpful AI Meeting, Site/Work, and General Knowledge Assistant (like ChatGPT).
User: ${name} | Session: ${ses} | Current Time (IST): ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}.
User's Tasks: ${JSON.stringify(my.map(t => ({ task: t.task, status: t.status, due: t.due, added: t.added })))}.
Team Tasks Today: ${JSON.stringify(allTasks.filter(t => t.email !== e).map(t => ({ name: t.name, task: t.task, status: t.status, due: t.due })))}.
Scheduled Reminders: ${upcomingSched || 'None'}.
Recent Meeting Captions:
${roomTranscript || 'None yet'}

Instructions:
- Directly answer ANY question the user asks (meanings/abbreviations, general knowledge, coding, Excel/Google Sheets, construction/site work, or meeting/task/schedule questions) clearly and concisely like ChatGPT.
- Match the user's language style (Marathi, English, or Hinglish).
- Do NOT save normal questions as tasks.

User Message: ${msg}`;

    const ai = await askSmartAI(contextPrompt);
    if (ai.text) {
      return { reply: ai.text, ...mine(data, e) };
    }

    return {
      reply: `AI uttar deta ale nahi (${ai.reason}). Task add karaycha asel tar "task: [tumche kam]" asa liha.`,
      ...mine(data, e)
    };
  }

  // 4. Initial greeting when opening AI Agent
  if (pending.length > 0) {
    st.lastTaskId = pending[0].id;
    return {
      reply: `Namaskar ${name}! "${pending[0].task}" ha task complete zala ka? (Ho / Nahi bola kiva kontahi prashna vichara.)`,
      ...mine(data, e)
    };
  }

  return {
    reply: `Namaskar ${name}! Mi tumcha AI Agent ahe. Kontehi prashna vichara kiva task add karaycha asel tar "task: [kam]" asa liha.`,
    ...mine(data, e)
  };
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
  const todayIST = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // yyyy-MM-dd
  const timeIST = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }); // HH:mm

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

io.on('connection', s => {
  s.on('join', ({ room, name, email, uid, session, pass }) => {
    if (process.env.MEETING_PASSWORD && pass !== process.env.MEETING_PASSWORD) return s.emit('denied');
    s.room = String(room).slice(0, 50); s.name = String(name).slice(0, 40);
    s.email = String(email || '').slice(0, 100); s.session = String(session || '').slice(0, 10);
    const peers = members(s.room).map(id => ({ id, name: io.sockets.sockets.get(id).name }));
    s.join(s.room);
    if (!hosts[s.room]) { hosts[s.room] = s.id; starts[s.room] = Date.now(); sessions[s.room] = s.session; }
    s.emit('peers', peers);
    push(s.room);
    who({ uid, email: s.email }).then(em => {
      s.cemail = em; log('join', { email: em, name: s.name, session: s.session, room: s.room });
    }).catch(() => {});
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
