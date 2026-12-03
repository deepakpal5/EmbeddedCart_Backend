import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import authRoutes from "./routes/auth.js";
import catalogRoutes from "./routes/catalog.js";
import orderRoutes from "./routes/orders.js";
import cashfreeRoutes from "./routes/cashfree.js";
import supportRoutes from "./routes/support.js";
import servicesRoutes from "./routes/services.js";
import adminRoutes from "./routes/admin.js";

const app = express();

app.use(
  cors({
    origin: [
      "https://store.embedtechnolozix.com",
      "http://localhost:5173",
      /\.ngrok-free\.app$/,
      /\.trycloudflare\.com$/,
    ],
    credentials: true,
  })
);

// Single JSON parser preserving rawBody string for Cashfree HMAC signature verification
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use(express.urlencoded({ extended: true }));

// Serve uploaded category folders under /images
const imagesRoot =
  process.env.UPLOAD_IMAGES_DIR ||
  path.resolve(process.cwd(), "public", "images");
app.use("/images", express.static(imagesRoot));

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    store: "EmbeddedCart",
    company: "EmbedTechnolozix Solution",
    cashfree_env: process.env.CASHFREE_ENV || "sandbox",
  });
});

// Unified Cashfree webhook alias + main Cashfree payment routes
app.post("/api/webhooks/cashfree", (req, res, next) => {
  req.url = "/webhook";
  cashfreeRoutes(req, res, next);
});
app.use("/api/payments/cashfree", cashfreeRoutes);

app.use("/api/auth", authRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/services", servicesRoutes);
app.use("/api/admin", adminRoutes);

const PORT = Number(process.env.PORT || 5000);
app.listen(PORT, () => {
  console.log(`EmbeddedCart (EmbedTechnolozix Solution) API listening on port ${PORT}`);
});