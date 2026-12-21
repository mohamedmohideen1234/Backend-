const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ─────────────────────────────
// Telegram Configuration (from Environment Secrets)
// ─────────────────────────────
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const ENV_PARTICIPANT_IDS = String(
  process.env.TELEGRAM_CHAT_IDS ||
  process.env.TELEGRAM_PARTICIPANT_IDS ||
  process.env.TELEGRAM_CHAT_ID ||
  ''
)
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

// Unique IDs parsed from environment secrets
const FALLBACK_CHAT_IDS = [...new Set(ENV_PARTICIPANT_IDS)];

// In-RAM store for participants who started the bot: Map<chatId, { id, name, username, startedAt, source }>
const telegramParticipants = new Map();
let telegramUpdateOffset = 0;
let telegramPollingActive = false;

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const MAX_LOGS = 500;
const VALID_STATUSES = [
  'Pending',
  'Confirmed',
  'Preparing',
  'Out for Delivery',
  'Delivered',
  'Cancelled'
];

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Serve storefront files (index.html, manifest.json, sw.js) from the project root
app.use(express.static(__dirname));

// Ensure data directory and JSON files exist
function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(ORDERS_FILE)) {
    fs.writeFileSync(ORDERS_FILE, '[]', 'utf8');
  }
  if (!fs.existsSync(LOGS_FILE)) {
    fs.writeFileSync(LOGS_FILE, '[]', 'utf8');
  }
}

function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function addLog(level, action, message, meta = null) {
  const logs = readJson(LOGS_FILE);
  const entry = {
    id: `LOG-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    level,
    action,
    message,
    meta
  };
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) {
    logs.length = MAX_LOGS;
  }
  writeJson(LOGS_FILE, logs);
  console.log(`[${entry.timestamp}] [${level}] ${action}: ${message}`);
  return entry;
}

ensureStorage();

// ─────────────────────────────
// Telegram Bot Helpers
// ─────────────────────────────

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getEffectiveParticipants() {
  if (telegramParticipants.size > 0) {
    return {
      source: 'ram',
      participants: Array.from(telegramParticipants.values())
    };
  }

  if (FALLBACK_CHAT_IDS.length > 0) {
    return {
      source: 'env',
      participants: FALLBACK_CHAT_IDS.map((id) => ({
        id,
        name: 'Environment Secret',
        username: '',
        startedAt: null,
        source: 'env'
      }))
    };
  }

  return {
    source: 'none',
    participants: []
  };
}

async function telegramApi(method, payload = null) {
  if (!TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;
  const options = payload
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    : { method: 'GET' };

  const res = await fetch(url, options);
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error on ${method}`);
  }
  return data.result;
}

async function sendTelegramMessage(chatId, htmlText) {
  return telegramApi('sendMessage', {
    chat_id: chatId,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
}

function formatOrderTelegramMessage(order) {
  const itemsText = (order.items || [])
    .map((i) => {
      const addonText = Array.isArray(i.addons) && i.addons.length
        ? ` (${escapeHtml(i.addons.join(', '))})`
        : '';
      const lineTotal =
        Number.isFinite(Number(i.lineTotal)) && Number(i.lineTotal) > 0
          ? Number(i.lineTotal)
          : (Number(i.price) || 0) * (Number(i.qty) || 1);
      return `• ${escapeHtml(i.name)}${addonText} × ${Number(i.qty) || 1} — ₹${lineTotal.toLocaleString('en-IN')}`;
    })
    .join('\n');

  const timeText = new Date(order.createdAt).toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata'
  });

  const lines = [
    `<b>🍛 New Order — Halal Foods</b>`,
    ``,
    `<b>Order ID:</b> #${escapeHtml(order.orderId)}`,
    order.restaurantName ? `<b>Restaurant:</b> ${escapeHtml(order.restaurantName)}` : null,
    `<b>Status:</b> ${escapeHtml(order.status)}`,
    `<b>Payment:</b> ${escapeHtml(order.paymentMethod)}`,
    `<b>Total:</b> ₹${Number(order.total || 0).toLocaleString('en-IN')}`,
    order.couponCode ? `<b>Coupon:</b> ${escapeHtml(order.couponCode)} (−₹${Number(order.discount || 0).toLocaleString('en-IN')})` : null,
    ``,
    `<b>Customer:</b> ${escapeHtml(order.customer?.name)}`,
    `<b>Phone:</b> ${escapeHtml(order.customer?.phone)}`,
    `<b>Address:</b> ${escapeHtml(order.customer?.address)}`,
    order.customer?.note ? `<b>Note:</b> ${escapeHtml(order.customer.note)}` : null,
    ``,
    `<b>Items:</b>`,
    itemsText,
    ``,
    `<b>Time:</b> ${escapeHtml(timeText)}`
  ].filter((line) => line !== null);

  return lines.join('\n');
}

async function notifyAllParticipantsOfOrder(order) {
  if (!TELEGRAM_BOT_TOKEN) {
    addLog(
      'WARN',
      'TELEGRAM_SKIPPED',
      `Skipped Telegram alert for #${order.orderId}: TELEGRAM_BOT_TOKEN is not set.`
    );
    return;
  }

  const { source, participants } = getEffectiveParticipants();
  if (participants.length === 0) {
    addLog(
      'WARN',
      'TELEGRAM_NO_RECIPIENTS',
      `Skipped Telegram alert for #${order.orderId}: no participants in RAM and no TELEGRAM_CHAT_IDS secret set.`
    );
    return;
  }

  const message = formatOrderTelegramMessage(order);
  const results = await Promise.allSettled(
    participants.map((p) => sendTelegramMessage(p.id, message))
  );

  let sentCount = 0;
  let failedCount = 0;
  results.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      sentCount += 1;
    } else {
      failedCount += 1;
      addLog(
        'ERROR',
        'TELEGRAM_SEND_FAILED',
        `Failed to send #${order.orderId} to chat ID ${participants[idx].id}: ${result.reason?.message || result.reason}`
      );
    }
  });

  addLog(
    failedCount === 0 ? 'INFO' : 'WARN',
    'TELEGRAM_ORDER_SENT',
    `Order #${order.orderId} alert sent to ${sentCount}/${participants.length} recipient(s) (source: ${source}).`
  );
}

function registerParticipantFromMessage(msg) {
  if (!msg || !msg.chat || msg.chat.id === undefined || msg.chat.id === null) return;
  const id = String(msg.chat.id);
  const fullName =
    [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ').trim() ||
    msg.chat.title ||
    'Telegram User';
  const username = msg.chat.username ? `@${msg.chat.username}` : '';
  const isNew = !telegramParticipants.has(id);

  telegramParticipants.set(id, {
    id,
    name: fullName,
    username,
    startedAt: telegramParticipants.get(id)?.startedAt || new Date().toISOString(),
    source: 'bot'
  });

  if (isNew) {
    addLog(
      'INFO',
      'TELEGRAM_PARTICIPANT_JOINED',
      `Participant ${fullName}${username ? ` (${username})` : ''} [${id}] started the bot and was saved in RAM.`
    );
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollTelegramUpdates() {
  if (!TELEGRAM_BOT_TOKEN) {
    addLog('WARN', 'TELEGRAM_DISABLED', 'TELEGRAM_BOT_TOKEN not found in environment secrets. Bot polling disabled.');
    return;
  }

  telegramPollingActive = true;
  addLog(
    'INFO',
    'TELEGRAM_POLLING_STARTED',
    `Telegram bot polling started. Fallback env IDs configured: ${FALLBACK_CHAT_IDS.length}.`
  );

  while (telegramPollingActive) {
    try {
      const updates = await telegramApi('getUpdates', {
        offset: telegramUpdateOffset,
        timeout: 25,
        allowed_updates: ['message']
      });

      if (Array.isArray(updates)) {
        for (const update of updates) {
          telegramUpdateOffset = Math.max(telegramUpdateOffset, update.update_id + 1);
          const msg = update.message;
          if (!msg || !msg.text) continue;

          const text = msg.text.trim();
          if (/^\/start(@\w+)?(\s|$)/i.test(text)) {
            registerParticipantFromMessage(msg);
            const chatId = String(msg.chat.id);
            try {
              await sendTelegramMessage(
                chatId,
                `<b>✅ Connected to Halal Foods Alerts</b>\n\nYour chat ID <code>${escapeHtml(chatId)}</code> has been saved. You will now receive a message for every new food order.`
              );
            } catch (err) {
              addLog('WARN', 'TELEGRAM_WELCOME_FAILED', `Could not reply to /start for ${chatId}: ${err.message}`);
            }
          }
        }
      }
    } catch (err) {
      addLog('ERROR', 'TELEGRAM_POLL_ERROR', `Telegram polling error: ${err.message}`);
      await delay(5000);
    }
  }
}

// ─────────────────────────────
// API Endpoints
// ─────────────────────────────

app.get('/api/health', (req, res) => {
  const { source, participants } = getEffectiveParticipants();
  res.json({
    ok: true,
    service: 'Halal Foods Order Backend',
    timestamp: new Date().toISOString(),
    telegram: {
      configured: Boolean(TELEGRAM_BOT_TOKEN),
      polling: telegramPollingActive,
      source,
      recipientCount: participants.length
    }
  });
});

app.get('/api/telegram/participants', (req, res) => {
  const { source, participants } = getEffectiveParticipants();
  res.json({
    configured: Boolean(TELEGRAM_BOT_TOKEN),
    polling: telegramPollingActive,
    source,
    ramCount: telegramParticipants.size,
    envFallbackCount: FALLBACK_CHAT_IDS.length,
    participants
  });
});

app.post('/api/telegram/test', async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) {
    return res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN is not set in environment secrets.' });
  }
  const { source, participants } = getEffectiveParticipants();
  if (participants.length === 0) {
    return res.status(400).json({
      error: 'No participants found in RAM or environment secrets (TELEGRAM_CHAT_IDS).'
    });
  }

  const testMsg = `<b>🔔 Halal Foods Test Alert</b>\nTelegram notifications are connected and working!\n<b>Source:</b> ${escapeHtml(source)}`;
  const results = await Promise.allSettled(
    participants.map((p) => sendTelegramMessage(p.id, testMsg))
  );

  const sent = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.length - sent;

  addLog(
    failed === 0 ? 'INFO' : 'WARN',
    'TELEGRAM_TEST_SENT',
    `Test alert sent to ${sent}/${participants.length} recipient(s) (source: ${source}).`
  );

  res.json({ ok: failed === 0, sent, failed, source });
});

app.get('/api/orders', (req, res) => {
  const orders = readJson(ORDERS_FILE);
  res.json({ orders });
});

app.post('/api/orders', (req, res) => {
  const {
    customer,
    items,
    total,
    paymentMethod,
    orderId,
    restaurantName,
    couponCode,
    discount,
    delivery,
    platform,
    gst
  } = req.body || {};

  const name = customer && typeof customer.name === 'string' ? customer.name.trim() : '';
  const phone = customer && typeof customer.phone === 'string' ? customer.phone.trim() : '';
  const address = customer && typeof customer.address === 'string' ? customer.address.trim() : '';
  const note = customer && typeof customer.note === 'string' ? customer.note.trim() : '';
  const pay = typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim() : 'UPI / GPay';

  if (!name || !phone || !address) {
    addLog('WARN', 'ORDER_REJECTED', 'Missing customer name, phone, or address.');
    return res.status(400).json({ error: 'Customer name, phone, and address are required.' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    addLog('WARN', 'ORDER_REJECTED', `Empty item list from customer "${name}".`);
    return res.status(400).json({ error: 'Order must contain at least one item.' });
  }

  const normalizedItems = items
    .map((item) => ({
      id: item.id ?? null,
      name: String(item.name || 'Dish').trim(),
      price: Number(item.price) || 0,
      qty: Math.max(1, Number(item.qty) || 1),
      addons: Array.isArray(item.addons) ? item.addons.map(String) : [],
      lineTotal: Number.isFinite(Number(item.lineTotal)) && Number(item.lineTotal) > 0
        ? Number(item.lineTotal)
        : (Number(item.price) || 0) * Math.max(1, Number(item.qty) || 1)
    }))
    .filter((item) => item.name);

  const computedTotal = normalizedItems.reduce((sum, item) => sum + item.lineTotal, 0);
  const finalTotal = Number.isFinite(Number(total)) && Number(total) > 0 ? Number(total) : computedTotal;

  const newOrder = {
    orderId:
      typeof orderId === 'string' && orderId.trim()
        ? orderId.trim().replace(/^#/, '')
        : `HF-${Math.floor(100000 + Math.random() * 900000)}`,
    createdAt: new Date().toISOString(),
    status: 'Pending',
    restaurantName: typeof restaurantName === 'string' ? restaurantName.trim() : '',
    customer: { name, phone, address, note },
    items: normalizedItems,
    couponCode: typeof couponCode === 'string' ? couponCode.trim() : '',
    discount: Number(discount) || 0,
    delivery: Number(delivery) || 0,
    platform: Number(platform) || 0,
    gst: Number(gst) || 0,
    total: finalTotal,
    paymentMethod: pay
  };

  const orders = readJson(ORDERS_FILE);
  orders.unshift(newOrder);
  writeJson(ORDERS_FILE, orders);

  addLog(
    'INFO',
    'ORDER_PLACED',
    `Order #${newOrder.orderId} placed by ${name} (${phone}) for ₹${finalTotal.toLocaleString('en-IN')}.`,
    {
      orderId: newOrder.orderId,
      restaurantName: newOrder.restaurantName || 'Halal Foods',
      itemCount: normalizedItems.reduce((s, i) => s + i.qty, 0),
      paymentMethod: pay
    }
  );

  // Send Telegram alert asynchronously without blocking checkout response
  notifyAllParticipantsOfOrder(newOrder).catch((err) => {
    addLog('ERROR', 'TELEGRAM_UNEXPECTED_ERROR', `Failed to dispatch order alert #${newOrder.orderId}: ${err.message}`);
  });

  return res.status(201).json({ ok: true, order: newOrder });
});

app.patch('/api/orders/:orderId/status', (req, res) => {
  const targetId = String(req.params.orderId || '').trim();
  const nextStatus = req.body && typeof req.body.status === 'string' ? req.body.status.trim() : '';

  if (!VALID_STATUSES.includes(nextStatus)) {
    return res.status(400).json({ error: `Status must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  const orders = readJson(ORDERS_FILE);
  const order = orders.find((o) => o.orderId === targetId);
  if (!order) {
    return res.status(404).json({ error: 'Order not found.' });
  }

  const prevStatus = order.status;
  order.status = nextStatus;
  order.updatedAt = new Date().toISOString();
  writeJson(ORDERS_FILE, orders);

  addLog('INFO', 'STATUS_UPDATED', `Order #${order.orderId} changed from ${prevStatus} to ${nextStatus}.`);
  return res.json({ ok: true, order });
});

app.delete('/api/orders/:orderId', (req, res) => {
  const targetId = String(req.params.orderId || '').trim();
  const orders = readJson(ORDERS_FILE);
  const idx = orders.findIndex((o) => o.orderId === targetId);

  if (idx === -1) {
    return res.status(404).json({ error: 'Order not found.' });
  }

  const [removed] = orders.splice(idx, 1);
  writeJson(ORDERS_FILE, orders);

  addLog('WARN', 'ORDER_DELETED', `Order #${removed.orderId} (${removed.customer.name}) was deleted.`);
  return res.json({ ok: true });
});

app.get('/api/logs', (req, res) => {
  const logs = readJson(LOGS_FILE);
  res.json({ logs });
});

app.delete('/api/logs', (req, res) => {
  writeJson(LOGS_FILE, []);
  addLog('INFO', 'LOGS_CLEARED', 'Activity logs were cleared from the admin website.');
  res.json({ ok: true });
});

// ─────────────────────────────
// Admin Orders & Logs Website
// ─────────────────────────────

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Halal Foods — Orders &amp; Logs Dashboard</title>
  <style>
    :root {
      --bg: #f5f6f8;
      --surface: #ffffff;
      --elevated: #fafbfc;
      --orange: #fc8019;
      --orange-dark: #e86f0c;
      --green: #1ba672;
      --ink: #111827;
      --text: #374151;
      --soft: #6b7280;
      --border: #e5e7eb;
      --amber: #d97706;
      --red: #dc2626;
      --blue: #2563eb;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--ink); min-height: 100vh; }
    header {
      background: linear-gradient(135deg, #fc8019 0%, #ea580c 100%);
      color: #fff;
      padding: 16px 20px;
      box-shadow: 0 4px 16px rgba(234, 88, 12, 0.25);
    }
    .header-inner {
      max-width: 1240px;
      margin: 0 auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .mark {
      width: 40px; height: 40px; border-radius: 11px;
      background: #fff;
      color: var(--orange-dark); font-weight: 900; display: grid; place-items: center;
      font-size: 0.95rem;
    }
    h1 { font-size: 1.2rem; font-weight: 900; }
    .sub { font-size: 0.78rem; color: rgba(255, 255, 255, 0.92); }
    .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .btn {
      background: rgba(255, 255, 255, 0.18);
      border: 1px solid rgba(255, 255, 255, 0.35);
      color: #fff;
      padding: 7px 13px;
      border-radius: 10px;
      font-size: 0.8rem;
      font-weight: 700;
      cursor: pointer;
      text-decoration: none;
    }
    .panel .btn {
      background: #fff;
      border-color: var(--border);
      color: var(--ink);
    }
    .btn-primary {
      background: var(--orange) !important;
      border-color: var(--orange) !important;
      color: #fff !important;
    }
    header .btn-primary {
      background: #111827 !important;
      border-color: #111827 !important;
    }
    .btn-danger {
      background: #fef2f2 !important;
      border-color: #fecaca !important;
      color: var(--red) !important;
    }
    main { max-width: 1240px; margin: 0 auto; padding: 18px 20px 40px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 14px 16px;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.04);
    }
    .kpi-label { font-size: 0.76rem; color: var(--soft); font-weight: 600; }
    .kpi-val { font-size: 1.55rem; font-weight: 900; margin-top: 4px; color: var(--ink); }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      margin-bottom: 18px;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.04);
    }
    .panel-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .panel-head h2 { font-size: 1.02rem; font-weight: 800; color: var(--ink); }
    .filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, select {
      background: var(--elevated);
      border: 1px solid var(--border);
      color: var(--ink);
      padding: 7px 11px;
      border-radius: 9px;
      font-size: 0.82rem;
      outline: none;
    }
    input:focus, select:focus { border-color: var(--orange); background: #fff; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; min-width: 820px; }
    th, td {
      text-align: left;
      padding: 10px 10px;
      border-bottom: 1px solid var(--border);
      font-size: 0.83rem;
      vertical-align: top;
    }
    th { color: var(--soft); font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.4px; }
    .muted { color: var(--soft); font-size: 0.76rem; margin-top: 2px; }
    .item-line { margin-bottom: 3px; }
    .badge {
      display: inline-block;
      font-size: 0.7rem;
      font-weight: 800;
      padding: 2px 7px;
      border-radius: 6px;
    }
    .INFO, .RAM { background: #ecfdf5; color: #047857; }
    .WARN { background: #fffbeb; color: #b45309; }
    .ERROR { background: #fef2f2; color: #b91c1c; }
    .ENV { background: #eff6ff; color: #1d4ed8; }
    .log-list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; }
    .log-row {
      background: var(--elevated);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 12px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      font-size: 0.82rem;
    }
    .empty { color: var(--soft); font-size: 0.86rem; padding: 12px 0; }
    .del-btn {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: var(--red);
      padding: 4px 9px;
      border-radius: 7px;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
    }
    .tg-status {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
      margin-bottom: 12px;
      font-size: 0.82rem;
    }
    .tg-list {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 10px;
    }
    .tg-card {
      background: var(--elevated);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .tg-id-row {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.82rem;
      color: var(--text);
    }
    .copy-btn {
      background: #fff;
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 8px;
      padding: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .copy-btn:hover { background: #fff7ed; border-color: var(--orange); color: var(--orange-dark); }
    .copy-btn.copied { background: #ecfdf5; border-color: var(--green); color: var(--green); }
    .tg-note { font-size: 0.78rem; color: var(--soft); margin-top: 8px; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <div class="mark">HF</div>
        <div>
          <h1>Halal Foods — Orders &amp; Logs Dashboard</h1>
          <div class="sub">Live customer food orders, Telegram alerts &amp; server activity log</div>
        </div>
      </div>
      <div class="actions">
        <a class="btn" href="/">Open Store</a>
        <label style="font-size:0.78rem; display:flex; align-items:center; gap:5px; cursor:pointer;">
          <input id="auto-refresh" type="checkbox" checked /> Auto-refresh (5s)
        </label>
        <button class="btn btn-primary" type="button" onclick="loadAll()">Refresh</button>
      </div>
    </div>
  </header>

  <main>
    <section class="kpis">
      <div class="kpi"><div class="kpi-label">Total Orders</div><div class="kpi-val" id="kpi-orders">0</div></div>
      <div class="kpi"><div class="kpi-label">Pending Orders</div><div class="kpi-val" id="kpi-pending">0</div></div>
      <div class="kpi"><div class="kpi-label">Total Revenue</div><div class="kpi-val" id="kpi-revenue">₹0</div></div>
      <div class="kpi"><div class="kpi-label">Telegram Recipients</div><div class="kpi-val" id="kpi-tg">0</div></div>
      <div class="kpi"><div class="kpi-label">Log Events</div><div class="kpi-val" id="kpi-logs">0</div></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Telegram Bot Participants (RAM)</h2>
        <div class="filters">
          <button class="btn" type="button" onclick="copyAllParticipantIds()">Copy All IDs</button>
          <button class="btn btn-primary" type="button" onclick="sendTestAlert()">Send Test Alert</button>
        </div>
      </div>
      <div class="tg-status" id="tg-status"></div>
      <div id="tg-container"></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Orders &amp; Customer Details</h2>
        <div class="filters">
          <input id="search-box" type="search" placeholder="Search order ID, name, phone, dish..." oninput="renderOrders()" />
          <select id="status-filter" onchange="renderOrders()">
            <option value="All">All Statuses</option>
            <option value="Pending">Pending</option>
            <option value="Confirmed">Confirmed</option>
            <option value="Preparing">Preparing</option>
            <option value="Out for Delivery">Out for Delivery</option>
            <option value="Delivered">Delivered</option>
            <option value="Cancelled">Cancelled</option>
          </select>
        </div>
      </div>
      <div class="table-wrap" id="orders-container"></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Activity Log</h2>
        <button class="btn btn-danger" type="button" onclick="clearLogs()">Clear Logs</button>
      </div>
      <div class="log-list" id="logs-container"></div>
    </section>
  </main>

  <script>
    const STATUSES = ['Pending', 'Confirmed', 'Preparing', 'Out for Delivery', 'Delivered', 'Cancelled'];
    const COPY_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    const CHECK_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';

    let allOrders = [];
    let allLogs = [];
    let tgState = { configured: false, polling: false, source: 'none', participants: [], ramCount: 0, envFallbackCount: 0 };

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    }

    async function copyText(text, btn) {
      try {
        await navigator.clipboard.writeText(text);
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      if (btn) {
        btn.classList.add('copied');
        const original = btn.innerHTML;
        btn.innerHTML = CHECK_ICON;
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.innerHTML = original;
        }, 1400);
      }
    }

    function copyAllParticipantIds() {
      const ids = (tgState.participants || []).map((p) => p.id).join(',');
      if (!ids) {
        alert('No Telegram participant IDs to copy yet.');
        return;
      }
      copyText(ids);
      alert('Copied participant IDs: ' + ids);
    }

    async function sendTestAlert() {
      const res = await fetch('/api/telegram/test', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to send test alert.');
      } else {
        alert('Test alert sent to ' + data.sent + ' recipient(s) (source: ' + data.source + ').');
      }
      loadAll();
    }

    async function loadAll() {
      try {
        const [ordersRes, logsRes, tgRes] = await Promise.all([
          fetch('/api/orders'),
          fetch('/api/logs'),
          fetch('/api/telegram/participants')
        ]);
        const ordersData = await ordersRes.json();
        const logsData = await logsRes.json();
        const tgData = await tgRes.json();

        allOrders = Array.isArray(ordersData.orders) ? ordersData.orders : [];
        allLogs = Array.isArray(logsData.logs) ? logsData.logs : [];
        tgState = tgData || tgState;

        renderKpis();
        renderTelegram();
        renderOrders();
        renderLogs();
      } catch (err) {
        console.error('Failed to load dashboard data:', err);
      }
    }

    function renderKpis() {
      const pending = allOrders.filter((o) => o.status === 'Pending').length;
      const revenue = allOrders
        .filter((o) => o.status !== 'Cancelled')
        .reduce((sum, o) => sum + (Number(o.total) || 0), 0);
      document.getElementById('kpi-orders').textContent = allOrders.length;
      document.getElementById('kpi-pending').textContent = pending;
      document.getElementById('kpi-revenue').textContent = '₹' + revenue.toLocaleString('en-IN');
      document.getElementById('kpi-tg').textContent = (tgState.participants || []).length;
      document.getElementById('kpi-logs').textContent = allLogs.length;
    }

    function renderTelegram() {
      const statusEl = document.getElementById('tg-status');
      const container = document.getElementById('tg-container');
      const tokenBadge = tgState.configured
        ? '<span class="badge INFO">BOT TOKEN SET</span>'
        : '<span class="badge ERROR">BOT TOKEN MISSING</span>';
      const sourceBadge =
        tgState.source === 'ram'
          ? '<span class="badge RAM">SOURCE: RAM</span>'
          : tgState.source === 'env'
          ? '<span class="badge ENV">SOURCE: ENV SECRET FALLBACK</span>'
          : '<span class="badge WARN">NO RECIPIENTS</span>';

      statusEl.innerHTML =
        tokenBadge +
        sourceBadge +
        '<span class="muted">RAM participants: ' + Number(tgState.ramCount || 0) +
        ' • Env fallback IDs: ' + Number(tgState.envFallbackCount || 0) + '</span>';

      const list = tgState.participants || [];
      if (list.length === 0) {
        container.innerHTML =
          '<div class="empty">No participants found in RAM or environment secrets. Ask users to open your Telegram bot and tap <strong>/start</strong>, or set <code>TELEGRAM_CHAT_IDS</code> in your environment secrets.</div>';
        return;
      }

      const cards = list.map((p) => {
        const badge = p.source === 'env'
          ? '<span class="badge ENV">ENV</span>'
          : '<span class="badge RAM">RAM</span>';
        const subLine = p.username
          ? '<div class="muted">' + esc(p.username) + '</div>'
          : p.startedAt
          ? '<div class="muted">Started ' + esc(fmtTime(p.startedAt)) + '</div>'
          : '<div class="muted">From TELEGRAM_CHAT_IDS</div>';
        return (
          '<div class="tg-card">' +
            '<div>' +
              '<div><strong>' + esc(p.name) + '</strong> ' + badge + '</div>' +
              subLine +
              '<div class="tg-id-row"><span>ID: ' + esc(p.id) + '</span></div>' +
            '</div>' +
            '<button class="copy-btn" type="button" title="Copy chat ID" onclick="copyText(\\'' + esc(p.id) + '\\', this)">' +
              COPY_ICON +
            '</button>' +
          '</div>'
        );
      }).join('');

      container.innerHTML =
        '<div class="tg-list">' + cards + '</div>' +
        '<div class="tg-note">Tip: Copy these IDs into your <code>TELEGRAM_CHAT_IDS</code> environment secret (comma-separated) so alerts keep working even after a server restart.</div>';
    }

    function renderOrders() {
      const q = document.getElementById('search-box').value.trim().toLowerCase();
      const status = document.getElementById('status-filter').value;
      const filtered = allOrders.filter((o) => {
        const statusOk = status === 'All' || o.status === status;
        const text = [
          o.orderId,
          o.restaurantName,
          o.customer?.name,
          o.customer?.phone,
          o.customer?.address,
          ...(o.items || []).map((i) => i.name)
        ].join(' ').toLowerCase();
        return statusOk && text.includes(q);
      });

      const container = document.getElementById('orders-container');
      if (filtered.length === 0) {
        container.innerHTML = '<div class="empty">No food orders found yet.</div>';
        return;
      }

      const rows = filtered.map((o) => {
        const itemsHtml = (o.items || [])
          .map((i) => {
            const addons = Array.isArray(i.addons) && i.addons.length
              ? '<div class="muted">+ ' + esc(i.addons.join(', ')) + '</div>'
              : '';
            return '<div class="item-line">' + esc(i.name) + ' × ' + esc(i.qty) + addons + '</div>';
          })
          .join('');
        const options = STATUSES.map(
          (s) => '<option value="' + s + '"' + (o.status === s ? ' selected' : '') + '>' + s + '</option>'
        ).join('');
        const noteHtml = o.customer?.note
          ? '<div class="muted">Note: ' + esc(o.customer.note) + '</div>'
          : '';
        const restHtml = o.restaurantName
          ? '<div class="muted">' + esc(o.restaurantName) + '</div>'
          : '';
        return '<tr>' +
          '<td><strong>#' + esc(o.orderId) + '</strong>' + restHtml + '<div class="muted">' + esc(fmtTime(o.createdAt)) + '</div></td>' +
          '<td><strong>' + esc(o.customer?.name) + '</strong><div class="muted">' + esc(o.customer?.phone) + '</div><div class="muted">' + esc(o.customer?.address) + '</div>' + noteHtml + '</td>' +
          '<td>' + itemsHtml + '</td>' +
          '<td><strong>₹' + Number(o.total || 0).toLocaleString('en-IN') + '</strong><div class="muted">' + esc(o.paymentMethod) + '</div>' + (o.couponCode ? '<div class="muted">Coupon: ' + esc(o.couponCode) + '</div>' : '') + '</td>' +
          '<td><select onchange="updateStatus(\\'' + esc(o.orderId) + '\\', this.value)">' + options + '</select></td>' +
          '<td><button class="del-btn" type="button" onclick="deleteOrder(\\'' + esc(o.orderId) + '\\')">Delete</button></td>' +
        '</tr>';
      }).join('');

      container.innerHTML =
        '<table><thead><tr>' +
        '<th>Order</th><th>Customer</th><th>Items</th><th>Total &amp; Payment</th><th>Status</th><th>Action</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table>';
    }

    function renderLogs() {
      const container = document.getElementById('logs-container');
      if (allLogs.length === 0) {
        container.innerHTML = '<div class="empty">No log events yet.</div>';
        return;
      }
      container.innerHTML = allLogs.map((l) =>
        '<div class="log-row">' +
          '<div><span class="badge ' + esc(l.level) + '">' + esc(l.level) + '</span> <strong>' + esc(l.action) + '</strong> — ' + esc(l.message) + '</div>' +
          '<div class="muted" style="white-space:nowrap;">' + esc(fmtTime(l.timestamp)) + '</div>' +
        '</div>'
      ).join('');
    }

    async function updateStatus(orderId, status) {
      await fetch('/api/orders/' + encodeURIComponent(orderId) + '/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      loadAll();
    }

    async function deleteOrder(orderId) {
      if (!confirm('Delete order #' + orderId + '?')) return;
      await fetch('/api/orders/' + encodeURIComponent(orderId), { method: 'DELETE' });
      loadAll();
    }

    async function clearLogs() {
      if (!confirm('Clear all activity logs?')) return;
      await fetch('/api/logs', { method: 'DELETE' });
      loadAll();
    }

    loadAll();
    setInterval(() => {
      if (document.getElementById('auto-refresh').checked) {
        loadAll();
      }
    }, 5000);
  </script>
</body>
</html>`;

// Serve storefront index.html if present; otherwise fall back to admin dashboard
app.get('/', (req, res) => {
  const indexPath = path.join(__dirname, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(ADMIN_HTML);
});

app.get('/admin', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(ADMIN_HTML);
});

app.listen(PORT, '0.0.0.0', () => {
  addLog('INFO', 'SERVER_STARTED', `Halal Foods backend running on http://localhost:${PORT} (Admin: /admin)`);
  pollTelegramUpdates();
});
