import nodemailer from "nodemailer";

function createTransporter() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = String(process.env.SMTP_SECURE || "true") === "true";

  if (!host || !user || !pass) {
    throw new Error(
      `Missing SMTP credentials in .env (SMTP_HOST=${host || "MISSING"}, SMTP_USER=${user || "MISSING"}, SMTP_PASS=${pass ? "SET" : "MISSING"})`
    );
  }

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user,
      pass,
    },
  });
}



export async function sendVerificationEmail({ to, name, verifyUrl }) {
  const fromAddress =
    process.env.MAIL_FROM || '"EmbedTechnolozix Solution" <support@embedtechnolozix.com>';

  const subject = "Confirm Your EmbeddedCart Account";
  const text = [
    `Hi ${name || "there"},`,
    "",
    "Welcome to EmbeddedCart by EmbedTechnolozix Solution.",
    "Click the confirmation link below to verify your email and activate your account:",
    verifyUrl,
    "",
    "This link expires in 24 hours. If you did not register, ignore this email.",
    "— EmbedTechnolozix Solution",
  ].join("\n");

  const transporter = createTransporter();
  await transporter.verify();

  const info = await transporter.sendMail({
    from: fromAddress,
    to,
    subject,
    text,
  });

  console.log("Verification confirmation link sent:", {
    to,
    messageId: info.messageId,
    accepted: info.accepted,
  });

  return { sent: true, messageId: info.messageId };
}


export async function sendPasswordResetEmail({ to, token }) {
  const fromAddress =
    process.env.MAIL_FROM || '"EmbedTechnolozix Solution" <support@embedtechnolozix.com>';

  const subject = "Your EmbeddedCart Password Reset OTP";
  const text = [
    "Hi,",
    "",
    `Your 6-digit password reset OTP is: ${token}`,
    "",
    "This OTP expires in 5 minutes.",
    "— EmbedTechnolozix Solution",
  ].join("\n");

  const transporter = createTransporter();
  await transporter.verify();

  const info = await transporter.sendMail({
    from: fromAddress,
    to,
    subject,
    text,
  });

  console.log("Hostinger SMTP OTP sent:", {
    to,
    messageId: info.messageId,
    accepted: info.accepted,
    response: info.response,
  });

  return { sent: true, mode: "smtp", messageId: info.messageId };
}