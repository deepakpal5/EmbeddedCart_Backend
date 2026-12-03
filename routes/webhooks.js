import express from "express";
import crypto from "crypto";
import pool from "../db.js";

const router = express.Router();

async function getTableColumns(tableName) {
  const [cols] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\``);
  return new Set(cols.map((c) => c.Field));
}

function verifyCashfreeSignature(req) {
  const secretKey =
    process.env.CASHFREE_SECRET_KEY ||
    process.env.CASHFREE_CLIENT_SECRET ||
    "";
  const signature = req.headers["x-webhook-signature"];
  const timestamp = req.headers["x-webhook-timestamp"];

  // Allow local/unsigned test calls only if no secret key is configured
  if (!secretKey) return true;
  if (!signature || !timestamp || !req.rawBody) return false;

  const signedPayload = `${timestamp}${req.rawBody.toString("utf8")}`;
  const expectedSignature = crypto
    .createHmac("sha256", secretKey)
    .update(signedPayload)
    .digest("base64");

  const sigBuf = Buffer.from(String(signature));
  const expBuf = Buffer.from(expectedSignature);
  if (sigBuf.length !== expBuf.length) return false;

  return crypto.timingSafeEqual(sigBuf, expBuf);
}

async function updateCashfreeOrder({
  orderRef,
  cfPaymentId = "",
  paymentStatus = "PAID",
  orderStatus = null,
  rawPayload = {},
}) {
  if (!orderRef) {
    return { updated: false, reason: "Missing order_id in Cashfree payload" };
  }

  const cols = await getTableColumns("orders");
  const statusCol = cols.has("status")
    ? "status"
    : cols.has("order_status")
      ? "order_status"
      : null;

  const isNumeric = /^\d+$/.test(String(orderRef));
  const whereClause = cols.has("order_number")
    ? isNumeric
      ? "(`order_number` = ? OR `id` = ?)"
      : "`order_number` = ?"
    : "`id` = ?";
  const whereParams = cols.has("order_number")
    ? isNumeric
      ? [String(orderRef), Number(orderRef)]
      : [String(orderRef)]
    : [Number(orderRef)];

  const [rows] = await pool.query(
    `SELECT * FROM \`orders\` WHERE ${whereClause} LIMIT 1`,
    whereParams
  );

  if (!rows.length) {
    return { updated: false, reason: `Order not found: ${orderRef}` };
  }

  const order = rows[0];
  const currentPayStatus = String(order.payment_status || "").toUpperCase();

  // Keep order idempotent if already marked PAID
  if (currentPayStatus === "PAID" && paymentStatus === "PAID") {
    return { updated: true, idempotent: true, orderId: order.id };
  }

  const setParts = [];
  const values = [];

  if (cols.has("payment_status")) {
    setParts.push("`payment_status` = ?");
    values.push(paymentStatus);
  }

  if (statusCol && orderStatus && paymentStatus === "PAID") {
    const currentOrderStatus = String(order[statusCol] || "").toLowerCase();
    if (!currentOrderStatus || currentOrderStatus === "pending") {
      setParts.push(`\`${statusCol}\` = ?`);
      values.push(orderStatus);
    }
  }

  if (cols.has("payment_id") && cfPaymentId) {
    setParts.push("`payment_id` = ?");
    values.push(String(cfPaymentId));
  }

  if (cols.has("transaction_id") && cfPaymentId) {
    setParts.push("`transaction_id` = ?");
    values.push(String(cfPaymentId));
  }

  if (cols.has("payment_gateway")) {
    setParts.push("`payment_gateway` = ?");
    values.push("CASHFREE");
  }

  if (cols.has("webhook_payload")) {
    setParts.push("`webhook_payload` = ?");
    values.push(JSON.stringify(rawPayload));
  }

  if (setParts.length > 0) {
    values.push(order.id);
    await pool.query(
      `UPDATE \`orders\` SET ${setParts.join(", ")} WHERE id = ?`,
      values
    );
  }

  return { updated: true, orderId: order.id, paymentStatus };
}

/**
 * Cashfree Payment Webhook
 * Endpoint: POST /api/webhooks/cashfree
 */
router.post("/cashfree", async (req, res) => {
  try {
    if (!verifyCashfreeSignature(req)) {
      console.warn("Cashfree webhook signature verification failed");
      return res.status(401).json({ message: "Invalid webhook signature" });
    }

    const eventType = String(req.body?.type || "");
    const orderData = req.body?.data?.order || {};
    const paymentData = req.body?.data?.payment || {};

    const orderId = orderData.order_id || req.body?.order_id;
    const cfPaymentId =
      paymentData.cf_payment_id || paymentData.bank_reference || "";
    const rawPayStatus = String(paymentData.payment_status || "").toUpperCase();

    if (
      eventType === "PAYMENT_SUCCESS_WEBHOOK" ||
      rawPayStatus === "SUCCESS"
    ) {
      const result = await updateCashfreeOrder({
        orderRef: orderId,
        cfPaymentId,
        paymentStatus: "PAID",
        orderStatus: "Confirmed",
        rawPayload: req.body,
      });
      console.log("Cashfree PAYMENT_SUCCESS_WEBHOOK:", result);
    } else if (
      eventType === "PAYMENT_FAILED_WEBHOOK" ||
      rawPayStatus === "FAILED"
    ) {
      const result = await updateCashfreeOrder({
        orderRef: orderId,
        cfPaymentId,
        paymentStatus: "FAILED",
        orderStatus: null,
        rawPayload: req.body,
      });
      console.log("Cashfree PAYMENT_FAILED_WEBHOOK:", result);
    } else if (
      eventType === "PAYMENT_USER_DROPPED_WEBHOOK" ||
      rawPayStatus === "USER_DROPPED"
    ) {
      const result = await updateCashfreeOrder({
        orderRef: orderId,
        cfPaymentId,
        paymentStatus: "USER_DROPPED",
        orderStatus: null,
        rawPayload: req.body,
      });
      console.log("Cashfree PAYMENT_USER_DROPPED_WEBHOOK:", result);
    } else if (eventType === "PAYMENT_CHARGES_WEBHOOK") {
      const result = await updateCashfreeOrder({
        orderRef: orderId,
        cfPaymentId,
        paymentStatus: currentOrPaidFallback(req.body),
        orderStatus: null,
        rawPayload: req.body,
      });
      console.log("Cashfree PAYMENT_CHARGES_WEBHOOK:", result);
    } else {
      console.log("Unhandled Cashfree webhook event:", eventType);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("Cashfree webhook error:", err);
    return res.status(500).json({ message: err.message || "Webhook failed" });
  }
});

function currentOrPaidFallback() {
  return "PAID";
}

export default router;