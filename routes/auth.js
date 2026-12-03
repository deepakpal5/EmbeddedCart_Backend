import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import pool from "../db.js";
import { requireAuth, signToken } from "../middleware/auth.js";
import {
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "../middleware/mailer.js";

const router = express.Router();

const STRONG_PASSWORD_REGEX =
  /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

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

function formatUser(u) {
  let parsedAddress = {};
  let parsedCart = [];
  try {
    parsedAddress =
      typeof u.address === "string" ? JSON.parse(u.address) : u.address || {};
  } catch {
    parsedAddress = { raw: u.address || "" };
  }
  try {
    parsedCart = u.cart_data ? JSON.parse(u.cart_data) : [];
  } catch {
    parsedCart = [];
  }

  return {
    id: u.id,
    name: u.name,
    email: u.email,
    mobile: u.mobile,
    role: u.role || "Customer",
    address: parsedAddress,
    cart_data: parsedCart,
    is_verified: Boolean(u.is_verified),
    photourl: u.photourl || null,
  };
}

function buildVerifyUrl(token) {
  const frontendUrl = (
    process.env.FRONTEND_URL || "http://localhost:5173"
  ).replace(/\/+$/, "");
  return `${frontendUrl}/verify-email?token=${encodeURIComponent(token)}`;
}

// Register (creates unverified 'Customer' and sends confirmation link only)
router.post("/register", async (req, res) => {
  const { name, email, password, mobile, address = {} } = req.body;

  if (!name || !email || !password || !mobile) {
    return res
      .status(400)
      .json({ message: "Name, email, mobile, and password are required." });
  }

  const cleanName = String(name).trim();
  const cleanEmail = String(email).trim().toLowerCase();
  const cleanMobile = String(mobile).replace(/\D/g, "").slice(-10);

  if (cleanMobile.length !== 10) {
    return res
      .status(400)
      .json({ message: "Enter a valid 10-digit mobile number." });
  }

  if (!STRONG_PASSWORD_REGEX.test(String(password))) {
    return res.status(400).json({
      message:
        "Password must be at least 8 characters and include 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special character.",
    });
  }

  try {
    const [existing] = await queryWithRetry(
      "SELECT id, is_verified FROM users WHERE email = ? LIMIT 1",
      [cleanEmail]
    );

    const verifyToken = crypto.randomBytes(24).toString("hex");
    const hashed = await bcrypt.hash(String(password), 10);
    const addressJson =
      typeof address === "string" ? address : JSON.stringify(address);

    if (existing.length) {
      if (Number(existing[0].is_verified) === 1) {
        return res
          .status(409)
          .json({ message: "Email is already registered." });
      }

      await queryWithRetry(
        `UPDATE users
         SET name = ?, password = ?, mobile = ?, address = ?,
             verification_token = ?, verification_expiry = DATE_ADD(NOW(), INTERVAL 24 HOUR)
         WHERE id = ?`,
        [cleanName, hashed, cleanMobile, addressJson, verifyToken, existing[0].id]
      );
    } else {
      await queryWithRetry(
        `INSERT INTO users
         (name, email, password, mobile, role, address, cart_data, is_verified, verification_token, verification_expiry)
         VALUES (?, ?, ?, ?, 'Customer', ?, '[]', 0, ?, DATE_ADD(NOW(), INTERVAL 24 HOUR))`,
        [cleanName, cleanEmail, hashed, cleanMobile, addressJson, verifyToken]
      );
    }

    await sendVerificationEmail({
      to: cleanEmail,
      name: cleanName,
      verifyUrl: buildVerifyUrl(verifyToken),
    });

    return res.status(201).json({
      success: true,
      requiresVerification: true,
      email: cleanEmail,
      message:
        "Confirmation link sent to your email. Click the link to verify your account before logging in.",
    });
  } catch (err) {
    console.error("Register error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Registration failed." });
  }
});

// Confirm Email via Token
router.post("/verify-email", async (req, res) => {
  const cleanToken = String(req.body?.token || "").trim();

  if (!cleanToken) {
    return res
      .status(400)
      .json({ message: "Confirmation token is required." });
  }

  try {
    const [rows] = await queryWithRetry(
      `SELECT * FROM users
       WHERE verification_token = ? AND verification_expiry > NOW()
       LIMIT 1`,
      [cleanToken]
    );

    if (!rows.length) {
      return res
        .status(400)
        .json({ message: "Confirmation link is invalid or expired." });
    }

    const user = rows[0];

    await queryWithRetry(
      `UPDATE users
       SET is_verified = 1, verification_token = NULL, verification_expiry = NULL
       WHERE id = ?`,
      [user.id]
    );

    return res.json({
      success: true,
      message: "Email confirmed. You can now log in to your account.",
    });
  } catch (err) {
    console.error("Verify email error:", err);
    return res
      .status(500)
      .json({ message: "Email confirmation failed." });
  }
});

// Resend Confirmation Link
router.post("/resend-verification", async (req, res) => {
  const cleanEmail = String(req.body?.email || "").trim().toLowerCase();
  if (!cleanEmail) {
    return res.status(400).json({ message: "Email is required." });
  }

  try {
    const [rows] = await queryWithRetry(
      "SELECT id, name, is_verified FROM users WHERE email = ? LIMIT 1",
      [cleanEmail]
    );

    if (!rows.length) {
      return res
        .status(404)
        .json({ message: "No account found with this email." });
    }

    if (Number(rows[0].is_verified) === 1) {
      return res
        .status(400)
        .json({ message: "Email is already verified. Please log in." });
    }

    const verifyToken = crypto.randomBytes(24).toString("hex");
    await queryWithRetry(
      `UPDATE users
       SET verification_token = ?, verification_expiry = DATE_ADD(NOW(), INTERVAL 24 HOUR)
       WHERE id = ?`,
      [verifyToken, rows[0].id]
    );

    await sendVerificationEmail({
      to: cleanEmail,
      name: rows[0].name,
      verifyUrl: buildVerifyUrl(verifyToken),
    });

    return res.json({
      success: true,
      message: "A new confirmation link has been sent to your email.",
    });
  } catch (err) {
    console.error("Resend verification error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to resend confirmation link." });
  }
});

// Login (blocks unverified accounts until is_verified === 1)
router.post("/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res
      .status(400)
      .json({ message: "Email and password are required." });
  }

  try {
    const [rows] = await queryWithRetry(
      "SELECT * FROM users WHERE email = ? LIMIT 1",
      [String(email).trim().toLowerCase()]
    );
    if (!rows.length) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const user = rows[0];
    const ok = await bcrypt.compare(String(password), user.password);
    if (!ok) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    if (Number(user.is_verified) !== 1) {
      return res.status(403).json({
        requiresVerification: true,
        email: user.email,
        message:
          "Please verify your email address using the confirmation link before logging in.",
      });
    }

    const token = signToken(user);
    await queryWithRetry("UPDATE users SET token = ? WHERE id = ?", [
      token,
      user.id,
    ]);

    return res.json({ token, user: formatUser(user) });
  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({ message: err.message || "Login failed." });
  }
});

// Logout
router.post("/logout", requireAuth, async (req, res) => {
  try {
    await queryWithRetry("UPDATE users SET token = NULL WHERE id = ?", [
      req.user.id,
    ]);
    return res.json({ message: "Logged out successfully." });
  } catch (err) {
    console.error("Logout error:", err);
    return res.status(500).json({ message: "Logout failed." });
  }
});

// Get Profile
router.get("/me", requireAuth, (req, res) => {
  return res.json({ user: formatUser(req.user) });
});

// Update Profile & Address
router.put("/me", requireAuth, async (req, res) => {
  const { name, mobile, address, photourl } = req.body;
  const addressJson =
    address !== undefined
      ? typeof address === "string"
        ? address
        : JSON.stringify(address)
      : req.user.address;

  try {
    await queryWithRetry(
      `UPDATE users
       SET name = COALESCE(?, name),
           mobile = COALESCE(?, mobile),
           address = ?,
           photourl = COALESCE(?, photourl)
       WHERE id = ?`,
      [
        name ? String(name).trim() : null,
        mobile ? String(mobile).replace(/\D/g, "").slice(-10) : null,
        addressJson,
        photourl || null,
        req.user.id,
      ]
    );

    const [rows] = await queryWithRetry(
      "SELECT * FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    return res.json({ user: formatUser(rows[0]) });
  } catch (err) {
    console.error("Update profile error:", err);
    return res.status(500).json({ message: "Profile update failed." });
  }
});

// Sync Cart to users.cart_data
router.put("/cart", requireAuth, async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  try {
    await queryWithRetry("UPDATE users SET cart_data = ? WHERE id = ?", [
      JSON.stringify(items),
      req.user.id,
    ]);
    return res.json({ cart_data: items });
  } catch (err) {
    console.error("Sync cart error:", err);
    return res.status(500).json({ message: "Failed to sync cart." });
  }
});

// Forgot Password (6-digit OTP, 5-minute expiry)
router.post("/forgot-password", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ message: "Email is required." });
  }

  try {
    const [rows] = await queryWithRetry(
      "SELECT id FROM users WHERE email = ? LIMIT 1",
      [email]
    );

    if (!rows.length) {
      return res
        .status(404)
        .json({ message: "No account found with this email address." });
    }

    const resetToken = String(crypto.randomInt(100000, 1000000));

    await queryWithRetry(
      "UPDATE users SET reset_token = ?, token_expiry = DATE_ADD(NOW(), INTERVAL 5 MINUTE) WHERE id = ?",
      [resetToken, rows[0].id]
    );

    await sendPasswordResetEmail({ to: email, token: resetToken });

    return res.json({
      success: true,
      message: "6-digit OTP sent to your registered email address.",
    });
  } catch (err) {
    console.error("Forgot password error:", err);
    return res.status(500).json({
      message: err.message || "Failed to send password reset OTP.",
    });
  }
});

// Reset Password
router.post("/reset-password", async (req, res) => {
  const cleanToken = String(req.body?.token || "").trim();
  const pwd = String(req.body?.newPassword || "");

  if (!/^\d{6}$/.test(cleanToken)) {
    return res.status(400).json({ message: "Enter a valid 6-digit OTP." });
  }

  if (!STRONG_PASSWORD_REGEX.test(pwd)) {
    return res.status(400).json({
      message:
        "Password must be at least 8 characters and include 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special character.",
    });
  }

  try {
    const [rows] = await queryWithRetry(
      "SELECT id FROM users WHERE reset_token = ? AND token_expiry > NOW() LIMIT 1",
      [cleanToken]
    );
    if (!rows.length) {
      return res.status(400).json({ message: "OTP is invalid or expired." });
    }

    const hashed = await bcrypt.hash(pwd, 10);
    await queryWithRetry(
      "UPDATE users SET password = ?, reset_token = NULL, token_expiry = NULL, token = NULL WHERE id = ?",
      [hashed, rows[0].id]
    );

    return res.json({ message: "Password updated. Please log in again." });
  } catch (err) {
    console.error("Reset password error:", err);
    return res.status(500).json({
      message:
        "Database connection error while resetting password. Please try again.",
    });
  }
});



// Change Password (Authenticated)
router.put("/change-password", requireAuth, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || "");
  const newPassword = String(req.body?.newPassword || "");

  if (!currentPassword || !newPassword) {
    return res
      .status(400)
      .json({ message: "Current password and new password are required." });
  }

  if (!STRONG_PASSWORD_REGEX.test(newPassword)) {
    return res.status(400).json({
      message:
        "Password must be at least 8 characters and include 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special character.",
    });
  }

  if (currentPassword === newPassword) {
    return res
      .status(400)
      .json({ message: "New password must be different from current password." });
  }

  try {
    const [rows] = await queryWithRetry(
      "SELECT id, password FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    if (!rows.length) {
      return res.status(404).json({ message: "User not found." });
    }

    const valid = await bcrypt.compare(currentPassword, rows[0].password);
    if (!valid) {
      return res.status(401).json({ message: "Current password is incorrect." });
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await queryWithRetry("UPDATE users SET password = ? WHERE id = ?", [
      hashed,
      req.user.id,
    ]);

    return res.json({
      success: true,
      message: "Password updated successfully.",
    });
  } catch (err) {
    console.error("Change password error:", err);
    return res
      .status(500)
      .json({ message: err.message || "Failed to update password." });
  }
});
export default router;