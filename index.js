// Gebeta email bot: watches an IMAP inbox and forwards each new email to Telegram.
import 'dotenv/config';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  IMAP_HOST,
  IMAP_PORT = '993',
  IMAP_USER,
  IMAP_PASS,
  TELEGRAM_BOT_TOKEN,
  ADMIN_USERNAME = 'MikaET',
  SEND_ATTACHMENTS = 'true',
} = process.env;

const ADMIN_LINK = `https://t.me/${ADMIN_USERNAME}`;
const DENY_TEXT = `⛔ Sorry, this bot is private.\nPlease contact the admin: ${ADMIN_LINK}`;

// Kept in ./data so Docker can mount it as a volume (admin binding + last UID survive rebuilds).
const STATE_FILE = process.env.STATE_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'state.json');
const POLL_MS = 60_000; // safety poll in case IDLE push is missed
const MAX_BODY = 3000; // Telegram message limit is 4096 chars
const MAX_FILE = 50 * 1024 * 1024; // Telegram bot upload limit

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- state (last forwarded UID, survives restarts) ----------
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// ---------- Telegram ----------
const tgUrl = (method) => `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;

async function tg(method, body, isForm = false, attempt = 1) {
  const res = await fetch(tgUrl(method), {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
  });
  const data = await res.json();
  if (data.ok) return data.result;
  const wait = data.parameters?.retry_after;
  if (wait && attempt <= 3) {
    await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
    return tg(method, body, isForm, attempt + 1);
  }
  throw new Error(`Telegram ${method} failed: ${data.description}`);
}

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function htmlToText(html = '') {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

function fmtDate(d) {
  if (!d) return '';
  const tz = { timeZone: 'Africa/Addis_Ababa' };
  const day = d.toLocaleDateString('en-GB', { ...tz, weekday: 'short', day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString('en-GB', { ...tz, hour: '2-digit', minute: '2-digit' });
  return `${day} · ${time}`;
}

// Real attachments only (skip inline logos/signature images).
const realFiles = (mail) => (mail.attachments || []).filter((a) => a.filename && a.contentDisposition !== 'inline');

// Keep what the sender wrote; drop quoted reply history and "> " lines.
function cleanBody(mail) {
  const raw = (mail.text || htmlToText(mail.html || '')).replace(/\r/g, '');
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (/^On .{5,200}wrote:$/i.test(t) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(t)) break;
    if (t.startsWith('>')) continue;
    out.push(line.trimEnd());
  }
  let body = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY).trimEnd() + ' …';
  return body;
}

function formatEmail(mail) {
  const sender = mail.from?.value?.[0] || {};
  const address = sender.address || '';
  const name = sender.name && sender.name !== address ? sender.name : '';
  const files = realFiles(mail);
  const body = cleanBody(mail);

  const meta = [fmtDate(mail.date), files.length ? `📎 ${files.length} file${files.length > 1 ? 's' : ''}` : '']
    .filter(Boolean)
    .join('  ·  ');

  const lines = [
    mail.subject ? `<b>${esc(mail.subject)}</b>` : '<i>(no subject)</i>',
    '',
    name ? `👤 <b>${esc(name)}</b>` : null,
    address ? `✉️ <code>${esc(address)}</code>` : '✉️ <i>unknown sender</i>',
    meta ? `<i>${esc(meta)}</i>` : null,
    '',
    body ? `<blockquote expandable>${esc(body)}</blockquote>` : '<i>No message text.</i>',
  ];
  if (files.length) {
    lines.push('', ...files.map((a) => `📄 ${esc(a.filename)}  <i>${fmtSize(a.size)}</i>`));
  }
  return lines.filter((l) => l !== null).join('\n');
}

// ---------- access control: only the admin may use the bot ----------
function isAdmin(user) {
  if (!user) return false;
  // Once bound, trust the numeric user ID only (usernames can be changed or taken over).
  if (state.adminId) return user.id === state.adminId;
  return (user.username || '').toLowerCase() === ADMIN_USERNAME.toLowerCase();
}

async function handleUpdate(u) {
  const msg = u.message || u.edited_message || u.my_chat_member;
  if (!msg?.chat) return;
  const chat = msg.chat;
  const user = msg.from;

  if (chat.type === 'private' && isAdmin(user)) {
    if (!state.adminId) {
      state.adminId = user.id;
      state.adminChatId = chat.id;
      saveState(state);
      log(`Admin @${user.username} bound (id ${user.id}).`);
    }
    if (u.message?.text?.startsWith('/start')) {
      await tg('sendMessage', {
        chat_id: chat.id,
        text: `✅ Connected. New emails to ${IMAP_USER} will appear here.`,
      });
    }
    processNew();
    return;
  }

  // Anyone else (or any group/channel): refuse and point to the admin.
  log(`Refused ${chat.type} chat ${chat.id} (@${user?.username || '-'})`);
  if (u.my_chat_member && u.my_chat_member.new_chat_member?.status === 'kicked') return;
  try {
    await tg('sendMessage', { chat_id: chat.id, text: DENY_TEXT, disable_web_page_preview: true });
  } catch {}
  if (chat.type !== 'private') {
    try { await tg('leaveChat', { chat_id: chat.id }); } catch {}
  }
}

async function pollTelegram() {
  let offset = 0;
  // Confirm the token right away; getUpdates long-polls up to 30s before its first answer.
  try {
    await tg('getMe', {});
    health.telegram = true;
  } catch (e) {
    log('Telegram login failed:', e.message);
  }
  for (;;) {
    try {
      const ups = await tg('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'edited_message', 'my_chat_member'],
      });
      health.telegram = true;
      for (const u of ups) {
        offset = u.update_id + 1;
        await handleUpdate(u).catch((e) => log('Update error:', e.message));
      }
    } catch (e) {
      health.telegram = false;
      log('Telegram poll error:', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function forward(mail) {
  const sent = await tg('sendMessage', {
    chat_id: state.adminChatId,
    text: formatEmail(mail),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });

  if (SEND_ATTACHMENTS !== 'true') return;
  const files = realFiles(mail).filter((a) => a.size <= MAX_FILE);
  // Files arrive as a reply to the email, so they stay visually tied to it.
  const reply = JSON.stringify({ message_id: sent.message_id, allow_sending_without_reply: true });

  // Telegram groups 2–10 documents into one album.
  for (let i = 0; i < files.length; i += 10) {
    const chunk = files.slice(i, i + 10);
    const form = new FormData();
    form.append('chat_id', state.adminChatId);
    form.append('reply_parameters', reply);
    try {
      if (chunk.length === 1) {
        const a = chunk[0];
        form.append('document', new Blob([a.content], { type: a.contentType }), a.filename);
        await tg('sendDocument', form, true);
      } else {
        form.append('media', JSON.stringify(chunk.map((_, j) => ({ type: 'document', media: `attach://f${j}` }))));
        chunk.forEach((a, j) => form.append(`f${j}`, new Blob([a.content], { type: a.contentType }), a.filename));
        await tg('sendMediaGroup', form, true);
      }
    } catch (e) {
      log('Attachment send failed:', chunk.map((a) => a.filename).join(', '), e.message);
    }
  }
}

// ---------- IMAP ----------
let state = loadState();
let client;
const health = { imap: false, telegram: false, startedAt: new Date(), lastEmailAt: null };
let busy = false;
let again = false;

async function processNew() {
  // No admin yet: hold emails (lastUid not advanced) until @admin sends /start.
  if (!state.adminChatId || !client?.usable) return;
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  try {
    do {
      again = false;
      const from = (state.lastUid || 0) + 1;
      const msgs = [];
      // Collect first; running other IMAP commands inside a fetch loop deadlocks imapflow.
      for await (const m of client.fetch(`${from}:*`, { uid: true, source: true }, { uid: true })) {
        if (m.uid >= from) msgs.push({ uid: m.uid, source: m.source });
      }
      msgs.sort((a, b) => a.uid - b.uid);
      for (const m of msgs) {
        const mail = await simpleParser(m.source);
        log(`New email uid=${m.uid}: ${mail.subject}`);
        await forward(mail);
        health.lastEmailAt = new Date();
        state.lastUid = m.uid;
        saveState(state);
      }
    } while (again);
  } catch (e) {
    log('Process error:', e.message);
  } finally {
    busy = false;
  }
}

async function connect() {
  client = new ImapFlow({
    host: IMAP_HOST,
    port: Number(IMAP_PORT),
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
  });
  client.on('error', (e) => log('IMAP error:', e.message));

  await client.connect();
  const box = await client.mailboxOpen('INBOX');
  health.imap = true;
  log(`Connected. INBOX has ${box.exists} messages.`);

  // First run or mailbox reset: start from now, don't flood old mail.
  if (!state.lastUid || state.uidValidity !== String(box.uidValidity)) {
    state = { ...state, uidValidity: String(box.uidValidity), lastUid: box.uidNext - 1 };
    saveState(state);
    log(`Starting fresh from uid ${state.lastUid}. Only new emails will be sent.`);
  }

  client.on('exists', () => processNew());
  await processNew(); // catch up on anything received while offline
}

async function run() {
  for (;;) {
    try {
      await connect();
      const timer = setInterval(() => processNew(), POLL_MS);
      await new Promise((resolve) => client.once('close', resolve));
      clearInterval(timer);
      health.imap = false;
      log('Connection closed. Reconnecting in 10s…');
    } catch (e) {
      health.imap = false;
      log('Connect failed:', e.message, '— retry in 10s');
      try { await client?.logout(); } catch {}
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

// ---------- status page / health check (GET /, /health) ----------
// Public, so it shows connection status only: no email contents, addresses or IDs.
function startStatusServer() {
  const port = Number(process.env.PORT || 3000);
  http
    .createServer((req, res) => {
      const ok = health.imap && health.telegram;
      const body = {
        status: ok ? 'ok' : 'degraded',
        mailbox: health.imap ? 'connected' : 'disconnected',
        telegram: health.telegram ? 'connected' : 'disconnected',
        adminLinked: Boolean(state.adminChatId),
        uptimeMinutes: Math.floor((Date.now() - health.startedAt) / 60000),
        lastEmailForwardedAt: health.lastEmailAt,
      };
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body, null, 2));
    })
    .listen(port, () => log(`Status page on :${port}`));
}

// ---------- check mode: `npm run check` ----------
async function check() {
  const c = new ImapFlow({
    host: IMAP_HOST,
    port: Number(IMAP_PORT),
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
  });
  await c.connect();
  const box = await c.mailboxOpen('INBOX');
  console.log(`✅ IMAP login OK. INBOX: ${box.exists} messages, next uid ${box.uidNext}`);
  if (box.exists) {
    const m = await c.fetchOne('*', { envelope: true });
    console.log(`   Latest: "${m.envelope.subject}" from ${m.envelope.from?.[0]?.address}`);
  }
  await c.logout();

  if (!TELEGRAM_BOT_TOKEN) return console.log('⚠️  TELEGRAM_BOT_TOKEN not set yet.');
  const me = await tg('getMe', {});
  console.log(`✅ Telegram bot OK: @${me.username}  (admin: @${ADMIN_USERNAME})`);
  const s = loadState();
  console.log(s.adminChatId ? `✅ Admin bound, chat ${s.adminChatId}` : `⚠️  Admin not bound yet: @${ADMIN_USERNAME} must send /start to @${me.username}`);
}

for (const k of ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASS']) {
  if (!process.env[k]) throw new Error(`Missing ${k} in .env`);
}

// ---------- preview mode: `npm run preview` sends the newest inbox email with the current design ----------
async function preview() {
  if (!state.adminChatId) throw new Error('Admin not bound yet: send /start to the bot first.');
  const c = new ImapFlow({
    host: IMAP_HOST,
    port: Number(IMAP_PORT),
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
  });
  await c.connect();
  await c.mailboxOpen('INBOX');
  const m = await c.fetchOne('*', { source: true });
  await c.logout();
  const mail = await simpleParser(m.source);
  await forward(mail);
  console.log(`✅ Preview sent: "${mail.subject}"`);
}

if (process.argv.includes('--preview')) {
  preview().catch((e) => {
    console.error('❌', e.message);
    process.exit(1);
  });
} else if (process.argv.includes('--check')) {
  check().catch((e) => {
    console.error('❌', e.message);
    process.exit(1);
  });
} else {
  if (!TELEGRAM_BOT_TOKEN) throw new Error('Set TELEGRAM_BOT_TOKEN in .env');
  if (!state.adminChatId) log(`Waiting for @${ADMIN_USERNAME} to send /start to the bot…`);
  startStatusServer();
  pollTelegram();
  run();
}
