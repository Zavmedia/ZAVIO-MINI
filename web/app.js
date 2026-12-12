// ZAVIO Mini — web / phone app. No framework, no third-party code.
// Data from the server is only ever inserted with textContent (never innerHTML).

const TOKEN_KEY = 'zavio.token';
const CACHE_KEY = 'zavio.state';
const CHAT_KEY = 'zavio.chat';
const POLL_MS = 20_000;

// ---------- icons (one family: 24px grid, 1.8 stroke, round caps) ----------
const ICONS = {
  today: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  tasks: '<path d="M10 6.5h10M10 12h10M10 17.5h10"/><path d="M3.5 6.5l1.6 1.6L8 5.2M3.5 12l1.6 1.6L8 10.7M3.5 17.5l1.6 1.6L8 16.2"/>',
  bell: '<path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  chat: '<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7.5a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5v-3.5A1.5 1.5 0 0 1 4 15z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  send: '<path d="M5 12h13M12.5 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  play: '<path d="M7.5 5v14l11-7z"/>',
  power: '<path d="M12 3.5v8"/><path d="M6.7 6.7a7.5 7.5 0 1 0 10.6 0"/>',
  next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  repeat: '<path d="M17 3.5l3 3-3 3"/><path d="M4 11v-1.5a3 3 0 0 1 3-3h13"/><path d="M7 20.5l-3-3 3-3"/><path d="M20 13v1.5a3 3 0 0 1-3 3H4"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>',
  chart: '<path d="M4 19.5h16"/><path d="M7 16v-4M12 16V7M17 16v-6.5"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'i');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = ICONS[name]; // constant strings above, never data
  return s;
}

// ---------- tiny DOM helper ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM: allowed by the strict CSP (style attributes are not)
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// ---------- state ----------
const S = {
  token: localStorage.getItem(TOKEN_KEY),
  data: readJson(CACHE_KEY),
  offline: false,
  tab: 'today',
  filter: 'all',
  chat: readJson(CHAT_KEY) ?? [],
  busy: false,
};
function readJson(key) { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } }

const desktop = matchMedia('(min-width: 960px)');

// ---------- API ----------
class Unpaired extends Error {}
async function api(path, { method = 'GET', body, raw, type } = {}) {
  const headers = { Authorization: `Bearer ${S.token ?? ''}` };
  if (body !== undefined) headers['Content-Type'] = raw ? (type || 'application/octet-stream') : 'application/json';
  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  } catch {
    setOffline(true);
    throw new Error('ZAVIO is unreachable. Check your connection.');
  }
  setOffline(false);
  if (res.status === 401 && !path.startsWith('/api/pair')) { forget(); throw new Unpaired(); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Error ${res.status}`);
  return json;
}

function forget() {
  S.token = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(CACHE_KEY);
  renderPair();
}

function setOffline(v) {
  if (S.offline === v) return;
  S.offline = v;
  if (S.token) render();
}

async function refresh() {
  if (!S.token) return;
  try {
    S.data = await api('/api/state');
    localStorage.setItem(CACHE_KEY, JSON.stringify(S.data));
    render();
    if (S.tab === 'stats') loadStats();
  } catch (e) {
    if (!(e instanceof Unpaired)) {
      render();
      if (S.offline) { clearTimeout(retryTimer); retryTimer = setTimeout(refresh, 3000); } // reconnect quickly
    }
  }
}
let retryTimer;

// ---------- actions (everything goes through the same rules as chat) ----------
const strip = (t) => t.replace(/^[\p{Extended_Pictographic}️\s]+/u, '');

async function send(text, { fromChat = false, quiet = false } = {}) {
  try {
    const { reply } = await api('/api/chat', { method: 'POST', body: { text } });
    // quiet: the caller shows the result itself; only surface replies that are not the normal answer.
    if (!(quiet && /^\W*📈/u.test(reply.text ?? ''))) handleReply(reply, fromChat);
  } catch (e) {
    if (!(e instanceof Unpaired)) fromChat ? pushChat('bot', e.message) : toast(e.message);
  }
  refresh();
}

async function tap(data, { fromChat = false } = {}) {
  try {
    const { reply } = await api('/api/tap', { method: 'POST', body: { data } });
    handleReply(reply, fromChat);
  } catch (e) {
    if (!(e instanceof Unpaired)) toast(e.message);
  }
  refresh();
}

function handleReply(reply, fromChat) {
  if (!reply) return;
  if (reply.voice) playVoice(reply.voice);
  if (fromChat) { pushChat('bot', reply.text, reply.buttons); return; }
  if (reply.buttons?.length) { replySheet(reply); return; }
  toast(strip(reply.text).split('\n').slice(0, 3).join('\n'));
}

function playVoice(b64) {
  const a = new Audio();
  if (!a.canPlayType('audio/ogg; codecs=opus')) return;
  a.src = `data:audio/ogg;base64,${b64}`;
  a.play().catch(() => undefined);
}

// ---------- time ----------
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dayDiff = (d) => Math.round((startOfDay(d) - startOfDay(new Date())) / 86_400_000);
const fmtTime = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayName(d) {
  const n = dayDiff(d);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n > 1 && n < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function dueBits(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  const late = d < new Date();
  const soon = !late && d - new Date() < 3 * 3_600_000;
  return h('span', { class: late ? 'late' : soon ? 'soon' : undefined }, `${late ? 'Late · ' : ''}${dayName(d)} ${fmtTime(d)}`);
}

// ---------- toast ----------
let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.dataset.show = 'false'), 2800);
}

// ---------- sheets (native <dialog>: focus trap, Esc and back button for free) ----------
function sheet(build) {
  const dlg = h('dialog', { class: 'sheet' });
  const body = h('div', { class: 'sheet-body' });
  const close = () => dlg.close();
  dlg.append(h('div', { class: 'grabber', 'aria-hidden': 'true' }), body);
  build(body, close);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); }); // tap on backdrop
  dlg.addEventListener('close', () => setTimeout(() => dlg.remove(), 400));
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

function replySheet(reply) {
  sheet((b, close) => {
    b.append(h('p', { class: 'sub', style: 'color:var(--text);font-size:15px;margin-top:8px' }, reply.text));
    const stack = h('div', { class: 'stack' });
    for (const row of reply.buttons) for (const btn of row) {
      stack.append(h('button', { class: `btn block ${btn.style === 'danger' ? 'danger' : btn.style === 'primary' ? 'primary' : ''}`, onclick: () => { close(); tap(btn.data); } }, btn.label));
    }
    stack.append(h('button', { class: 'btn block quiet', onclick: close }, 'Close'));
    b.append(stack);
  });
}

function taskSheet(t) {
  sheet((b, close) => {
    const meta = [t.project?.name ?? 'Inbox', t.status.replace('_', ' '), t.priority !== 'normal' ? t.priority : null, t.estimate ? `~${t.estimate}h` : null].filter(Boolean).join(' · ');
    b.append(h('h3', {}, t.title), h('p', { class: 'sub' }, `#${t.id} · ${meta}${t.due ? `\nDue ${dayName(new Date(t.due))} ${fmtTime(new Date(t.due))}` : ''}${t.blockedReason ? `\nBlocked: ${t.blockedReason}` : ''}`));
    const act = (label, fn, cls = '') => h('button', { class: `btn ${cls}`, onclick: () => { close(); fn(); } }, label);
    b.append(h('div', { class: 'grid2' },
      act('Done', () => tap(`task:done:${t.id}`), 'primary'),
      t.status === 'in_progress' ? act('Block…', () => blockSheet(t)) : act('Start', () => send(`/task start ${t.id}`)),
      act('Tomorrow', () => tap(`task:tmr:${t.id}`)),
      act('Cancel task', () => tap(`task:cxl:${t.id}`)),
    ));
  });
}

function blockSheet(t) {
  sheet((b, close) => {
    const f = h('input', { class: 'field', placeholder: 'Waiting for…', 'aria-label': 'Reason', maxlength: 200 });
    b.append(h('h3', {}, `Block #${t.id}`), h('p', { class: 'sub' }, t.title), f,
      h('div', { class: 'stack', style: 'margin-top:12px' }, h('button', { class: 'btn primary block', onclick: () => { close(); send(`/task block ${t.id} ${f.value.trim() || 'blocked'}`); } }, 'Block task')));
    setTimeout(() => f.focus(), 50);
  });
}

function reminderSheet(r) {
  sheet((b, close) => {
    const d = new Date(r.due);
    b.append(h('h3', {}, r.title), h('p', { class: 'sub' }, `#${r.id} · ${dayName(d)} ${fmtTime(d)}${r.recurring ? ' · repeats' : ''}${r.status === 'sent' ? ' · waiting for you' : ''}`));
    const act = (label, data, cls = '') => h('button', { class: `btn ${cls}`, onclick: () => { close(); tap(data); } }, label);
    b.append(h('div', { class: 'grid2' },
      act(r.recurring ? 'Done for now' : 'Done', `rem:done:${r.id}`, 'primary'),
      act('Snooze 10 min', `rem:snz:${r.id}:10`),
      act('Snooze 1 hour', `rem:snz:${r.id}:60`),
      act('Cancel', `rem:cxl:${r.id}`),
    ));
  });
}

function addSheet(kind) {
  sheet((b, close) => {
    const isTask = kind === 'task';
    const f = h('input', { class: 'field', 'aria-label': isTask ? 'New task' : 'New reminder', autocomplete: 'off', enterkeyhint: 'done', maxlength: 500,
      placeholder: isTask ? 'bluemantle: fix login due fri 5pm !high' : 'tomorrow 10am call the client' });
    const go = () => {
      const v = f.value.trim();
      if (!v) return f.focus();
      close();
      send(isTask ? `/task add ${v}` : `/remind ${/^(remind|in |at |on |every|tomorrow|today|next)/i.test(v) ? v : `in ${v}`}`);
    };
    f.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    b.append(h('h3', {}, isTask ? 'New task' : 'New reminder'), f);
    b.append(isTask
      ? h('p', { class: 'hint' }, 'Optional: ', h('code', {}, 'project:'), ' first, ', h('code', {}, 'due fri 5pm'), ', ', h('code', {}, '!high'), ', ', h('code', {}, '~2h'), '. No project = Inbox.')
      : h('p', { class: 'hint' }, 'Say when and what: ', h('code', {}, 'in 30 minutes stretch'), ', ', h('code', {}, 'every monday 9am weekly review'), '.'));
    b.append(h('button', { class: 'btn primary block', onclick: go }, isTask ? 'Add task' : 'Add reminder'));
    setTimeout(() => f.focus(), 60);
  });
}

function controlSheet() {
  const d = S.data;
  sheet((b, close) => {
    const mode = d?.mode ?? 'unknown';
    const label = { running: 'Running', paused: 'Paused', killed: 'Emergency stop' }[mode] ?? 'Unknown';
    b.append(h('h3', {}, label), h('p', { class: 'sub' }, mode === 'running' ? 'Everything is working normally.'
      : mode === 'paused' ? `Reminders still arrive; automations wait.${d?.modeReason ? `\n${d.modeReason}` : ''}`
      : mode === 'killed' ? `All jobs are stopped until you recover.${d?.modeReason ? `\n${d.modeReason}` : ''}` : 'No connection to ZAVIO.'));
    const act = (label, cmd, cls = '', ic) => h('button', { class: `btn block ${cls}`, onclick: () => { close(); send(cmd); } }, ic ? icon(ic) : null, label);
    const stack = h('div', { class: 'stack' });
    if (mode === 'running') stack.append(act('Pause', '/pause', '', 'pause'));
    if (mode === 'paused') stack.append(act('Resume', '/resume', 'primary', 'play'));
    if (mode === 'killed') stack.append(act('Recover', '/recover', 'primary', 'refresh'));
    if (mode !== 'killed') stack.append(act('Emergency stop', '/kill', 'danger', 'power'));
    b.append(stack);
    if (d) {
      b.append(h('div', { class: 'divider' }));
      const kv = (k, v) => h('div', { class: 'kv' }, h('span', {}, k), h('span', {}, v));
      b.append(kv('Health', d.health), kv('Version', d.version));
      for (const [k, v] of Object.entries(d.checks)) if (['telegram', 'discord', 'voice', 'scheduler', 'database'].includes(k)) b.append(kv(k[0].toUpperCase() + k.slice(1), v));
    }
    b.append(h('div', { class: 'divider' }), h('button', { class: 'btn block quiet', onclick: async () => {
      close();
      if (!confirm('Unpair this device? You will need a new /pair code to use it again.')) return;
      try { await api('/api/unpair', { method: 'POST', body: {} }); } catch { /* already gone */ }
      forget();
    } }, icon('phone'), 'Unpair this device'));
  });
}

// ---------- views ----------
function taskRow(t, { showProject = true } = {}) {
  const meta = h('div', { class: 'row-meta' });
  if (showProject) meta.append(h('span', {}, t.project?.name ?? 'Inbox'));
  const due = dueBits(t.due); if (due) meta.append(due);
  if (t.status === 'in_progress') meta.append(h('span', {}, 'In progress'));
  if (t.status === 'blocked') meta.append(h('span', { class: 'late' }, 'Blocked'));
  if (t.estimate) meta.append(h('span', {}, `~${t.estimate}h`));
  if (t.kind === 'milestone') meta.append(h('span', {}, 'Milestone'));
  const check = h('button', { class: 'check', 'aria-label': `Mark “${t.title}” done`, onclick: (e) => {
    e.currentTarget.dataset.done = 'true';
    tap(`task:done:${t.id}`);
  } }, h('span', {}, icon('check')));
  return h('li', { class: 'row' },
    h('i', { class: 'prio', 'data-p': t.priority, 'aria-hidden': 'true' }),
    h('button', { class: 'row-main', onclick: () => taskSheet(t) }, h('div', { class: 'row-title' }, t.title), meta),
    t.kind === 'milestone' ? null : check);
}

function reminderRow(r) {
  const d = new Date(r.due);
  const meta = h('div', { class: 'row-meta' });
  if (r.recurring) meta.append(h('span', {}, 'Repeats'));
  if (r.status === 'sent') meta.append(h('span', { class: 'soon' }, 'Waiting for you'));
  if (r.status === 'snoozed') meta.append(h('span', {}, 'Snoozed'));
  if (r.priority === 'urgent') meta.append(h('span', { class: 'late' }, 'Urgent'));
  if (d < new Date() && r.status !== 'sent') meta.append(h('span', { class: 'late' }, 'Overdue'));
  return h('li', { class: 'row' },
    h('span', { class: 'time' }, fmtTime(d)),
    h('button', { class: 'row-main', onclick: () => reminderSheet(r) }, h('div', { class: 'row-title' }, r.title), meta.childNodes.length ? meta : null),
    h('button', { class: 'check', 'aria-label': `Mark “${r.title}” done`, onclick: (e) => { e.currentTarget.dataset.done = 'true'; tap(`rem:done:${r.id}`); } }, h('span', {}, icon('check'))));
}

function section(title, count, list) {
  return h('section', { class: 'section' },
    h('div', { class: 'section-head' }, h('h2', {}, title), count === null ? null : h('span', { class: 'count' }, count)), list);
}

function modeBanner(d) {
  if (S.offline) return h('div', { class: 'banner', 'data-kind': 'offline' }, h('span', { class: 'grow' }, 'Offline. Showing the last data I had.'));
  if (d.mode === 'paused') return h('div', { class: 'banner', 'data-kind': 'paused' }, h('span', { class: 'grow' }, 'Paused. Reminders still arrive; automations wait.'), h('button', { class: 'btn primary', onclick: () => send('/resume') }, 'Resume'));
  if (d.mode === 'killed') return h('div', { class: 'banner', 'data-kind': 'killed' }, h('span', { class: 'grow' }, 'Emergency stop is on. Nothing runs until you recover.'), h('button', { class: 'btn', onclick: () => send('/recover') }, 'Recover'));
  return null;
}

function viewToday(d) {
  const now = new Date();
  const endToday = new Date(startOfDay(now).getTime() + 86_400_000);
  const dueToday = d.tasks.filter((t) => t.due && new Date(t.due) < endToday && t.id !== d.next?.id);
  const soonRem = d.reminders.filter((r) => new Date(r.due) - now < 24 * 3_600_000);
  const v = h('div', { class: 'view' });
  v.append(h('p', { class: 'today-date' }, now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })));
  const banner = modeBanner(d); if (banner) v.append(banner);

  if (d.next) {
    const t = d.next;
    const meta = h('div', { class: 'row-meta' }, h('span', {}, t.project?.name ?? 'Inbox'), dueBits(t.due), t.estimate ? h('span', {}, `~${t.estimate}h`) : null);
    v.append(h('div', { class: 'next' },
      h('div', { class: 'label' }, 'Next up'),
      h('div', { class: 'title' }, t.title), meta,
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', onclick: () => tap(`task:done:${t.id}`) }, icon('check'), 'Done'),
        t.status === 'in_progress' ? null : h('button', { class: 'btn', onclick: () => send(`/task start ${t.id}`) }, icon('play'), 'Start'),
        h('button', { class: 'btn quiet', onclick: () => taskSheet(t) }, 'More'))));
  } else {
    v.append(h('div', { class: 'next' }, h('div', { class: 'label' }, 'Next up'),
      h('div', { class: 'title' }, d.tasks.length ? 'Everything open is blocked or waiting' : 'Nothing on your list'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', onclick: () => addSheet('task') }, icon('plus'), 'Add a task'))));
  }

  v.append(section('Due today', dueToday.length || null, dueToday.length
    ? h('ul', { class: 'list' }, dueToday.map((t) => taskRow(t)))
    : h('p', { class: 'empty' }, 'Nothing else due today.')));
  v.append(section('Next 24 hours', soonRem.length || null, soonRem.length
    ? h('ul', { class: 'list' }, soonRem.map(reminderRow))
    : h('p', { class: 'empty' }, 'No reminders coming up.')));
  const projects = d.projects.filter((p) => p.open || p.pct !== null);
  if (projects.length) {
    v.append(section('Projects', null, h('ul', { class: 'list' }, projects.map((p) =>
      h('li', { class: 'row' }, h('button', { class: 'row-main', onclick: () => { S.filter = String(p.id); go('tasks'); } },
        h('div', { class: 'row-title' }, p.name),
        h('div', { class: 'row-meta' }, h('span', {}, `${p.open} open`), p.pct === null ? null : h('span', {}, `${p.pct}% done`)),
        p.pct === null ? null : h('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': p.pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': `${p.name} progress` }, h('i', { style: `width:${Math.max(0, Math.min(100, Number(p.pct)))}%` }))))))));
  }
  return v;
}

function viewTasks(d) {
  const v = h('div', { class: 'view' });
  const banner = modeBanner(d); if (banner) v.append(banner);
  const inbox = d.tasks.filter((t) => !t.project);
  const chip = (key, label, n) => h('button', { class: 'chip', 'aria-pressed': S.filter === key ? 'true' : 'false', onclick: () => { S.filter = key; render(); } }, label, h('span', { class: 'n' }, n));
  v.append(h('div', { class: 'chips', role: 'toolbar', 'aria-label': 'Filter by project' },
    chip('all', 'All', d.tasks.length), chip('inbox', 'Inbox', inbox.length),
    d.projects.map((p) => chip(String(p.id), p.name, p.open))));
  const list = S.filter === 'all' ? d.tasks : S.filter === 'inbox' ? inbox : d.tasks.filter((t) => String(t.project?.id) === S.filter);
  const project = d.projects.find((p) => String(p.id) === S.filter);
  if (project && project.pct !== null) v.append(h('div', { class: 'bar', style: 'margin-top:14px', role: 'progressbar', 'aria-valuenow': project.pct, 'aria-label': `${project.name} progress` }, h('i', { style: `width:${Math.max(0, Math.min(100, Number(project.pct)))}%` })));
  v.append(section(project ? project.name : S.filter === 'inbox' ? 'Inbox' : 'Open tasks', list.length, list.length
    ? h('ul', { class: 'list' }, list.map((t) => taskRow(t, { showProject: S.filter === 'all' })))
    : h('div', { class: 'empty' }, h('strong', {}, 'Nothing open here.'), 'Tap + to add a task.')));
  return v;
}

function viewReminders(d) {
  const v = h('div', { class: 'view' });
  const banner = modeBanner(d); if (banner) v.append(banner);
  if (!d.reminders.length) {
    v.append(h('div', { class: 'empty', style: 'margin-top:16px' }, h('strong', {}, 'No reminders.'), 'Tap + and write something like “in 2 hours stretch”.'));
    return v;
  }
  const groups = new Map();
  for (const r of [...d.reminders].sort((a, b) => a.due.localeCompare(b.due))) {
    const dd = new Date(r.due);
    const key = dd < startOfDay(new Date()) ? 'Earlier' : dayName(dd);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [k, rs] of groups) v.append(section(k, rs.length, h('ul', { class: 'list' }, rs.map(reminderRow))));
  return v;
}

// ---------- stats ----------
async function loadStats() {
  try {
    S.stats = await api('/api/stats');
  } catch (e) {
    if (e instanceof Unpaired) return;
    S.statsError = e.message;
  }
  if (S.tab === 'stats') render();
}

async function refreshStats(btn) {
  btn.disabled = true;
  btn.dataset.busy = 'true';
  await send('/stats refresh', { quiet: true });
  await loadStats();
}

function statRow(l) {
  const change = l.change
    ? h('span', { class: 'stat-change', 'data-dir': l.up === undefined ? 'flat' : l.up ? 'up' : 'down' }, l.change)
    : null;
  return h('li', { class: 'row stat' },
    h('div', { class: 'grow' }, h('div', { class: 'row-title' }, l.label), l.note ? h('div', { class: 'row-meta' }, l.note) : null),
    h('div', { class: 'stat-num' }, h('div', { class: 'stat-value' }, l.value), change));
}

function viewStats() {
  const v = h('div', { class: 'view' });
  const st = S.stats;
  if (!st) {
    v.append(h('div', { class: 'section' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })));
    return v;
  }
  if (!st.enabled) {
    v.append(h('div', { class: 'empty', style: 'margin-top:16px' },
      h('strong', {}, 'No sources connected yet.'),
      'Connect YouTube, Google Play, the App Store or your own apps on the server (docs/STATS.md). Numbers then arrive every morning.'));
    return v;
  }
  const week = S.statsView === 'week';
  v.append(h('div', { class: 'chips', role: 'toolbar', 'aria-label': 'Period' },
    h('button', { class: 'chip', 'aria-pressed': String(!week), onclick: () => { S.statsView = 'day'; render(); } }, 'Latest day'),
    h('button', { class: 'chip', 'aria-pressed': String(week), onclick: () => { S.statsView = 'week'; render(); } }, 'Last 7 days')));
  if (st.updatedAt) v.append(h('p', { class: 'today-date' }, `Updated ${new Date(st.updatedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`));
  for (const p of st.problems) v.append(h('div', { class: 'banner', 'data-kind': 'offline' }, h('span', { class: 'grow' }, `Not updated: ${p}`)));
  const groups = week ? st.week : st.groups;
  if (!groups.length) {
    v.append(h('div', { class: 'empty' }, h('strong', {}, 'No numbers yet.'), 'Tap the refresh button to fetch them now.'));
    return v;
  }
  for (const g of groups) {
    const title = g.sourceLabel === g.subject ? g.subject : `${g.sourceLabel} · ${g.subject}`;
    v.append(section(title, null, h('ul', { class: 'list' }, g.lines.map(statRow))));
  }
  return v;
}

// ---------- chat (one instance; lives in the Chat tab on phones, docked on desktop) ----------
const chat = (() => {
  const log = h('div', { class: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' });
  const hints = h('div', { class: 'chat-hints' });
  const input = h('textarea', { rows: 1, placeholder: 'Message ZAVIO', 'aria-label': 'Message ZAVIO', enterkeyhint: 'send', maxlength: 2000 });
  const sendBtn = h('button', { class: 'icon-btn', 'aria-label': 'Send' }, icon('send'));
  const mic = h('button', { class: 'icon-btn mic', 'aria-label': 'Record a voice message', 'data-rec': 'false', hidden: true }, icon('mic'));
  const el = h('div', { class: 'chat' }, log, hints, h('div', { class: 'composer' }, input, mic, sendBtn));

  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; };
  const submit = () => {
    const t = input.value.trim();
    if (!t) return;
    input.value = ''; grow();
    pushChat('me', t);
    send(t, { fromChat: true });
  };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && desktop.matches) { e.preventDefault(); submit(); } });
  sendBtn.addEventListener('click', submit);

  for (const s of ["What's on today", "What's next", 'Weekly report', 'Status']) {
    hints.append(h('button', { class: 'chip', onclick: () => { pushChat('me', s); send(s, { fromChat: true }); } }, s));
  }

  // Voice: tap to start, tap to stop (works with every input type; auto-stops at 60 s).
  let rec = null;
  mic.addEventListener('click', async () => {
    if (rec) { rec.stop(); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { toast('Microphone permission is needed for voice.'); return; }
    const chunks = [];
    const started = Date.now();
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      mic.dataset.rec = 'false'; mic.setAttribute('aria-label', 'Record a voice message');
      const type = rec.mimeType || 'audio/webm';
      rec = null;
      if (Date.now() - started < 500) return;
      const blob = new Blob(chunks, { type });
      const pending = pushChat('me', 'Voice message…', null, true);
      try {
        const { reply } = await api('/api/voice', { method: 'POST', body: blob, raw: true, type: type.split(';')[0] });
        pending.remove();
        S.chat = S.chat.filter((m) => !m.pending);
        if (reply) {
          const m = reply.text.match(/^🎙 “([\s\S]*?)”\n\n([\s\S]*)$/);
          if (m) { pushChat('me', m[1]); handleReply({ ...reply, text: m[2] }, true); } else handleReply(reply, true);
        }
      } catch (e) { pending.remove(); if (!(e instanceof Unpaired)) pushChat('bot', e.message); }
      refresh();
    };
    rec.start();
    mic.dataset.rec = 'true'; mic.setAttribute('aria-label', 'Stop recording and send');
    setTimeout(() => rec?.state === 'recording' && rec.stop(), 60_000);
  });

  function renderAll() {
    log.replaceChildren(...S.chat.filter((m) => !m.pending).map(bubble));
    hints.hidden = S.chat.length > 0;
    log.scrollTop = log.scrollHeight;
  }
  function bubble(m) {
    const b = h('div', { class: `msg ${m.who}` }, m.text);
    if (m.buttons?.length) {
      const row = h('div', { class: 'btns' });
      for (const line of m.buttons) for (const btn of line) row.append(h('button', { class: `btn ${btn.style === 'danger' ? 'danger' : btn.style === 'primary' ? 'primary' : ''}`, onclick: () => tap(btn.data, { fromChat: true }) }, btn.label));
      b.append(row);
    }
    return b;
  }
  return {
    el, renderAll, bubble, log, hints,
    setVoice(on) { mic.hidden = !on || !navigator.mediaDevices || typeof MediaRecorder === 'undefined'; },
  };
})();

function pushChat(who, text, buttons = null, pending = false) {
  const m = { who, text, buttons, pending };
  S.chat.push(m);
  S.chat = S.chat.slice(-60);
  if (!pending) localStorage.setItem(CHAT_KEY, JSON.stringify(S.chat.filter((x) => !x.pending)));
  const b = chat.bubble(m);
  if (pending) b.classList.add('pending');
  chat.log.append(b);
  chat.hints.hidden = true;
  chat.log.scrollTop = chat.log.scrollHeight;
  return b;
}

// ---------- shell ----------
const TABS = [
  { id: 'today', label: 'Today', icon: 'today' },
  { id: 'tasks', label: 'Tasks', icon: 'tasks' },
  { id: 'reminders', label: 'Reminders', icon: 'bell' },
  { id: 'stats', label: 'Stats', icon: 'chart' },
  { id: 'chat', label: 'Chat', icon: 'chat' },
];

function go(tab) {
  if (location.hash !== `#${tab}`) location.hash = tab; else render();
}

function render() {
  const root = document.getElementById('app');
  root.removeAttribute('aria-busy');
  delete root.dataset.screen;
  const d = S.data;
  let tab = TABS.some((t) => t.id === S.tab) ? S.tab : 'today';
  if (tab === 'chat' && desktop.matches) tab = 'today';
  root.dataset.tab = tab;

  const mode = S.offline ? 'offline' : d?.mode ?? 'unknown';
  const modeLabel = { running: 'Running', paused: 'Paused', killed: 'Stopped', offline: 'Offline' }[mode] ?? '…';
  const title = TABS.find((t) => t.id === tab).label;
  const add = tab === 'tasks' ? 'task' : tab === 'reminders' ? 'reminder' : null;

  const header = h('header', { class: 'header' },
    h('h1', {}, title),
    add ? h('button', { class: 'icon-btn', 'aria-label': add === 'task' ? 'New task' : 'New reminder', onclick: () => addSheet(add) }, icon('plus')) : null,
    tab === 'stats' && S.stats?.enabled ? h('button', { class: 'icon-btn', 'aria-label': 'Fetch the latest numbers now', onclick: (e) => refreshStats(e.currentTarget) }, icon('refresh')) : null,
    h('button', { class: 'mode', 'data-mode': d?.mode ?? 'unknown', 'data-offline': String(S.offline), 'aria-label': `Status: ${modeLabel}. Open controls`, onclick: controlSheet },
      h('span', { class: 'dot', 'aria-hidden': 'true' }), modeLabel));

  const nav = h('nav', { class: 'tabs', 'aria-label': 'Sections' }, TABS.map((t) =>
    h('a', { class: 'tab', href: `#${t.id}`, 'data-tab': t.id, 'aria-current': t.id === tab ? 'page' : undefined },
      h('span', { class: 'pill-ind' }, icon(t.icon)), t.label)));

  const main = root.querySelector('.main') ?? h('main', { class: 'main', id: 'main' });
  const scroll = main.dataset.tab === tab ? main.scrollTop : 0;
  main.dataset.tab = tab;
  if (tab === 'chat') {
    main.replaceChildren(h('div', { class: 'view' }, chat.el));
  } else if (!d) {
    main.replaceChildren(h('div', { class: 'view' }, h('div', { class: 'section' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }))));
  } else {
    main.replaceChildren(tab === 'tasks' ? viewTasks(d) : tab === 'reminders' ? viewReminders(d) : tab === 'stats' ? viewStats() : viewToday(d));
  }
  main.scrollTop = scroll;

  const parts = [header, main, nav];
  if (desktop.matches) parts.push(h('aside', { class: 'dock', 'aria-label': 'Chat' }, chat.el));
  // Keep the chat element (and what's typed in it) alive across renders.
  root.replaceChildren(...parts);
  chat.setVoice(!!d?.voice?.listen);
}

// ---------- pairing ----------
function deviceName() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Android phone';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Browser';
}

function renderPair() {
  const root = document.getElementById('app');
  root.removeAttribute('aria-busy');
  delete root.dataset.tab;
  root.dataset.screen = 'pair';
  const err = h('div', { class: 'err', role: 'alert' });
  const code = h('input', { class: 'code-input', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, pattern: '[0-9]*', 'aria-label': '6-digit pairing code', placeholder: '······' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Pair this device');
  const submit = async (e) => {
    e?.preventDefault();
    const v = code.value.replace(/\D/g, '');
    if (v.length !== 6) { err.textContent = 'Enter all 6 digits.'; code.focus(); return; }
    btn.disabled = true; err.textContent = '';
    try {
      const r = await api('/api/pair', { method: 'POST', body: { code: v, name: deviceName() } });
      S.token = r.token;
      localStorage.setItem(TOKEN_KEY, r.token);
      S.tab = (location.hash || '#today').slice(1);
      render();
      refresh();
      toast(`Paired as ${r.device.name}`);
    } catch (ex) {
      err.textContent = ex.message; btn.disabled = false; code.select();
    }
  };
  code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); if (code.value.length === 6) submit(); });
  root.replaceChildren(h('div', { class: 'pair' }, h('form', { class: 'pair-card', onsubmit: submit },
    h('img', { class: 'logo', src: '/icons/icon.svg', alt: '' }),
    h('h1', {}, 'Pair with ZAVIO'),
    h('ol', {}, h('li', {}, 'Open Telegram or Discord.'), h('li', {}, 'Send /pair to ZAVIO.'), h('li', {}, 'Type the 6-digit code here.')),
    code, err, btn)));
  setTimeout(() => code.focus(), 50);
}

// ---------- boot ----------
addEventListener('hashchange', () => { S.tab = location.hash.slice(1) || 'today'; render(); if (S.tab === 'stats') loadStats(); });
desktop.addEventListener('change', () => S.token && render());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, POLL_MS);
addEventListener('online', refresh);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined);

S.tab = location.hash.slice(1) || 'today';
if (S.token) { render(); chat.renderAll(); refresh(); } else renderPair();
