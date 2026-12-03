import express from "express";
import pool from "../db.js";

const router = express.Router();

function parseProduct(row) {
  let images = [];
  let specs = {};
  try {
    images = row.images_json ? JSON.parse(row.images_json) : [];
  } catch {
    images = [];
  }
  try {
    specs = row.specs_json ? JSON.parse(row.specs_json) : {};
  } catch {
    specs = {};
  }
  return {
    ...row,
    price: Number(row.price),
    sale_price: row.sale_price !== null ? Number(row.sale_price) : null,
    images,
    specs,
  };
}

// List Active Categories
router.get("/categories", async (_req, res) => {
  const [rows] = await pool.query(
    `SELECT id, name, slug, description, image_url, sort_order
     FROM categories
     WHERE is_active = 1
     ORDER BY sort_order ASC, name ASC`
  );
  return res.json({ categories: rows });
});

// List Products (supports ?category=slug&featured=1&q=search)
router.get("/products", async (req, res) => {
  const { category, featured, q } = req.query;
  const conditions = ["p.is_active = 1"];
  const params = [];

  if (category) {
    conditions.push("c.slug = ?");
    params.push(String(category));
  }
  if (featured === "1" || featured === "true") {
    conditions.push("p.is_featured = 1");
  }
  if (q && String(q).trim()) {
    conditions.push("(p.title LIKE ? OR p.sku LIKE ? OR p.short_description LIKE ?)");
    const term = `%${String(q).trim()}%`;
    params.push(term, term, term);
  }

  const [rows] = await pool.query(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY p.is_featured DESC, p.id DESC`,
    params
  );

  return res.json({ products: rows.map(parseProduct) });
});

// Single Product by ID or Slug
router.get("/products/:idOrSlug", async (req, res) => {
  const key = String(req.params.idOrSlug).trim();
  const isNumeric = /^\d+$/.test(key);

  const [rows] = await pool.query(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.is_active = 1 AND ${isNumeric ? "p.id = ?" : "p.slug = ?"}
     LIMIT 1`,
    [isNumeric ? Number(key) : key]
  );

  if (!rows.length) {
    return res.status(404).json({ message: "Product not found." });
  }

  return res.json({ product: parseProduct(rows[0]) });
});

export default router;