import express from "express";
import crypto from "crypto";
import pool from "../db.js";

const router = express.Router();

function isCashfreeProduction() {
  return (
    String(process.env.CASHFREE_ENV || "")
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase() === "production"
  );
}

function getCashfreeBaseUrl() {
  return isCashfreeProduction()
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
}

function getCashfreeSecretKey() {
  return isCashfreeProduction()
    ? process.env.CASHFREE_SECRET_KEY
    : process.env.CASHFREE_TEST_SECRET_KEY || process.env.CASHFREE_SECRET_KEY;
}

function getCashfreeHeaders() {
  const isProd = isCashfreeProduction();
  return {
    "Content-Type": "application/json",
    "x-client-id": isProd
      ? process.env.CASHFREE_APP_ID
      : process.env.CASHFREE_TEST_APP_ID,
    "x-client-secret": getCashfreeSecretKey(),
    "x-api-version": process.env.CASHFREE_API_VERSION || "2023-08-01",
  };
}

function getSiteOrigin() {
  const rawOrigin =
    process.env.PUBLIC_BASE_URL ||
    process.env.FRONTEND_URL ||
    "https://store.embedtechnolozix.com";

  return String(rawOrigin)
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\/+$/, "")
    .replace(/\/images$/i, "");
}

function generateOrderNumber() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const rand = crypto.randomInt(100000, 999999);
  return `EC-${y}${m}${d}-${rand}`;
}

function sanitizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  return digits.slice(-10);
}

async function finalizePaidOrder(conn, orderRow, paymentDetails = {}) {
  // Lock the order row inside the active transaction to prevent race conditions
  const [[lockedOrder]] = await conn.query(
    `SELECT id, payment_status, stock_deducted
     FROM orders
     WHERE id = ?
     FOR UPDATE`,
    [orderRow.id]
  );

  if (!lockedOrder) {
    return;
  }

  if (lockedOrder.payment_status === "PAID" && lockedOrder.stock_deducted) {
    return;
  }

  if (!lockedOrder.stock_deducted) {
    const [items] = await conn.query(
      "SELECT product_id, quantity FROM order_items WHERE order_id = ?",
      [lockedOrder.id]
    );

    for (const item of items) {
      if (item.product_id) {
        const qty = Math.max(1, Number(item.quantity || 0));
        const [updated] = await conn.query(
          `UPDATE products
           SET stock_qty = stock_qty - ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND stock_qty >= ?`,
          [qty, item.product_id, qty]
        );

        if (updated.affectedRows === 0) {
          throw new Error(`Insufficient stock_qty for product_id ${item.product_id}`);
        }
      }
    }
  }

  await conn.query(
    `UPDATE orders
     SET payment_status = 'PAID',
         order_status = CASE WHEN order_status = 'PENDING' THEN 'CONFIRMED' ELSE order_status END,
         stock_deducted = 1
     WHERE id = ?`,
    [lockedOrder.id]
  );

  await conn.query(
    `UPDATE payments
     SET status = 'PAID',
         cf_payment_id = COALESCE(?, cf_payment_id),
         bank_reference = COALESCE(?, bank_reference),
         payment_method = COALESCE(?, payment_method),
         paid_at = COALESCE(paid_at, NOW()),
         gateway_response_json = COALESCE(?, gateway_response_json)
     WHERE order_id = ?`,
    [
      paymentDetails.cf_payment_id || null,
      paymentDetails.bank_reference || null,
      paymentDetails.payment_method || null,
      paymentDetails.gateway_response
        ? JSON.stringify(paymentDetails.gateway_response)
        : null,
      lockedOrder.id,
    ]
  );
}

// 1. Create Order & Cashfree Payment Session
router.post("/create-order", async (req, res) => {
  const {
    items = [],
    shippingAddress = {},
    customer = {},
    userId = null,
    notes = null,
  } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: "Cart items are required." });
  }

  const customerName = String(
    customer.name || shippingAddress.fullName || ""
  ).trim();
  const customerEmail = String(customer.email || "").trim();
  const customerMobile = sanitizePhone(
    customer.phone || shippingAddress.phone
  );

  if (!customerName || !customerEmail || customerMobile.length !== 10) {
    return res.status(400).json({
      message:
        "Valid customer name, email, and 10-digit mobile are required.",
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let subtotal = 0;
    const verifiedItems = [];

    for (const reqItem of items) {
      const qty = Math.max(
        1,
        parseInt(reqItem.quantity ?? reqItem.qty ?? 1, 10) || 1
      );
      const [prodRows] = await conn.query(
        `SELECT id, sku, title, price, sale_price, stock_qty
         FROM products
         WHERE id = ? AND is_active = 1
         FOR UPDATE`,
        [reqItem.productId ?? reqItem.id]
      );

      if (!prodRows.length) {
        throw new Error(
          `Product not found or inactive (ID: ${reqItem.productId ?? reqItem.id})`
        );
      }

      const prod = prodRows[0];
      if (prod.stock_qty < qty) {
        throw new Error(`Insufficient stock for ${prod.title}`);
      }

      const unitPrice = Number(prod.sale_price ?? prod.price);
      const lineTotal = Number((unitPrice * qty).toFixed(2));
      subtotal = Number((subtotal + lineTotal).toFixed(2));

      verifiedItems.push({
        product_id: prod.id,
        sku: prod.sku,
        product_title: prod.title,
        unit_price: unitPrice,
        quantity: qty,
        line_total: lineTotal,
      });
    }

    const shippingAmount = subtotal >= 999 ? 0.0 : 79.0;
    const discountAmount = 0.0;
    const totalAmount = Number(
      (subtotal + shippingAmount - discountAmount).toFixed(2)
    );
    const orderNumber = generateOrderNumber();

    const [orderResult] = await conn.query(
      `INSERT INTO orders (
        order_number, user_id, customer_name, customer_email, customer_mobile,
        shipping_address_json, subtotal_amount, shipping_amount, discount_amount,
        total_amount, currency, order_status, payment_status, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'PENDING', 'PENDING', ?)`,
      [
        orderNumber,
        userId || null,
        customerName,
        customerEmail,
        customerMobile,
        JSON.stringify(shippingAddress),
        subtotal,
        shippingAmount,
        discountAmount,
        totalAmount,
        notes,
      ]
    );

    const dbOrderId = orderResult.insertId;

    for (const item of verifiedItems) {
      await conn.query(
        `INSERT INTO order_items (
          order_id, product_id, sku, product_title, unit_price, quantity, line_total
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          dbOrderId,
          item.product_id,
          item.sku,
          item.product_title,
          item.unit_price,
          item.quantity,
          item.line_total,
        ]
      );
    }

    const siteOrigin = getSiteOrigin();
    const cfBaseUrl = getCashfreeBaseUrl();
    const notifyBase = (
      process.env.CASHFREE_WEBHOOK_BASE_URL || siteOrigin
    )
      .trim()
      .replace(/\/+$/, "");

    const cfPayload = {
      order_id: orderNumber,
      order_amount: totalAmount,
      order_currency: "INR",
      customer_details: {
        customer_id: userId ? `USER_${userId}` : `GUEST_${customerMobile}`,
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerMobile,
      },
      order_meta: {
        return_url: `${siteOrigin}/payment-status?order_id={order_id}`,
        notify_url: `${notifyBase}/api/payments/cashfree/webhook`,
      },
      order_note: "EmbeddedCart - EmbedTechnolozix Solution",
    };

    const cfResponse = await fetch(`${cfBaseUrl}/orders`, {
      method: "POST",
      headers: getCashfreeHeaders(),
      body: JSON.stringify(cfPayload),
    });

    const cfData = await cfResponse.json();
    if (!cfResponse.ok || !cfData.payment_session_id) {
      throw new Error(cfData.message || "Cashfree order creation failed.");
    }

    await conn.query(
      `INSERT INTO payments (
        order_id, cf_order_id, payment_session_id, amount, currency, status, gateway_response_json
      ) VALUES (?, ?, ?, ?, 'INR', 'INITIATED', ?)`,
      [
        dbOrderId,
        cfData.cf_order_id || orderNumber,
        cfData.payment_session_id,
        totalAmount,
        JSON.stringify(cfData),
      ]
    );

    await conn.commit();

    return res.status(201).json({
      order_id: orderNumber,
      cf_order_id: cfData.cf_order_id,
      payment_session_id: cfData.payment_session_id,
      cashfree_env: isCashfreeProduction() ? "production" : "sandbox",
      amount: totalAmount,
      currency: "INR",
    });
  } catch (err) {
    await conn.rollback();
    return res
      .status(400)
      .json({ message: err.message || "Could not create order." });
  } finally {
    conn.release();
  }
});

// 2. Verify Payment Status by order_id (Return URL / Status Page)
router.get("/verify/:order_id", async (req, res) => {
  const orderId = String(req.params.order_id || "").trim();
  if (!orderId) {
    return res.status(400).json({ message: "order_id is required." });
  }

  const conn = await pool.getConnection();
  try {
    const [orderRows] = await conn.query(
      "SELECT * FROM orders WHERE order_number = ?",
      [orderId]
    );
    if (!orderRows.length) {
      return res.status(404).json({ message: "Order not found." });
    }

    const orderRow = orderRows[0];
    const cfBaseUrl = getCashfreeBaseUrl();
    const headers = getCashfreeHeaders();

    const cfRes = await fetch(
      `${cfBaseUrl}/orders/${encodeURIComponent(orderId)}`,
      {
        method: "GET",
        headers,
      }
    );
    const cfOrder = await cfRes.json();

    let txList = [];
    const txRes = await fetch(
      `${cfBaseUrl}/orders/${encodeURIComponent(orderId)}/payments`,
      {
        method: "GET",
        headers,
      }
    );
    if (txRes.ok) {
      txList = await txRes.json();
    }

    const latestTx =
      Array.isArray(txList) && txList.length > 0 ? txList[0] : null;
    const cfStatus = cfOrder.order_status || "ACTIVE";

    await conn.beginTransaction();

    if (cfStatus === "PAID") {
      await finalizePaidOrder(conn, orderRow, {
        cf_payment_id: latestTx?.cf_payment_id,
        bank_reference: latestTx?.bank_reference,
        payment_method: latestTx?.payment_group || latestTx?.payment_method,
        gateway_response: { cfOrder, latestTx },
      });
    } else if (
      latestTx?.payment_status === "FAILED" ||
      cfStatus === "EXPIRED"
    ) {
      await conn.query(
        `UPDATE orders SET payment_status = 'FAILED' WHERE id = ? AND payment_status <> 'PAID'`,
        [orderRow.id]
      );
      await conn.query(
        `UPDATE payments
         SET status = ?,
             failure_reason = COALESCE(?, failure_reason),
             gateway_response_json = ?
         WHERE order_id = ? AND status <> 'PAID'`,
        [
          latestTx?.payment_status === "USER_DROPPED"
            ? "USER_DROPPED"
            : "FAILED",
          latestTx?.payment_message || cfStatus,
          JSON.stringify({ cfOrder, latestTx }),
          orderRow.id,
        ]
      );
    }

    const [updatedOrders] = await conn.query(
      "SELECT * FROM orders WHERE id = ?",
      [orderRow.id]
    );
    const [updatedPayments] = await conn.query(
      "SELECT * FROM payments WHERE order_id = ? ORDER BY id DESC LIMIT 1",
      [orderRow.id]
    );

    await conn.commit();

    return res.json({
      order_id: orderId,
      order_status: updatedOrders[0].order_status,
      payment_status: updatedOrders[0].payment_status,
      total_amount: updatedOrders[0].total_amount,
      currency: updatedOrders[0].currency,
      cf_payment_id: updatedPayments[0]?.cf_payment_id || null,
      payment_method: updatedPayments[0]?.payment_method || null,
    });
  } catch (err) {
    await conn.rollback();
    return res
      .status(500)
      .json({ message: err.message || "Verification failed." });
  } finally {
    conn.release();
  }
});

// 3. Cashfree Server-to-Server Webhook (Test & Production)
router.post("/webhook", async (req, res) => {
  const rawBody = req.rawBody;
  const timestamp = req.headers["x-webhook-timestamp"];
  const signature = req.headers["x-webhook-signature"];
  const webhookSecret = getCashfreeSecretKey();

  if (!rawBody || !timestamp || !signature || !webhookSecret) {
    return res
      .status(400)
      .json({ message: "Missing webhook signature headers." });
  }

  const rawText = Buffer.isBuffer(rawBody)
    ? rawBody.toString("utf8")
    : String(rawBody);
  const signedPayload = `${timestamp}${rawText}`;
  const expectedSig = crypto
    .createHmac("sha256", webhookSecret)
    .update(signedPayload)
    .digest("base64");

  const sigValid =
    expectedSig.length === String(signature).length &&
    crypto.timingSafeEqual(
      Buffer.from(expectedSig),
      Buffer.from(String(signature))
    );

  const payload = req.body || {};
  const eventType = payload.type || "UNKNOWN_EVENT";
  const orderNumber = payload.data?.order?.order_id || null;
  const paymentObj = payload.data?.payment || {};
  const cfPaymentId = paymentObj.cf_payment_id || null;

  const conn = await pool.getConnection();
  try {
    await conn.query(
      `INSERT INTO payment_webhooks (
        order_number, cf_payment_id, event_type, signature_valid, processed, payload_json
      ) VALUES (?, ?, ?, ?, 0, ?)`,
      [
        orderNumber,
        cfPaymentId,
        eventType,
        sigValid ? 1 : 0,
        JSON.stringify(payload),
      ]
    );

    if (!sigValid) {
      return res.status(401).json({ message: "Invalid signature." });
    }

    if (orderNumber) {
      const [orderRows] = await conn.query(
        "SELECT * FROM orders WHERE order_number = ?",
        [orderNumber]
      );
      if (orderRows.length) {
        const orderRow = orderRows[0];
        await conn.beginTransaction();

        if (
          eventType === "PAYMENT_SUCCESS_WEBHOOK" ||
          paymentObj.payment_status === "SUCCESS"
        ) {
          await finalizePaidOrder(conn, orderRow, {
            cf_payment_id: cfPaymentId,
            bank_reference: paymentObj.bank_reference,
            payment_method: paymentObj.payment_group || paymentObj.payment_method,
            gateway_response: payload,
          });
        } else if (
          eventType === "PAYMENT_FAILED_WEBHOOK" ||
          paymentObj.payment_status === "FAILED"
        ) {
          await conn.query(
            `UPDATE orders SET payment_status = 'FAILED' WHERE id = ? AND payment_status <> 'PAID'`,
            [orderRow.id]
          );
          await conn.query(
            `UPDATE payments
             SET status = 'FAILED',
                 cf_payment_id = COALESCE(?, cf_payment_id),
                 failure_reason = COALESCE(?, failure_reason),
                 gateway_response_json = ?
             WHERE order_id = ? AND status <> 'PAID'`,
            [
              cfPaymentId,
              paymentObj.payment_message || null,
              JSON.stringify(payload),
              orderRow.id,
            ]
          );
        } else if (eventType === "PAYMENT_USER_DROPPED_WEBHOOK") {
          await conn.query(
            `UPDATE payments
             SET status = 'USER_DROPPED',
                 gateway_response_json = ?
             WHERE order_id = ? AND status <> 'PAID'`,
            [JSON.stringify(payload), orderRow.id]
          );
        } else if (eventType === "PAYMENT_CHARGES_WEBHOOK") {
          await conn.query(
            `UPDATE payments
             SET gateway_response_json = ?
             WHERE order_id = ?`,
            [JSON.stringify(payload), orderRow.id]
          );
        }

        await conn.commit();
      }
    }

    await conn.query(
      `UPDATE payment_webhooks
       SET processed = 1
       WHERE order_number = ? AND event_type = ?
       ORDER BY id DESC LIMIT 1`,
      [orderNumber, eventType]
    );

    return res.status(200).json({ received: true });
  } catch (err) {
    await conn.rollback();
    return res.status(500).json({ message: "Webhook processing error." });
  } finally {
    conn.release();
  }
});

export default router;