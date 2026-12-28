require("dotenv").config();
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || "pulsemail-dev-secret-change-in-production";

// ─── Middleware ───
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "10mb" }));

// ─── Database Setup ───
const db = new Database(path.join(__dirname, "pulsemail.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    first_name TEXT NOT NULL,
    last_name TEXT DEFAULT '',
    email TEXT NOT NULL,
    group_tag TEXT DEFAULT 'Newsletter',
    notes TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'Newsletter',
    status TEXT DEFAULT 'Draft',
    subject TEXT DEFAULT '',
    body TEXT DEFAULT '',
    cta TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    from_email TEXT DEFAULT '',
    brand_color TEXT DEFAULT '#008CFF',
    sent_count INTEGER DEFAULT 0,
    open_count INTEGER DEFAULT 0,
    click_count INTEGER DEFAULT 0,
    scheduled_at DATETIME,
    sent_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS sent_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    campaign_id INTEGER,
    to_email TEXT NOT NULL,
    cc TEXT DEFAULT '',
    bcc TEXT DEFAULT '',
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    sender_name TEXT DEFAULT '',
    from_email TEXT DEFAULT '',
    status TEXT DEFAULT 'sent',
    error_message TEXT,
    sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL
  );
`);

// ─── Transactional email providers ───
// Postmark is preferred when POSTMARK_API_TOKEN is set; Resend is the fallback.
const POSTMARK_API_TOKEN = process.env.POSTMARK_API_TOKEN || "";
const POSTMARK_MESSAGE_STREAM = process.env.POSTMARK_MESSAGE_STREAM || "outbound";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const DEFAULT_FROM_EMAIL = process.env.DEFAULT_FROM_EMAIL || "hello@assistdsk.com";
const SENDING_DOMAIN = DEFAULT_FROM_EMAIL.split("@")[1].toLowerCase();

// Only addresses on the verified sending domain are accepted by Resend.
// Anything else (old domain, gmail, typos) falls back to the default sender.
function resolveFromEmail(requested) {
  const email = String(requested || "").trim().toLowerCase();
  const domain = email.split("@")[1];
  return domain === SENDING_DOMAIN ? email : DEFAULT_FROM_EMAIL;
}

function parseAddressList(value) {
  if (!value) return [];
  return (Array.isArray(value) ? value : String(value).split(","))
    .map(item => String(item).trim())
    .filter(Boolean);
}

// Resend expects "Display Name <email@domain>"; strip characters that would break that format.
function formatFrom({ name, email }) {
  const safeName = String(name || "").replace(/[<>"\r\n]/g, "").trim();
  return safeName ? `${safeName} <${email}>` : email;
}

async function sendViaResend({ from, to, cc, bcc, subject, html, text }) {
  const payload = { from: formatFrom(from), to: parseAddressList(to), subject, html };
  if (text) payload.text = text;
  const ccList = parseAddressList(cc);
  const bccList = parseAddressList(bcc);
  if (ccList.length) payload.cc = ccList;
  if (bccList.length) payload.bcc = bccList;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${RESEND_API_KEY}`,
    },
    body: JSON.stringify(payload),
  });

  const responseText = await res.text();
  let data;
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    data = { message: responseText };
  }
  if (!res.ok) {
    const detail = data.message || data.code || responseText || `HTTP ${res.status}`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return data;
}

// Postmark expects comma-separated recipient strings and PascalCase fields.
async function sendViaPostmark({ from, to, cc, bcc, subject, html, text }) {
  const payload = {
    From: formatFrom(from),
    To: parseAddressList(to).join(","),
    Subject: subject,
    HtmlBody: html,
    MessageStream: POSTMARK_MESSAGE_STREAM,
  };
  if (text) payload.TextBody = text;
  const ccList = parseAddressList(cc);
  const bccList = parseAddressList(bcc);
  if (ccList.length) payload.Cc = ccList.join(",");
  if (bccList.length) payload.Bcc = bccList.join(",");

  const res = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "X-Postmark-Server-Token": POSTMARK_API_TOKEN,
    },
    body: JSON.stringify(payload),
  });

  const responseText = await res.text();
  let data;
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    data = { Message: responseText };
  }
  if (!res.ok) {
    const detail = data.Message || data.ErrorCode || responseText || `HTTP ${res.status}`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  // Normalize to { id } so callers can log it like Resend's response.
  return { id: data.MessageID };
}

if (POSTMARK_API_TOKEN) {
  console.log(`✅ Postmark configured — real emails will be sent via Postmark (stream: ${POSTMARK_MESSAGE_STREAM})\n`);
} else if (RESEND_API_KEY) {
  console.log("✅ Resend API key configured — real emails will be sent via Resend\n");
} else {
  console.log("⚠️  No email provider configured. Email sending will be simulated.");
  console.log("   Set POSTMARK_API_TOKEN (preferred) or RESEND_API_KEY in your environment.\n");
}

// ─── Auth Middleware ───
function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required" });
  }
  try {
    const token = header.split(" ")[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    req.userId = decoded.id;
    req.userEmail = decoded.email;
    req.userName = decoded.name;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// ─── Build HTML Email ───
function buildEmailHTML({ senderName, subject, body, cta, brandColor, firstName, support }) {
  const color = brandColor || "#008CFF";
  const name = firstName || "there";
  const lines = body.split("\n").filter(Boolean);

  let bodyHTML = "";
  for (const line of lines) {
    const trimmed = line.trim();
    const stepMatch = trimmed.match(/^(\d+)[\.\)]\s*(.*)/);
    const bulletMatch = trimmed.match(/^[•\-]\s*(.*)/);

    if (stepMatch) {
      bodyHTML += `
     <tr><td style="padding:4px 0">
          <table><tr>
            <td style="width:24px;vertical-align:top;padding-top:2px">
              <div style="width:24px;height:24px;background:${color};color:#fff;font-size:13px;font-weight:700;text-align:center;border-radius:50%;line-height:28px">${stepMatch[1]}</div>
            </td>
            <td style="padding-left:12px;font-size:15px;color:#374151;line-height:1.6;vertical-align:top">${stepMatch[2]}</td>
          </tr></table>
        </td></tr>`;
    } else if (bulletMatch) {
      bodyHTML += `<tr><td style="padding:3px 0 3px 8px;font-size:15px;color:#374151;line-height:1.6">• ${bulletMatch[1]}</td></tr>`;
    } else {
      bodyHTML += `<tr><td style="padding:8px 0;font-size:15px;color:#374151;line-height:1.7">${trimmed}</td></tr>`;
    }
  }

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
        <!-- Banner -->
        <tr><td style="background:${color};padding:28px 32px">
          <div style="font-size:22px;font-weight:700;color:#ffffff">${senderName}</div>
        </td></tr>
        <!-- Body -->
        <tr><td style="padding:32px">
          <div style="font-size:20px;font-weight:700;color:#111827;margin-bottom:16px;line-height:1.3">${subject}</div>
          <p style="font-size:15px;color:#374151;margin:0 0 12px">Hi ${name},</p>
          <table width="100%" cellpadding="0" cellspacing="0">
            ${bodyHTML}
          </table>
          <!-- Footer -->
          <div style="border-top:1px solid #e5e7eb;padding-top:20px;margin-top:24px;font-size:12px;color:#9ca3af;line-height:1.6">
            This email was sent by <strong style="color:#6b7280">${senderName}</strong>. If you believe you received this in error, please contact our support team.
          </div>
          ${support && support.trim() ? `
          <!-- Support Contact -->
          <table cellpadding="0" cellspacing="0" width="100%" style="margin-top:16px">
            <tr><td style="background:#f4f5f8;border-radius:10px;padding:14px 16px">
              <table cellpadding="0" cellspacing="0"><tr>
                <td style="width:28px;height:28px;background:#f3f4f6;border-radius:50%;text-align:center;vertical-align:middle">
                  <img src="https://img.icons8.com/ios-filled/24/6b7280/phone.png" alt="phone" width="13" height="13" style="vertical-align:middle"/>
                </td>
                <td style="padding-left:12px">
                  <div style="font-size:12px;font-weight:600;color:#374151">Get in touch with ${senderName}. Available 24/7.</div>
                  <div style="font-size:13px;font-weight:600;color:${color};margin-top:2px">${support}</div>
                </td>
              </tr></table>
            </td></tr>
          </table>` : ""}
        </td></tr>
      </table>
      <!-- Copyright & Unsubscribe -->
      <p style="font-size:11px;color:#c0c4cc;margin-top:16px;text-align:center">
        &copy; ${new Date().getFullYear()} ${senderName} &middot; <a href="#" style="color:#c0c4cc;text-decoration:underline">Unsubscribe</a> &middot; <a href="#" style="color:#c0c4cc;text-decoration:underline">Privacy Policy</a>
      </p>
    </td></tr>
  </table>
</body>
</html>`;
}


// ════════════════════════════════════════════
// AUTH ROUTES
// ════════════════════════════════════════════

// ─── Register ───
app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: "Name, email, and password are required" });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }
    if (!email.includes("@")) {
      return res.status(400).json({ error: "Invalid email address" });
    }

    // Check if user exists
    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email.toLowerCase());
    if (existing) {
      return res.status(409).json({ error: "An account with this email already exists" });
    }

    // Hash password and create user
    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare("INSERT INTO users (name, email, password) VALUES (?, ?, ?)").run(name, email.toLowerCase(), hash);

    const token = jwt.sign({ id: result.lastInsertRowid, email: email.toLowerCase(), name }, JWT_SECRET, { expiresIn: "7d" });

    console.log(`✅ New user registered: ${email}`);

    res.status(201).json({
      token,
      user: { id: result.lastInsertRowid, name, email: email.toLowerCase() },
    });
  } catch (err) {
    console.error("Register error:", err);
    res.status(500).json({ error: "Server error during registration" });
  }
});

// ─── Login ───
app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase());
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const token = jwt.sign({ id: user.id, email: user.email, name: user.name }, JWT_SECRET, { expiresIn: "7d" });

    console.log(`✅ User logged in: ${email}`);

    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email },
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Server error during login" });
  }
});

// ─── Get current user ───
app.get("/api/auth/me", auth, (req, res) => {
  const user = db.prepare("SELECT id, name, email, created_at FROM users WHERE id = ?").get(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user });
});


// ════════════════════════════════════════════
// EMAIL ROUTES
// ════════════════════════════════════════════

// ─── Send Email ───
app.post("/api/email/send", auth, async (req, res) => {
  try {
    const { to, cc, bcc, subject, body, senderName, fromEmail, cta, brandColor, firstName, support } = req.body;

    if (!to || !subject || !body) {
      return res.status(400).json({ error: "Recipient, subject, and body are required" });
    }

    const recipients = to.split(",").map(e => e.trim()).filter(Boolean);
    if (recipients.length === 0) {
      return res.status(400).json({ error: "At least one valid recipient is required" });
    }

    const resolvedSubject = subject
      .replace("{{brand}}", senderName || req.userName)
      .replace("{{month}}", new Date().toLocaleString("default", { month: "long" }));

    const html = buildEmailHTML({
      senderName: senderName || req.userName,
      subject: resolvedSubject,
      body,
      cta,
      brandColor,
      firstName,
      support,
    });

    const senderEmail = resolveFromEmail(fromEmail);

    // Plain-text alternative — emails without a text part score higher as spam.
    const plainText =
      `Hi ${firstName},\n\n` +
      String(body || "").replace(/\r/g, "").trim() +
      `\n\n— ${senderName || req.userName}`;

    let status = "sent";
    let errorMessage = null;

    if (POSTMARK_API_TOKEN || RESEND_API_KEY) {
      const provider = POSTMARK_API_TOKEN ? "Postmark" : "Resend";
      const sendFn = POSTMARK_API_TOKEN ? sendViaPostmark : sendViaResend;
      try {
        const result = await sendFn({
          from: {
            name: senderName || req.userName,
            email: senderEmail,
          },
          to: recipients,
          cc: cc || undefined,
          bcc: bcc || undefined,
          subject: resolvedSubject,
          html,
          text: plainText,
        });
        console.log(`📧 Email sent to ${to} via ${provider} — ID: ${result.id || "accepted"}`);
      } catch (mailErr) {
        status = "failed";
        errorMessage = mailErr.message;
        console.error(`❌ Email failed to ${to} via ${provider}:`, mailErr.message);
      }
    } else {
      console.log(`📧 [SIMULATED] Email to ${to} — Subject: "${subject}"`);
      status = "simulated";
    }

    // Log to database
    const insertEmail = db.prepare(`
      INSERT INTO sent_emails (user_id, to_email, cc, bcc, subject, body, sender_name, from_email, status, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const recipient of recipients) {
      insertEmail.run(req.userId, recipient, cc || "", bcc || "", resolvedSubject, body, senderName || req.userName, senderEmail, status, errorMessage);
    }

    if (status === "failed") {
      return res.status(500).json({ error: `Email failed: ${errorMessage}` });
    }

    res.json({
      success: true,
      status,
      message: status === "simulated"
        ? `Email simulated (no API key). ${recipients.length} recipient(s) logged.`
        : `Email sent to ${recipients.length} recipient(s) successfully!`,
      recipients: recipients.length,
    });
  } catch (err) {
    console.error("Send email error:", err);
    res.status(500).json({ error: "Failed to send email" });
  }
});

// ─── Get sent email history ───
app.get("/api/email/history", auth, (req, res) => {
  const emails = db.prepare(`
    SELECT id, to_email, subject, sender_name, from_email, status, error_message, sent_at
    FROM sent_emails WHERE user_id = ? ORDER BY sent_at DESC LIMIT 50
  `).all(req.userId);
  res.json({ emails });
});


// ════════════════════════════════════════════
// CONTACTS ROUTES
// ════════════════════════════════════════════

app.get("/api/contacts", auth, (req, res) => {
  const contacts = db.prepare("SELECT * FROM contacts WHERE user_id = ? ORDER BY created_at DESC").all(req.userId);
  res.json({ contacts });
});

app.post("/api/contacts", auth, (req, res) => {
  const { first_name, last_name, email, group_tag, notes } = req.body;
  if (!first_name || !email) {
    return res.status(400).json({ error: "First name and email are required" });
  }
  const result = db.prepare(
    "INSERT INTO contacts (user_id, first_name, last_name, email, group_tag, notes) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(req.userId, first_name, last_name || "", email, group_tag || "Newsletter", notes || "");

  const contact = db.prepare("SELECT * FROM contacts WHERE id = ?").get(result.lastInsertRowid);
  console.log(`👤 Contact added: ${first_name} ${last_name} <${email}>`);
  res.status(201).json({ contact });
});

app.delete("/api/contacts/:id", auth, (req, res) => {
  const result = db.prepare("DELETE FROM contacts WHERE id = ? AND user_id = ?").run(req.params.id, req.userId);
  if (result.changes === 0) return res.status(404).json({ error: "Contact not found" });
  res.json({ success: true });
});


// ════════════════════════════════════════════
// CAMPAIGNS ROUTES
// ════════════════════════════════════════════

app.get("/api/campaigns", auth, (req, res) => {
  const campaigns = db.prepare("SELECT * FROM campaigns WHERE user_id = ? ORDER BY created_at DESC").all(req.userId);
  res.json({ campaigns });
});

app.post("/api/campaigns", auth, (req, res) => {
  const { name, type, subject, body, cta, sender_name, from_email, brand_color, status } = req.body;
  if (!name) return res.status(400).json({ error: "Campaign name is required" });

  const result = db.prepare(`
    INSERT INTO campaigns (user_id, name, type, subject, body, cta, sender_name, from_email, brand_color, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.userId, name, type || "Newsletter", subject || "", body || "", cta || "", sender_name || "", from_email || "", brand_color || "#008CFF", status || "Draft");

  const campaign = db.prepare("SELECT * FROM campaigns WHERE id = ?").get(result.lastInsertRowid);
  res.status(201).json({ campaign });
});


// ════════════════════════════════════════════
// DASHBOARD STATS
// ════════════════════════════════════════════

app.get("/api/dashboard", auth, (req, res) => {
  const totalSent = db.prepare("SELECT COUNT(*) as count FROM sent_emails WHERE user_id = ?").get(req.userId).count;
  const totalContacts = db.prepare("SELECT COUNT(*) as count FROM contacts WHERE user_id = ?").get(req.userId).count;
  const totalCampaigns = db.prepare("SELECT COUNT(*) as count FROM campaigns WHERE user_id = ?").get(req.userId).count;
  const recentEmails = db.prepare("SELECT * FROM sent_emails WHERE user_id = ? ORDER BY sent_at DESC LIMIT 5").all(req.userId);

  res.json({
    stats: {
      emailsSent: totalSent,
      contacts: totalContacts,
      campaigns: totalCampaigns,
    },
    recentEmails,
  });
});


// ─── Start Server ───
app.listen(PORT, () => {
  console.log(`
  ╔═══════════════════════════════════════════╗
  ║         🚀 PulseMail Server              ║
  ║         Running on port ${PORT}              ║
  ╚═══════════════════════════════════════════╝
  `);
});
