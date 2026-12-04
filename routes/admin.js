import express from "express";
import pool from "../db.js";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import multer from "multer";
import path from "path";
import fs from "fs";

const router = express.Router();

const ALLOWED_ORDER_STATUSES = [
  "Pending",
  "Confirmed",
  "Processing",
  "Shipped",
  "Out for Delivery",
  "Delivered",
  "Cancelled",
];

function slugifyText(str) {
  return String(str || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}










// Point this to the exact folder served as https://store.embedtechnolozix.com/images
const UPLOAD_ROOT =
  process.env.PUBLIC_ASSET_BASE_URL ||
  path.resolve(process.cwd(), "public", "images");

fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

function sanitizeUploadCategory(rawCat) {
  const cleaned = slugifyText(rawCat || "");
  return cleaned || "products";
}

function ensureCategoryFolder(rawCat) {
  const category = sanitizeUploadCategory(rawCat);
  const targetDir = path.join(UPLOAD_ROOT, category);

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  return { category, targetDir };
}

const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    try {
      const rawCategory = req.query?.category || req.body?.category || "";
      const { targetDir } = ensureCategoryFolder(rawCategory);
      console.log("Saving upload to folder:", targetDir);
      cb(null, targetDir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    const safeBase =
      slugifyText(path.basename(file.originalname || "img", ext)) || "product";
    cb(
      null,
      `${safeBase}-${Date.now()}-${Math.round(Math.random() * 1e4)}${ext}`
    );
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed."));
    }
  },
});



async function queryWithRetry(sql, params = []) {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    if (err?.code === "ECONNRESET") {
      return await pool.query(sql, params);
    }
    throw err;
  }
}

async function getTableColumns(tableName) {
  const [cols] = await queryWithRetry(`SHOW COLUMNS FROM \`${tableName}\``);
  return new Set(cols.map((c) => c.Field));
}

function pickExistingColumns(colsSet, entries) {
  const columns = [];
  const placeholders = [];
  const values = [];

  for (const [colName, val] of entries) {
    if (colsSet.has(colName)) {
      columns.push(`\`${colName}\``);
      placeholders.push("?");
      values.push(val);
    }
  }
  return { columns, placeholders, values };
}

function parseNum(val, fallback = 0) {
  if (val === "" || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isNaN(n) ? fallback : n;
}

async function generateUniqueProductSlug(title, sku = "", excludeId = null) {
  const base =
    slugifyText(title) || slugifyText(sku) || `product-${Date.now()}`;
  let candidate = base;
  let suffix = 1;

  while (true) {
    const sql = excludeId
      ? "SELECT id FROM `products` WHERE `slug` = ? AND id != ? LIMIT 1"
      : "SELECT id FROM `products` WHERE `slug` = ? LIMIT 1";
    const params = excludeId ? [candidate, excludeId] : [candidate];
    const [rows] = await queryWithRetry(sql, params);
    if (rows.length === 0) return candidate;
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
}

async function generateUniqueServiceSlug(title, code = "", excludeId = null) {
  const base =
    slugifyText(title) || slugifyText(code) || `service-${Date.now()}`;
  let candidate = base;
  let suffix = 1;

  while (true) {
    const sql = excludeId
      ? "SELECT id FROM `services` WHERE `slug` = ? AND id != ? LIMIT 1"
      : "SELECT id FROM `services` WHERE `slug` = ? LIMIT 1";
    const params = excludeId ? [candidate, excludeId] : [candidate];
    const [rows] = await queryWithRetry(sql, params);
    if (rows.length === 0) return candidate;
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
}

function buildDeliverablesJson(raw) {
  if (Array.isArray(raw)) {
    return JSON.stringify(raw.map((x) => String(x).trim()).filter(Boolean));
  }
  const clean = String(raw || "").trim();
  if (!clean) return JSON.stringify([]);
  if (clean.startsWith("[")) {
    try {
      const parsed = JSON.parse(clean);
      if (Array.isArray(parsed)) return JSON.stringify(parsed);
    } catch {
      // treat as comma/newline separated lines
    }
  }
  const lines = clean
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return JSON.stringify(lines);
}

function parseDeliverablesArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

async function resolveOrCreateCategory(rawCategory) {
  const trimmed = String(rawCategory || "").trim();
  if (!trimmed) return null;

  const catCols = await getTableColumns("categories");

  if (/^\d+$/.test(trimmed)) {
    const [byId] = await queryWithRetry(
      "SELECT * FROM `categories` WHERE id = ? LIMIT 1",
      [Number(trimmed)]
    );
    if (byId.length > 0) return byId[0];
  }

  const slug = slugifyText(trimmed) || `category-${Date.now()}`;
  const whereSql = catCols.has("slug")
    ? "LOWER(`name`) = LOWER(?) OR `slug` = ?"
    : "LOWER(`name`) = LOWER(?)";
  const whereParams = catCols.has("slug") ? [trimmed, slug] : [trimmed];

  const [existing] = await queryWithRetry(
    `SELECT * FROM \`categories\` WHERE ${whereSql} LIMIT 1`,
    whereParams
  );
  if (existing.length > 0) return existing[0];

  const { columns, placeholders, values } = pickExistingColumns(catCols, [
    ["name", trimmed],
    ["slug", slug],
  ]);

  const [ins] = await queryWithRetry(
    `INSERT INTO \`categories\` (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
    values
  );

  return { id: ins.insertId, name: trimmed, slug };
}

function buildImagesJson(imageInput) {
  if (Array.isArray(imageInput)) {
    return JSON.stringify(imageInput.filter(Boolean));
  }
  const clean = String(imageInput || "").trim();
  if (!clean) return JSON.stringify([]);
  if (clean.startsWith("[")) return clean;
  return JSON.stringify([clean]);
}

function extractFirstImage(row) {
  if (row.images_json) {
    try {
      const arr =
        typeof row.images_json === "string"
          ? JSON.parse(row.images_json)
          : row.images_json;
      if (Array.isArray(arr) && arr.length > 0) return arr[0];
    } catch {
      // ignore invalid JSON
    }
  }
  return row.image || row.image_url || "";
}

async function getOrderStatusColumn() {
  const cols = await getTableColumns("orders");
  if (cols.has("status")) return "status";
  if (cols.has("order_status")) return "order_status";
  return null;
}

router.use(requireAuth, requireAdmin);











router.post("/upload", upload.array("images", 10), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ message: "No image file uploaded." });
    }

    const rawCategory = req.query?.category || req.body?.category || "";
const { category, targetDir } = ensureCategoryFolder(rawCategory);

const baseUrl =
  process.env.PUBLIC_ASSET_BASE_URL ||
  `${req.protocol}://${req.get("host")}`;

const urls = files.map(
  (f) => `${baseUrl}/${category}/${f.filename}`
);

return res.status(201).json({
  category,
  folder: targetDir,
  urls,
  url: urls[0],
  message: `${urls.length} image(s) uploaded to ${category}.`,
});
  } catch (err) {
    console.error("Admin upload error:", err);
    return res.status(500).json({ message: err.message || "Upload failed." });
  }
});
// ==================== OVERVIEW STATS ====================
router.get("/stats", async (req, res) => {
  try {
    const [[{ total_products }]] = await queryWithRetry(
      "SELECT COUNT(*) AS total_products FROM `products`"
    );
    const [[{ total_services }]] = await queryWithRetry(
      "SELECT COUNT(*) AS total_services FROM `services`"
    );
    const [[{ total_users }]] = await queryWithRetry(
      "SELECT COUNT(*) AS total_users FROM `users`"
    );

    const statusCol = await getOrderStatusColumn();
    const orderSql = statusCol
      ? `SELECT
           COUNT(*) AS total_orders,
           COALESCE(SUM(CASE WHEN LOWER(\`${statusCol}\`) != 'cancelled' THEN total_amount ELSE 0 END), 0) AS total_revenue,
           COALESCE(SUM(CASE WHEN LOWER(\`${statusCol}\`) IN ('pending', 'confirmed', 'processing') THEN 1 ELSE 0 END), 0) AS pending_orders
         FROM \`orders\``
      : `SELECT
           COUNT(*) AS total_orders,
           COALESCE(SUM(total_amount), 0) AS total_revenue,
           0 AS pending_orders
         FROM \`orders\``;

    const [[orderStats]] = await queryWithRetry(orderSql);

    return res.json({
      total_products: Number(total_products || 0),
      total_services: Number(total_services || 0),
      total_orders: Number(orderStats?.total_orders || 0),
      total_revenue: Number(orderStats?.total_revenue || 0),
      pending_orders: Number(orderStats?.pending_orders || 0),
      total_users: Number(total_users || 0),
    });
  } catch (err) {
    console.error("Admin stats error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to load dashboard stats." });
  }
});

// ==================== CATEGORIES ====================
router.get("/categories", async (req, res) => {
  try {
    const [categories] = await queryWithRetry(
      "SELECT * FROM `categories` ORDER BY `name` ASC"
    );
    return res.json({ categories });
  } catch (err) {
    console.error("Admin fetch categories error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to load categories." });
  }
});

// ==================== PRODUCTS CRUD ====================
router.get("/products", async (req, res) => {
  try {
    const [rows] = await queryWithRetry(
      `SELECT p.*, c.name AS category_name
       FROM \`products\` p
       LEFT JOIN \`categories\` c ON p.category_id = c.id
       ORDER BY p.id DESC`
    );

    const products = rows.map((p) => {
      const titleVal = p.title || p.name || "";
      const catName = p.category_name || p.category || "";
      const stockVal = parseNum(p.stock_qty ?? p.stock ?? 0, 0);
      return {
        ...p,
        name: titleVal,
        title: titleVal,
        category: catName,
        category_name: catName,
        stock: stockVal,
        stock_qty: stockVal,
        image: extractFirstImage(p),
      };
    });

    return res.json({ products });
  } catch (err) {
    console.error("Admin get products error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to fetch products." });
  }
});

router.post("/products", async (req, res) => {
  const {
    name,
    title,
    sku = "",
    category = "",
    new_category = "",
    price,
    sale_price = null,
    original_price = null,
    stock,
    stock_qty,
    weight_grams = null,
    image = "",
    images_json = null,
    short_description = "",
    description = "",
    specs_json = null,
    featured = 0,
    is_featured,
    is_active = 1,
  } = req.body;

  const cleanTitle = String(title || name || "").trim();
  if (!cleanTitle || price === undefined || price === "") {
    return res
      .status(400)
      .json({ message: "Product title and price are required." });
  }

  try {
    const cols = await getTableColumns("products");
    const chosenCat = String(new_category || category || "").trim();
    const resolvedCat = await resolveOrCreateCategory(chosenCat);

    const cleanPrice = parseNum(price, 0);
    const rawSale =
      sale_price !== undefined && sale_price !== null && sale_price !== ""
        ? sale_price
        : original_price;
    const cleanSalePrice =
      rawSale !== undefined && rawSale !== null && rawSale !== ""
        ? parseNum(rawSale, null)
        : null;

    const rawStock =
      stock_qty !== undefined && stock_qty !== null && stock_qty !== ""
        ? stock_qty
        : stock;
    const cleanStockQty = parseNum(rawStock, 0);
    const cleanWeight =
      weight_grams !== undefined && weight_grams !== null && weight_grams !== ""
        ? parseNum(weight_grams, null)
        : null;

    const cleanShortDesc =
      String(short_description || "").trim() ||
      String(description || "").trim().slice(0, 180);
    const cleanDesc = String(description || "").trim() || cleanShortDesc;
    const rawImgSource =
      images_json && Array.isArray(images_json) && images_json.length > 0
        ? images_json
        : image;
    const imagesJsonStr = buildImagesJson(rawImgSource);
    const firstImg =
      String(image || "").trim() ||
      (Array.isArray(images_json) && images_json[0]) ||
      "";
    const specsStr =
      specs_json === null || specs_json === undefined
        ? null
        : typeof specs_json === "string"
          ? specs_json
          : JSON.stringify(specs_json);

    const featFlag =
      is_featured !== undefined ? (is_featured ? 1 : 0) : featured ? 1 : 0;
    const activeFlag = is_active ? 1 : 0;
    const productSlug =
      slugifyText(req.body.slug) ||
      (await generateUniqueProductSlug(cleanTitle, sku));

    const { columns, placeholders, values } = pickExistingColumns(cols, [
      ["category_id", resolvedCat?.id ?? null],
      ["sku", String(sku).trim() || null],
      ["title", cleanTitle],
      ["name", cleanTitle],
      ["slug", productSlug],
      ["short_description", cleanShortDesc],
      ["description", cleanDesc],
      ["price", cleanPrice],
      ["sale_price", cleanSalePrice],
      ["original_price", cleanSalePrice],
      ["stock_qty", cleanStockQty],
      ["stock", cleanStockQty],
      ["weight_grams", cleanWeight],
      ["images_json", imagesJsonStr],
      ["image", firstImg],
      ["specs_json", specsStr],
      ["is_featured", featFlag],
      ["featured", featFlag],
      ["is_active", activeFlag],
    ]);

    const [result] = await queryWithRetry(
      `INSERT INTO \`products\` (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
      values
    );

    const [rows] = await queryWithRetry(
      `SELECT p.*, c.name AS category_name
       FROM \`products\` p
       LEFT JOIN \`categories\` c ON p.category_id = c.id
       WHERE p.id = ? LIMIT 1`,
      [result.insertId]
    );

    const created = rows[0] || {};
    return res.status(201).json({
      product: {
        ...created,
        name: created.title || created.name || cleanTitle,
        title: created.title || created.name || cleanTitle,
        category: created.category_name || resolvedCat?.name || chosenCat,
        category_name: created.category_name || resolvedCat?.name || chosenCat,
        stock: parseNum(created.stock_qty ?? created.stock, cleanStockQty),
        stock_qty: parseNum(created.stock_qty ?? created.stock, cleanStockQty),
        image: extractFirstImage(created),
      },
      category: resolvedCat,
      message: "Product published successfully.",
    });
  } catch (err) {
    console.error("Admin add product error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to publish product." });
  }
});

router.put("/products/:id", async (req, res) => {
  const id = Number(req.params.id);
  const {
    name,
    title,
    sku = "",
    category = "",
    new_category = "",
    price,
    sale_price = null,
    original_price = null,
    stock,
    stock_qty,
    weight_grams = null,
    image = "",
    images_json = null,
    short_description = "",
    description = "",
    specs_json = null,
    featured = 0,
    is_featured,
    is_active = 1,
  } = req.body;

  const cleanTitle = String(title || name || "").trim();
  if (!cleanTitle || price === undefined || price === "") {
    return res
      .status(400)
      .json({ message: "Product title and price are required." });
  }

  try {
    const cols = await getTableColumns("products");
    const chosenCat = String(new_category || category || "").trim();
    const resolvedCat = await resolveOrCreateCategory(chosenCat);

    const cleanPrice = parseNum(price, 0);
    const rawSale =
      sale_price !== undefined && sale_price !== null && sale_price !== ""
        ? sale_price
        : original_price;
    const cleanSalePrice =
      rawSale !== undefined && rawSale !== null && rawSale !== ""
        ? parseNum(rawSale, null)
        : null;

    const rawStock =
      stock_qty !== undefined && stock_qty !== null && stock_qty !== ""
        ? stock_qty
        : stock;
    const cleanStockQty = parseNum(rawStock, 0);
    const cleanWeight =
      weight_grams !== undefined && weight_grams !== null && weight_grams !== ""
        ? parseNum(weight_grams, null)
        : null;

    const cleanShortDesc =
      String(short_description || "").trim() ||
      String(description || "").trim().slice(0, 180);
    const cleanDesc = String(description || "").trim() || cleanShortDesc;
    const rawImgSource =
      images_json && Array.isArray(images_json) && images_json.length > 0
        ? images_json
        : image;
    const imagesJsonStr = buildImagesJson(rawImgSource);
    const firstImg =
      String(image || "").trim() ||
      (Array.isArray(images_json) && images_json[0]) ||
      "";
    const specsStr =
      specs_json === null || specs_json === undefined
        ? null
        : typeof specs_json === "string"
          ? specs_json
          : JSON.stringify(specs_json);

    const featFlag =
      is_featured !== undefined ? (is_featured ? 1 : 0) : featured ? 1 : 0;
    const activeFlag = is_active ? 1 : 0;
    const productSlug =
      slugifyText(req.body.slug) ||
      (await generateUniqueProductSlug(cleanTitle, sku, id));

    const { columns, values } = pickExistingColumns(cols, [
      ["category_id", resolvedCat?.id ?? null],
      ["sku", String(sku).trim() || null],
      ["title", cleanTitle],
      ["name", cleanTitle],
      ["slug", productSlug],
      ["short_description", cleanShortDesc],
      ["description", cleanDesc],
      ["price", cleanPrice],
      ["sale_price", cleanSalePrice],
      ["original_price", cleanSalePrice],
      ["stock_qty", cleanStockQty],
      ["stock", cleanStockQty],
      ["weight_grams", cleanWeight],
      ["images_json", imagesJsonStr],
      ["image", firstImg],
      ["specs_json", specsStr],
      ["is_featured", featFlag],
      ["featured", featFlag],
      ["is_active", activeFlag],
    ]);

    const setClause = columns.map((col) => `${col} = ?`).join(", ");
    await queryWithRetry(
      `UPDATE \`products\` SET ${setClause} WHERE id = ?`,
      [...values, id]
    );

    const [rows] = await queryWithRetry(
      `SELECT p.*, c.name AS category_name
       FROM \`products\` p
       LEFT JOIN \`categories\` c ON p.category_id = c.id
       WHERE p.id = ? LIMIT 1`,
      [id]
    );

    const updated = rows[0] || {};
    return res.json({
      product: {
        ...updated,
        name: updated.title || updated.name || cleanTitle,
        title: updated.title || updated.name || cleanTitle,
        category: updated.category_name || resolvedCat?.name || chosenCat,
        category_name: updated.category_name || resolvedCat?.name || chosenCat,
        stock: parseNum(updated.stock_qty ?? updated.stock, cleanStockQty),
        stock_qty: parseNum(updated.stock_qty ?? updated.stock, cleanStockQty),
        image: extractFirstImage(updated),
      },
      category: resolvedCat,
      message: "Product updated successfully.",
    });
  } catch (err) {
    console.error("Admin update product error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to update product." });
  }
});

router.delete("/products/:id", async (req, res) => {
  const id = Number(req.params.id);
  try {
    await queryWithRetry("DELETE FROM `products` WHERE id = ?", [id]);
    return res.json({ success: true, message: "Product deleted." });
  } catch (err) {
    console.error("Admin delete product error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to delete product." });
  }
});

// ==================== SERVICES CRUD ====================
router.get("/services", async (req, res) => {
  try {
    const [rows] = await queryWithRetry(
      "SELECT * FROM `services` ORDER BY `sort_order` ASC, `id` DESC"
    );
    const formatted = rows.map((s) => {
      const delivArr = parseDeliverablesArray(
        s.deliverables_json ?? s.deliverables
      );
      return {
        ...s,
        title: s.title || s.name || "",
        duration: s.turnaround_label || s.duration || "",
        price: s.starting_price ?? s.price ?? 0,
        image: s.image_url || s.image || "",
        deliverables_list: delivArr,
        deliverables: delivArr.join(", "),
      };
    });
    return res.json({ services: formatted });
  } catch (err) {
    console.error("Admin get services error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to fetch services." });
  }
});

router.post("/services", async (req, res) => {
  const {
    service_code = "",
    title,
    slug = "",
    category = "Embedded Systems",
    short_description = "",
    description = "",
    deliverables_json = null,
    deliverables = "",
    image_url = "",
    image = "",
    starting_price,
    price = 0,
    turnaround_label = "",
    duration = "",
    is_featured = 0,
    is_active = 1,
    sort_order = 1,
  } = req.body;

  const cleanTitle = String(title || req.body.name || "").trim();
  if (!cleanTitle) {
    return res.status(400).json({ message: "Service title is required." });
  }

  try {
    const cols = await getTableColumns("services");
    const cleanCode =
      String(service_code || "").trim() ||
      `SRV-${slugifyText(cleanTitle).toUpperCase().slice(0, 12) || Date.now()}`;
    const cleanSlug =
      slugifyText(slug) ||
      (await generateUniqueServiceSlug(cleanTitle, cleanCode));

    const cleanShortDesc =
      String(short_description || "").trim() ||
      String(description || "").trim().slice(0, 180);
    const cleanDesc = String(description || "").trim() || cleanShortDesc;

    const delivRaw =
      deliverables_json !== null && deliverables_json !== undefined
        ? deliverables_json
        : deliverables;
    const delivJsonStr = buildDeliverablesJson(delivRaw);

    const cleanImgUrl = String(image_url || image || "").trim() || null;
    const rawPrice =
      starting_price !== undefined &&
      starting_price !== null &&
      starting_price !== ""
        ? starting_price
        : price;
    const cleanPrice = parseNum(rawPrice, 0);
    const cleanTurnaround =
      String(turnaround_label || duration || "").trim() || null;
    const featFlag = is_featured ? 1 : 0;
    const activeFlag = is_active !== undefined ? (is_active ? 1 : 0) : 1;
    const cleanSort = parseNum(sort_order, 1);

    const { columns, placeholders, values } = pickExistingColumns(cols, [
      ["service_code", cleanCode],
      ["title", cleanTitle],
      ["name", cleanTitle],
      ["slug", cleanSlug],
      ["category", String(category).trim()],
      ["short_description", cleanShortDesc],
      ["description", cleanDesc],
      ["deliverables_json", delivJsonStr],
      [
        "deliverables",
        delivRaw && typeof delivRaw === "string"
          ? delivRaw
          : parseDeliverablesArray(delivRaw).join(", "),
      ],
      ["image_url", cleanImgUrl],
      ["image", cleanImgUrl],
      ["starting_price", cleanPrice],
      ["price", cleanPrice],
      ["turnaround_label", cleanTurnaround],
      ["duration", cleanTurnaround],
      ["is_featured", featFlag],
      ["is_active", activeFlag],
      ["sort_order", cleanSort],
    ]);

    const [result] = await queryWithRetry(
      `INSERT INTO \`services\` (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
      values
    );

    const [rows] = await queryWithRetry(
      "SELECT * FROM `services` WHERE id = ? LIMIT 1",
      [result.insertId]
    );
    const created = rows[0] || {};
    return res.status(201).json({
      service: {
        ...created,
        title: created.title || cleanTitle,
        duration: created.turnaround_label || cleanTurnaround || "",
        price: created.starting_price ?? cleanPrice,
        image: created.image_url || cleanImgUrl || "",
      },
      message: "Service added successfully.",
    });
  } catch (err) {
    console.error("Admin add service error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to add service." });
  }
});

router.put("/services/:id", async (req, res) => {
  const id = Number(req.params.id);
  const {
    service_code = "",
    title,
    slug = "",
    category = "Embedded Systems",
    short_description = "",
    description = "",
    deliverables_json = null,
    deliverables = "",
    image_url = "",
    image = "",
    starting_price,
    price = 0,
    turnaround_label = "",
    duration = "",
    is_featured = 0,
    is_active = 1,
    sort_order = 1,
  } = req.body;

  const cleanTitle = String(title || req.body.name || "").trim();
  if (!cleanTitle) {
    return res.status(400).json({ message: "Service title is required." });
  }

  try {
    const cols = await getTableColumns("services");
    const cleanCode =
      String(service_code || "").trim() ||
      `SRV-${slugifyText(cleanTitle).toUpperCase().slice(0, 12) || id}`;
    const cleanSlug =
      slugifyText(slug) ||
      (await generateUniqueServiceSlug(cleanTitle, cleanCode, id));

    const cleanShortDesc =
      String(short_description || "").trim() ||
      String(description || "").trim().slice(0, 180);
    const cleanDesc = String(description || "").trim() || cleanShortDesc;

    const delivRaw =
      deliverables_json !== null && deliverables_json !== undefined
        ? deliverables_json
        : deliverables;
    const delivJsonStr = buildDeliverablesJson(delivRaw);

    const cleanImgUrl = String(image_url || image || "").trim() || null;
    const rawPrice =
      starting_price !== undefined &&
      starting_price !== null &&
      starting_price !== ""
        ? starting_price
        : price;
    const cleanPrice = parseNum(rawPrice, 0);
    const cleanTurnaround =
      String(turnaround_label || duration || "").trim() || null;
    const featFlag = is_featured ? 1 : 0;
    const activeFlag = is_active !== undefined ? (is_active ? 1 : 0) : 1;
    const cleanSort = parseNum(sort_order, 1);

    const { columns, values } = pickExistingColumns(cols, [
      ["service_code", cleanCode],
      ["title", cleanTitle],
      ["name", cleanTitle],
      ["slug", cleanSlug],
      ["category", String(category).trim()],
      ["short_description", cleanShortDesc],
      ["description", cleanDesc],
      ["deliverables_json", delivJsonStr],
      [
        "deliverables",
        delivRaw && typeof delivRaw === "string"
          ? delivRaw
          : parseDeliverablesArray(delivRaw).join(", "),
      ],
      ["image_url", cleanImgUrl],
      ["image", cleanImgUrl],
      ["starting_price", cleanPrice],
      ["price", cleanPrice],
      ["turnaround_label", cleanTurnaround],
      ["duration", cleanTurnaround],
      ["is_featured", featFlag],
      ["is_active", activeFlag],
      ["sort_order", cleanSort],
    ]);

    const setClause = columns.map((col) => `${col} = ?`).join(", ");
    await queryWithRetry(
      `UPDATE \`services\` SET ${setClause} WHERE id = ?`,
      [...values, id]
    );

    const [rows] = await queryWithRetry(
      "SELECT * FROM `services` WHERE id = ? LIMIT 1",
      [id]
    );
    const updated = rows[0] || {};
    return res.json({
      service: {
        ...updated,
        title: updated.title || cleanTitle,
        duration: updated.turnaround_label || cleanTurnaround || "",
        price: updated.starting_price ?? cleanPrice,
        image: updated.image_url || cleanImgUrl || "",
      },
      message: "Service updated successfully.",
    });
  } catch (err) {
    console.error("Admin update service error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to update service." });
  }
});

router.delete("/services/:id", async (req, res) => {
  const id = Number(req.params.id);
  try {
    await queryWithRetry("DELETE FROM `services` WHERE id = ?", [id]);
    return res.json({ success: true, message: "Service deleted." });
  } catch (err) {
    console.error("Admin delete service error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to delete service." });
  }
});

// ==================== ORDERS & TRACKING ====================
router.get("/orders", async (req, res) => {
  try {
    const orderCols = await getTableColumns("orders");
    const statusCol = await getOrderStatusColumn();
    const joinClause = orderCols.has("user_id")
      ? "LEFT JOIN `users` u ON o.user_id = u.id"
      : "";
    const selectFields = orderCols.has("user_id")
      ? "o.*, u.name AS user_name, u.email AS user_email, u.mobile AS user_mobile"
      : "o.*";

    const [rows] = await queryWithRetry(
      `SELECT ${selectFields} FROM \`orders\` o ${joinClause} ORDER BY o.id DESC`
    );

    const formatted = rows.map((o) => {
      let items = [];
      let shippingAddress = {};
      try {
        items =
          typeof o.items === "string" ? JSON.parse(o.items) : o.items || [];
      } catch {
        items = [];
      }
      try {
        shippingAddress =
          typeof o.shipping_address === "string"
            ? JSON.parse(o.shipping_address)
            : o.shipping_address || {};
      } catch {
        shippingAddress = { raw: o.shipping_address || "" };
      }

      return {
        ...o,
        status: statusCol ? o[statusCol] || "Pending" : o.status || "Pending",
        items,
        shipping_address: shippingAddress,
      };
    });

    return res.json({ orders: formatted });
  } catch (err) {
    console.error("Admin get orders error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to fetch orders." });
  }
});

router.put("/orders/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || "").trim();
  const trackingNumber = String(req.body?.tracking_number || "").trim();
  const courierName = String(req.body?.courier_name || "").trim();

  if (!ALLOWED_ORDER_STATUSES.includes(status)) {
    return res.status(400).json({
      message: `Invalid status. Allowed: ${ALLOWED_ORDER_STATUSES.join(", ")}`,
    });
  }

  try {
    const orderCols = await getTableColumns("orders");
    const statusCol = (await getOrderStatusColumn()) || "status";

    const updates = [status];
    const setParts = [`\`${statusCol}\` = ?`];

    if (orderCols.has("tracking_number") && trackingNumber) {
      setParts.push("`tracking_number` = ?");
      updates.push(trackingNumber);
    }
    if (orderCols.has("courier_name") && courierName) {
      setParts.push("`courier_name` = ?");
      updates.push(courierName);
    }

    updates.push(id);
    await queryWithRetry(
      `UPDATE \`orders\` SET ${setParts.join(", ")} WHERE id = ?`,
      updates
    );

    return res.json({
      success: true,
      id,
      status,
      tracking_number: trackingNumber,
      courier_name: courierName,
      message: `Order #${id} updated to ${status}.`,
    });
  } catch (err) {
    console.error("Admin update order status error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to update order status." });
  }
});

export default router;