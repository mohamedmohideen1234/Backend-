const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ORDERS_FILE = path.join(__dirname, 'orders.json');

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();

// IN-MEMORY (RAM) PARTICIPANT STORE
// Key: string chatId -> Value: { chatId, username, firstName, type, startedAt, source }
const ramParticipants = new Map();
const seenUpdateIds = new Set();

function parseEnvParticipantIds() {
  const raw = [
    process.env.TELEGRAM_PARTICIPANT_IDS || '',
    process.env.TELEGRAM_CHAT_ID || '',
  ].join(',');

  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

function registerParticipant(chat, source = 'bot') {
  if (!chat || chat.id === undefined || chat.id === null) return null;
  const chatId = String(chat.id).trim();
  if (!chatId) return null;

  const existing = ramParticipants.get(chatId);
  const record = {
    chatId,
    username: chat.username ? `@${chat.username}` : (existing?.username || ''),
    firstName: chat.first_name || chat.title || existing?.firstName || 'Participant',
    type: chat.type || existing?.type || 'private',
    startedAt: existing?.startedAt || new Date().toISOString(),
    source,
  };
  ramParticipants.set(chatId, record);
  return record;
}

// Seed RAM with env fallback IDs at boot (still tracked separately as 'env')
function seedEnvParticipantsInRam() {
  for (const id of parseEnvParticipantIds()) {
    if (!ramParticipants.has(id)) {
      ramParticipants.set(id, {
        chatId: id,
        username: '',
        firstName: 'Env Secret Participant',
        type: 'env',
        startedAt: new Date().toISOString(),
        source: 'env',
      });
    }
  }
}
seedEnvParticipantsInRam();

function getRecipientsForBroadcast() {
  const liveStarted = Array.from(ramParticipants.values()).filter((p) => p.source !== 'env');
  if (liveStarted.length > 0) {
    return {
      ids: liveStarted.map((p) => p.chatId),
      source: 'ram',
    };
  }
  const envIds = parseEnvParticipantIds();
  return {
    ids: envIds,
    source: envIds.length > 0 ? 'env' : 'none',
  };
}

function readOrders() {
  if (!fs.existsSync(ORDERS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveOrders(orders) {
  try {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2));
  } catch (err) {
    console.warn('Could not persist orders.json:', err.message);
  }
}

function escapeMarkdown(text = '') {
  return String(text).replace(/([_*`\[])/g, '\\$1');
}

async function sendTelegramMessage(chatId, text) {
  if (!BOT_TOKEN) {
    return { chatId, ok: false, error: 'TELEGRAM_BOT_TOKEN missing' };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'Markdown',
      }),
    });
    const data = await res.json();
    return { chatId, ok: Boolean(data.ok), error: data.description || null };
  } catch (err) {
    return { chatId, ok: false, error: err.message };
  }
}

async function handleTelegramUpdate(update) {
  if (!update || typeof update.update_id !== 'number') return;
  if (seenUpdateIds.has(update.update_id)) return;
  seenUpdateIds.add(update.update_id);
  if (seenUpdateIds.size > 5000) {
    const first = seenUpdateIds.values().next().value;
    seenUpdateIds.delete(first);
  }

  const msg = update.message || update.edited_message || update.my_chat_member?.chat;
  const chat = update.message?.chat || update.edited_message?.chat || update.my_chat_member?.chat;
  const text = (update.message?.text || '').trim();

  if (chat && (text === '/start' || text.startsWith('/start ') || update.my_chat_member)) {
    const record = registerParticipant(chat, 'bot');
    if (record && BOT_TOKEN && update.message?.chat) {
      await sendTelegramMessage(
        record.chatId,
        `Subscribed to *Halal Foods* sale alerts. Your Chat ID is \`${record.chatId}\`.`
      );
    }
  }
}

// Optional long-polling fallback (disabled automatically if a webhook is active)
let pollingTimer = null;
let pollingOffset = 0;

async function pollTelegramUpdates() {
  if (!BOT_TOKEN) return;
  try {
    const infoRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo`);
    const info = await infoRes.json();
    if (info.ok && info.result && info.result.url) {
      return; // Webhook is active; do not call getUpdates
    }

    const res = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?offset=${pollingOffset}&timeout=0`
    );
    const data = await res.json();
    if (data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        pollingOffset = Math.max(pollingOffset, update.update_id + 1);
        await handleTelegramUpdate(update);
      }
    }
  } catch (err) {
    console.warn('Telegram polling error:', err.message);
  }
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Webhook endpoint for Telegram /start updates
app.post('/api/telegram/webhook', async (req, res) => {
  if (WEBHOOK_SECRET) {
    const header = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    const a = Buffer.from(header);
    const b = Buffer.from(WEBHOOK_SECRET);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Invalid webhook secret' });
    }
  }
  await handleTelegramUpdate(req.body);
  res.json({ ok: true });
});

function checkAdminAuth(req, res, next) {
  const pass = req.headers['x-admin-password'];
  if (pass !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Place order + broadcast to all participants (RAM first, else ENV fallback)
app.post('/api/orders', async (req, res) => {
  const {
    orderId,
    restaurantName,
    customer,
    paymentMethod,
    items,
    subtotal,
    deliveryFee,
    discount,
    total,
  } = req.body || {};

  if (!customer?.name || !customer?.phone || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Missing required order fields' });
  }

  const order = {
    orderId: orderId || `HF-${Date.now().toString().slice(-6)}`,
    restaurantName: restaurantName || 'Halal Foods Partner',
    customer,
    paymentMethod: paymentMethod || 'Cash on Delivery',
    items,
    subtotal: Number(subtotal) || 0,
    deliveryFee: Number(deliveryFee) || 0,
    discount: Number(discount) || 0,
    total: Number(total) || 0,
    status: 'Pending',
    createdAt: new Date().toISOString(),
  };

  const orders = readOrders();
  orders.unshift(order);
  saveOrders(orders);

  const { ids, source } = getRecipientsForBroadcast();
  const itemsLines = items
    .map((i) => `• ${escapeMarkdown(i.name)} x${i.qty} — ₹${Number(i.price) * Number(i.qty)}`)
    .join('\n');

  const saleMessage = [
    `*NEW SALE / ORDER*`,
    `Order ID: \`${escapeMarkdown(order.orderId)}\``,
    `Restaurant: ${escapeMarkdown(order.restaurantName)}`,
    `Customer: ${escapeMarkdown(order.customer.name)} (${escapeMarkdown(order.customer.phone)})`,
    `Address: ${escapeMarkdown(order.customer.address || 'N/A')}`,
    `Payment: ${escapeMarkdown(order.paymentMethod)}`,
    ``,
    itemsLines,
    ``,
    `Subtotal: ₹${order.subtotal} | Delivery: ₹${order.deliveryFee} | Discount: -₹${order.discount}`,
    `*Total: ₹${order.total}*`,
  ].join('\n');

  const deliveries = ids.length
    ? await Promise.all(ids.map((id) => sendTelegramMessage(id, saleMessage)))
    : [];

  res.status(201).json({
    success: true,
    order,
    broadcastSource: source,
    sentCount: deliveries.filter((d) => d.ok).length,
    totalRecipients: ids.length,
    deliveries,
  });
});

// Admin: orders + RAM participants + ENV fallback IDs
app.get('/api/admin/orders', checkAdminAuth, (req, res) => {
  const ramList = Array.from(ramParticipants.values()).filter((p) => p.source !== 'env');
  const envIds = parseEnvParticipantIds();
  const activeIds = ramList.length > 0 ? ramList.map((p) => p.chatId) : envIds;

  res.json({
    success: true,
    orders: readOrders(),
    telegram: {
      botConfigured: Boolean(BOT_TOKEN),
      source: ramList.length > 0 ? 'ram' : envIds.length > 0 ? 'env' : 'none',
      ramParticipants: ramList,
      envParticipantIds: envIds,
      activeParticipantIds: activeIds,
    },
  });
});

// Admin: manually add a participant ID into RAM
app.post('/api/admin/participants', checkAdminAuth, (req, res) => {
  const chatId = String(req.body?.chatId || '').trim();
  if (!chatId) return res.status(400).json({ error: 'chatId is required' });
  const record = registerParticipant({ id: chatId, first_name: 'Manual Admin Add' }, 'bot');
  res.json({ success: true, participant: record });
});

app.patch('/api/admin/orders/:orderId', checkAdminAuth, (req, res) => {
  const orders = readOrders();
  const idx = orders.findIndex((o) => o.orderId === req.params.orderId);
  if (idx === -1) return res.status(404).json({ error: 'Order not found' });
  orders[idx].status = req.body.status || orders[idx].status;
  saveOrders(orders);
  res.json({ success: true, order: orders[idx] });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
  pollTelegramUpdates();
  pollingTimer = setInterval(pollTelegramUpdates, 15000);
  pollingTimer.unref();
});
