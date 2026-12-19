 const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ORDERS_FILE = path.join(__dirname, 'orders.json');

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Helper to read orders from local JSON file
function readOrders() {
  if (!fs.existsSync(ORDERS_FILE)) {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify([], null, 2));
    return [];
  }
  try {
    return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
  } catch (err) {
    return [];
  }
}

// Helper to save orders to local JSON file
function saveOrders(orders) {
  fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2));
}

// Helper to send message to Telegram
async function sendTelegramNotification(order) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId || token.includes('YOUR_TELEGRAM')) {
    console.warn('Telegram credentials not configured. Skipping Telegram alert.');
    return { ok: false, reason: 'Telegram credentials missing in .env' };
  }

  const itemsText = order.items
    .map((item) => `  • ${item.name} x${item.qty} — ₹${item.price * item.qty}`)
    .join('\n');

  const message = [
    `🍽️ *NEW HALAL FOODS ORDER*`,
    `🆔 *Order ID:* \`${order.orderId}\``,
    `🏪 *Restaurant:* ${order.restaurantName}`,
    ``,
    `👤 *Customer Details:*`,
    `• Name: ${order.customer.name}`,
    `• Phone: ${order.customer.phone}`,
    `• Address: ${order.customer.address}`,
    `• Area: ${order.customer.area || 'N/A'}`,
    `• Payment: ${order.paymentMethod}`,
    ``,
    `🛍️ *Items Ordered:*`,
    itemsText,
    ``,
    `💰 *Bill Summary:*`,
    `• Item Total: ₹${order.subtotal}`,
    `• Delivery Fee: ₹${order.deliveryFee}`,
    `• Discount: -₹${order.discount}`,
    `• *Grand Total: ₹${order.total}*`,
    ``,
    `🕒 *Time:* ${new Date(order.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`,
  ].join('\n');

  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'Markdown',
      }),
    });
    const data = await response.json();
    if (!data.ok) {
      console.error('Telegram API Error:', data);
    }
    return data;
  } catch (error) {
    console.error('Failed to send Telegram message:', error);
    return { ok: false, reason: error.message };
  }
}

// Middleware to protect Admin routes
function checkAdminAuth(req, res, next) {
  const authHeader = req.headers['x-admin-password'];
  if (authHeader !== (process.env.ADMIN_PASSWORD || 'admin123')) {
    return res.status(401).json({ error: 'Unauthorized: Invalid admin password' });
  }
  next();
}

// 1. Consumer places an order
app.post('/api/orders', async (req, res) => {
  try {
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
    } = req.body;

    if (!customer || !customer.name || !customer.phone || !items || !items.length) {
      return res.status(400).json({ error: 'Missing required order details' });
    }

    const newOrder = {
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
    orders.unshift(newOrder);
    saveOrders(orders);

    // Trigger Telegram alert
    const telegramResult = await sendTelegramNotification(newOrder);

    res.status(201).json({
      success: true,
      order: newOrder,
      telegramSent: telegramResult.ok === true,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error while placing order' });
  }
});

// 2. Admin: Get all orders
app.get('/api/admin/orders', checkAdminAuth, (req, res) => {
  const orders = readOrders();
  res.json({ success: true, orders });
});

// 3. Admin: Update order status
app.patch('/api/admin/orders/:orderId', checkAdminAuth, (req, res) => {
  const { orderId } = req.params;
  const { status } = req.body;
  const allowedStatuses = ['Pending', 'Preparing', 'Out for Delivery', 'Delivered', 'Cancelled'];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const orders = readOrders();
  const idx = orders.findIndex((o) => o.orderId === orderId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Order not found' });
  }

  orders[idx].status = status;
  saveOrders(orders);
  res.json({ success: true, order: orders[idx] });
});

// 4. Admin: Delete an order
app.delete('/api/admin/orders/:orderId', checkAdminAuth, (req, res) => {
  const { orderId } = req.params;
  const orders = readOrders();
  const filtered = orders.filter((o) => o.orderId !== orderId);
  saveOrders(filtered);
  res.json({ success: true });
});

app.listen(PORT, () => {
  console.log(`✅ Halal Foods server running at http://localhost:${PORT}`);
  console.log(`🛠️ Admin dashboard available at http://localhost:${PORT}/admin.html`);
});
