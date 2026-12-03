import express from "express";
import pool from "../db.js";

const router = express.Router();

router.get("/", async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, service_code, title, slug, category, short_description, description,
              deliverables_json, image_url, starting_price, turnaround_label, is_featured
       FROM services
       WHERE is_active = 1
       ORDER BY sort_order ASC, id ASC`
    );

    const services = rows.map((row) => ({
      ...row,
      deliverables: Array.isArray(row.deliverables_json)
        ? row.deliverables_json
        : typeof row.deliverables_json === "string"
          ? (() => {
              try {
                return JSON.parse(row.deliverables_json);
              } catch {
                return [];
              }
            })()
          : [],
    }));

    return res.json({ success: true, services });
  } catch (err) {
    console.error("Error fetching services:", err);
    return res.status(500).json({ message: "Failed to load services." });
  }
});

router.post("/inquiry", async (req, res) => {
  const serviceId = req.body?.service_id ? Number(req.body.service_id) : null;
  const serviceTitle = req.body?.service_title ? String(req.body.service_title).trim() : null;
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim();
  const mobile = req.body?.mobile ? String(req.body.mobile).trim() : null;
  const company = req.body?.company ? String(req.body.company).trim() : null;
  const projectDetails = String(req.body?.project_details || "").trim();

  if (!name || !email || !projectDetails) {
    return res.status(400).json({
      message: "Name, email, and project details are required.",
    });
  }

  try {
    const [result] = await pool.query(
      `INSERT INTO service_inquiries
        (service_id, service_title, name, email, mobile, company, project_details)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [serviceId, serviceTitle, name, email, mobile, company, projectDetails]
    );

    return res.status(201).json({
      success: true,
      id: result.insertId,
      message: "Service inquiry submitted to EmbedTechnolozix Solution.",
    });
  } catch (err) {
    console.error("Error saving service inquiry:", err);
    return res.status(500).json({ message: "Failed to submit service inquiry." });
  }
});

export default router;