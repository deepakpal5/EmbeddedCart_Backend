import jwt from "jsonwebtoken";
import pool from "../db.js";

const JWT_SECRET =
  process.env.JWT_SECRET || "change_this_to_a_strong_random_secret";

export function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, {
    expiresIn: "30d",
  });
}

export function requireAdmin(req, res, next) {
  if (!req.user || String(req.user.role || "").toLowerCase() !== "admin") {
    return res.status(403).json({ message: "Admin access required." });
  }
  return next();
}

export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({ message: "Authentication required." });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const [rows] = await pool.query(
      "SELECT id, name, email, mobile, role, address, cart_data, is_verified, photourl FROM users WHERE id = ? AND token = ?",
      [decoded.id, token]
    );

    if (!rows.length) {
      return res.status(401).json({ message: "Session expired or invalid." });
    }

    req.user = rows[0];
    req.token = token;
    return next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }
}

export async function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
  if (!token) return next();

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const [rows] = await pool.query(
      "SELECT id, name, email, mobile, role, address FROM users WHERE id = ? AND token = ?",
      [decoded.id, token]
    );
    if (rows.length) req.user = rows[0];
  } catch {
    // Proceed as guest if token is stale
  }
  return next();
}