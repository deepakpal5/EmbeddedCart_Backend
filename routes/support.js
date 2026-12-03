import express from "express";
import pool from "../db.js";

const router = express.Router();

async function ensureSupportTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS support_inquiries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      email VARCHAR(190) NOT NULL,
      mobile VARCHAR(30) NULL,
      subject VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'OPEN',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

router.get("/", async (req, res) => {
  try {
    await ensureSupportTable();
    const [rows] = await pool.query(
      `SELECT id, name, email, mobile, subject, message, status, created_at
       FROM support_inquiries
       ORDER BY id DESC`
    );

    return res.json({
      success: true,
      count: rows.length,
      inquiries: rows,
    });
  } catch (err) {
    console.error("Error fetching support inquiries:", err);
    return res.status(500).json({
      message: "Failed to fetch support inquiries.",
    });
  }
});

router.post("/", async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim();
  const mobile = req.body?.mobile ? String(req.body.mobile).trim() : null;
  const subject = String(req.body?.subject || "").trim();
  const message = String(req.body?.message || "").trim();

  if (!name || !email || !subject || !message) {
    return res.status(400).json({
      message: "Name, email, subject, and message are required.",
    });
  }

  try {
    await ensureSupportTable();
    const [result] = await pool.query(
      `INSERT INTO support_inquiries (name, email, mobile, subject, message)
       VALUES (?, ?, ?, ?, ?)`,
      [name, email, mobile, subject, message]
    );

    return res.status(201).json({
      success: true,
      id: result.insertId,
      message:
        "Thank you for contacting EmbedTechnolozix Solution. Your message has been received.",
    });
  } catch (err) {
    console.error("Support inquiry error:", err);
    return res.status(500).json({
      message: "Failed to save support inquiry.",
    });
  }
});

export default router;