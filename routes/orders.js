import express from "express";
import pool from "../db.js";
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();

// Get Logged-in User's Orders
router.get("/my", requireAuth, async (req, res) => {
  const [orders] = await pool.query(
    `SELECT o.*, p.cf_payment_id, p.payment_method, p.paid_at
     FROM orders o
     LEFT JOIN payments p ON p.order_id = o.id
     WHERE o.user_id = ? OR o.customer_email = ?
     ORDER BY o.created_at DESC`,
    [req.user.id, req.user.email]
  );

  for (const order of orders) {
    const [items] = await pool.query(
      "SELECT id, product_id, sku, product_title, unit_price, quantity, line_total FROM order_items WHERE order_id = ?",
      [order.id]
    );
    order.items = items;
    try {
      order.shipping_address = JSON.parse(order.shipping_address_json);
    } catch {
      order.shipping_address = {};
    }
  }

  return res.json({ orders });
});

// Public / Guest Order Tracking by order_number + email/mobile
router.get("/track/:orderNumber", async (req, res) => {
  const orderNumber = String(req.params.orderNumber || "").trim();
  const contact = String(req.query.contact || "").trim().toLowerCase();

  const [orders] = await pool.query(
    `SELECT id, order_number, customer_name, customer_email, customer_mobile,
            subtotal_amount, shipping_amount, total_amount, order_status, payment_status, created_at
     FROM orders
     WHERE order_number = ?`,
    [orderNumber]
  );

  if (!orders.length) {
    return res.status(404).json({ message: "Order not found." });
  }

  const order = orders[0];
  const emailMatch = order.customer_email.toLowerCase() === contact;
  const mobileMatch = order.customer_mobile.endsWith(contact.replace(/\D/g, "").slice(-10));

  if (!contact || (!emailMatch && !mobileMatch)) {
    return res.status(403).json({ message: "Provide matching email or mobile number to view order." });
  }

  const [items] = await pool.query(
    "SELECT sku, product_title, unit_price, quantity, line_total FROM order_items WHERE order_id = ?",
    [order.id]
  );

  return res.json({ order: { ...order, items } });
});

export default router;