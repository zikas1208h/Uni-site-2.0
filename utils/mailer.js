const nodemailer = require('nodemailer');

const smtpPass = () => (process.env.SMTP_PASS || '').replace(/\s+/g, '');

const escapeHtml = (str) => String(str ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// ── HTML template ─────────────────────────────────────────────────────────────
const buildHtml = (name, otp, subtitle = 'Staff Account Setup') => {
  const safeName = escapeHtml(name || 'User');
  const safeOtp = escapeHtml(otp);
  const safeSub = escapeHtml(subtitle);
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
    <tr><td align="center">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e4e4e7;box-shadow:0 4px 24px rgba(0,0,0,.08);">
        <tr>
          <td style="background:#09090b;padding:32px 40px;text-align:center;">
            <h1 style="margin:0;color:#fff;font-size:24px;font-weight:800;">HNU Portal</h1>
            <p style="margin:8px 0 0;color:#a1a1aa;font-size:14px;">${safeSub}</p>
          </td>
        </tr>
        <tr>
          <td style="padding:36px 40px;">
            <h2 style="margin:0 0 12px;color:#09090b;font-size:20px;">Hello, ${safeName}!</h2>
            <p style="margin:0 0 24px;color:#52525b;font-size:15px;line-height:1.6;">
              Use the code below to verify your email — it expires in <strong>10 minutes</strong>.
            </p>
            <div style="text-align:center;margin:32px 0;">
              <div style="display:inline-block;background:#f4f4f5;border:2px solid #09090b;border-radius:14px;padding:20px 48px;">
                <span style="font-size:42px;font-weight:900;letter-spacing:12px;color:#09090b;">${safeOtp}</span>
              </div>
            </div>
            <p style="margin:0;color:#71717a;font-size:13px;text-align:center;">
              If you did not request this, please ignore this email.
            </p>
          </td>
        </tr>
        <tr>
          <td style="background:#fafafa;padding:20px 40px;border-top:1px solid #e4e4e7;">
            <p style="margin:0;color:#71717a;font-size:12px;text-align:center;">
              © ${new Date().getFullYear()} HNU University Portal. All rights reserved.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
};

// ── Strategy 1: Resend HTTPS API (works on Railway — no raw SMTP socket) ──────
const sendViaResend = async (toEmail, name, otp, subtitle) => {
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  await resend.emails.send({
    from: process.env.RESEND_FROM || 'HNU Portal <contact@hnu-edu.tech>',
    to: toEmail,
    subject: `Your HNU Portal verification code: ${otp}`,
    html: buildHtml(name, otp, subtitle),
    text: `Your HNU Portal verification code is: ${otp}. It expires in 10 minutes.`,
  });
};

// ── Strategy 2: nodemailer SMTP fallback (works locally) ─────────────────────
const sendViaSmtp = async (toEmail, name, otp, subtitle) => {
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    family: 4,
    auth: { user: process.env.SMTP_USER, pass: smtpPass() },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
  });
  await transporter.sendMail({
    from: `"HNU Portal" <${process.env.SMTP_USER}>`,
    to: toEmail,
    subject: `Your HNU Portal verification code: ${otp}`,
    html: buildHtml(name, otp, subtitle),
    text: `Your HNU Portal verification code is: ${otp}. It expires in 10 minutes.`,
  });
};

// ── Public API ────────────────────────────────────────────────────────────────
const sendOtpEmail = async (toEmail, name, otp) => {
  if (process.env.RESEND_API_KEY) {
    await sendViaResend(toEmail, name, otp, 'Staff Account Setup');
    return;
  }
  await sendViaSmtp(toEmail, name, otp, 'Staff Account Setup');
};

const sendPasswordResetOtpEmail = async (toEmail, name, otp) => {
  if (process.env.RESEND_API_KEY) {
    await sendViaResend(toEmail, name, otp, 'Password Reset Verification');
    return;
  }
  await sendViaSmtp(toEmail, name, otp, 'Password Reset Verification');
};

module.exports = { sendOtpEmail, sendPasswordResetOtpEmail, buildHtml, escapeHtml };
