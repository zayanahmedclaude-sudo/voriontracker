import nodemailer from 'nodemailer';

function getMailSetting(key: string, fallback?: string) {
  const value = process.env[key] ?? fallback ?? '';
  const trimmed = String(value).trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function getBooleanSetting(key: string, fallback = false) {
  const value = process.env[key];
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

const SMTP_HOST = getMailSetting('SMTP_HOST', getMailSetting('GMAIL_HOST', 'smtp.gmail.com'));
const SMTP_PORT = Number(getMailSetting('SMTP_PORT', getMailSetting('GMAIL_PORT', '587')));
const SMTP_USER = getMailSetting('SMTP_USER', getMailSetting('GMAIL_USER', ''));
const SMTP_PASS = getMailSetting('SMTP_PASS', getMailSetting('GMAIL_APP_PASSWORD', getMailSetting('GMAIL_PASS', '')));
const SMTP_FROM_EMAIL = getMailSetting('SMTP_FROM_EMAIL', getMailSetting('GMAIL_FROM', SMTP_USER));
const SMTP_FROM_NAME = getMailSetting('SMTP_FROM_NAME', getMailSetting('GMAIL_FROM_NAME', 'HourKeepr'));
const APP_URL = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const SMTP_SECURE = getBooleanSetting('SMTP_SECURE', SMTP_PORT === 465);
const SMTP_REQUIRE_TLS = getBooleanSetting('SMTP_REQUIRE_TLS', true);

/** Product name in every email. The support address stays configurable until the domain is chosen (D9). */
const BRAND = 'HourKeepr';
const SUPPORT_EMAIL = getMailSetting('SUPPORT_EMAIL', 'support@vorionsystems.com');

let transporter: nodemailer.Transporter | null = null;

export function hasSmtpConfig() {
  return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);
}

function getTransporter() {
  if (transporter) return transporter;

  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    throw new Error(
      'SMTP is not configured. Set SMTP_HOST/SMTP_USER/SMTP_PASS or Gmail GMAIL_USER/GMAIL_APP_PASSWORD in your environment.'
    );
  }

  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    requireTLS: SMTP_REQUIRE_TLS,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    ...(SMTP_HOST.includes('gmail') ? { service: 'gmail' } : {}),
  });

  return transporter;
}

function escapeHtml(str: string) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const FONT = "Arial,Helvetica,sans-serif";

/** A primary button (table-free <a>, works in every mail client). */
function button(href: string, label: string) {
  return `<a href="${escapeHtml(href)}" style="background:#0C0F14;color:#D4F65A;padding:11px 20px;border-radius:9px;text-decoration:none;display:inline-block;font-family:${FONT};font-size:14px;font-weight:700;">${escapeHtml(label)}</a>`;
}

/** "If the button doesn't work" fallback link. */
function linkFallback(href: string) {
  return `<p style="margin:20px 0 0;font-family:${FONT};font-size:12px;line-height:1.6;color:#64748b;">If the button doesn't work, copy this link into your browser:<br><span style="word-break:break-all;color:#334155;">${escapeHtml(href)}</span></p>`;
}

/**
 * Shared HourKeepr email layout. The header is a text wordmark (the prototype's
 * lime mark + "HourKeepr"), not an image, so it shows even when images are blocked.
 */
function brandedEmail(opts: { title: string; preheader: string; body: string }) {
  const year = new Date().getFullYear();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(opts.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F6F7F3;">
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#F6F7F3;">${escapeHtml(opts.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F6F7F3;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E4E7DE;">
          <tr>
            <td style="padding:22px 32px;background-color:#0C0F14;">
              <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                <td style="width:30px;height:30px;background-color:#D4F65A;border-radius:8px;text-align:center;vertical-align:middle;font-family:${FONT};font-size:17px;font-weight:700;color:#0C0F14;">H</td>
                <td style="padding-left:10px;font-family:${FONT};font-size:19px;font-weight:700;letter-spacing:-0.3px;color:#F1F3F6;">HourKeepr</td>
              </tr></table>
            </td>
          </tr>
          <tr>
            <td style="padding:36px 32px 32px;font-family:${FONT};font-size:15px;line-height:1.6;color:#334155;">
              ${opts.body}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px;background-color:#F8FAF6;border-top:1px solid #E4E7DE;font-family:${FONT};font-size:12px;color:#64748b;">
              &copy; ${year} ${BRAND} &middot; Support:
              <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#334155;text-decoration:underline;">${escapeHtml(SUPPORT_EMAIL)}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

const heading = (text: string) => `<h1 style="margin:0 0 12px;font-family:${FONT};font-size:23px;line-height:1.3;color:#0C0F14;">${text}</h1>`;
const para = (html: string) => `<p style="margin:0 0 16px;">${html}</p>`;

/**
 * Sends a "here are your account credentials" email.
 * Used for roles that are created with an admin-set password up front
 * (employee, team_lead, qa_manager) rather than the self-service invite-link flow.
 */
export async function sendCredentialsEmail(opts: {
  to: string;
  name: string;
  password: string;
  role: string;
}) {
  const { to, name, password, role } = opts;
  const t = getTransporter();

  const roleLabel = role.replace(/_/g, ' ');
  const loginUrl = `${APP_URL}/login`;
  const label = (text: string) => `<span style="display:block;font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#64748b;">${text}</span>`;

  const html = brandedEmail({
    title: `Welcome to ${BRAND}`,
    preheader: `Your ${BRAND} account is ready. Sign in with the details inside.`,
    body: `
      ${heading(`Welcome, ${escapeHtml(name)}`)}
      ${para(`Your ${BRAND} account has been created. You've been added as <strong style="color:#0C0F14;">${escapeHtml(roleLabel)}</strong>.`)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F8FAF6;border:1px solid #E4E7DE;border-radius:12px;">
        <tr><td style="padding:18px 20px;">
          ${label('Email')}
          <span style="display:block;margin-top:4px;font-size:15px;color:#0C0F14;">${escapeHtml(to)}</span>
          <div style="border-top:1px solid #E4E7DE;margin:14px 0;"></div>
          ${label('Temporary password')}
          <span style="display:block;margin-top:4px;font-family:'Courier New',monospace;font-size:17px;font-weight:700;letter-spacing:.5px;color:#0C0F14;background-color:#EEF1E8;padding:8px 12px;border-radius:6px;">${escapeHtml(password)}</span>
        </td></tr>
      </table>
      <p style="margin:24px 0 0;">${button(loginUrl, 'Sign in')}</p>
      <p style="margin:20px 0 0;font-size:12px;line-height:1.6;color:#64748b;">Please change this password after you sign in. If you weren't expecting this email, you can ignore it or contact support.</p>`,
  });

  const text =
    `Welcome to ${BRAND}, ${name}\n\n` +
    `An account has been created for you as ${roleLabel}.\n\n` +
    `Email: ${to}\n` +
    `Temporary password: ${password}\n\n` +
    `Sign in: ${loginUrl}\n\n` +
    `Please change your password after you sign in.`;

  const info = await t.sendMail({
    from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`,
    to,
    subject: `Your ${BRAND} account`,
    html,
    text,
  });
  console.log('[mailer] credentials email accepted', { to, messageId: info?.messageId });
}

export async function sendInviteEmail(opts: {
  to: string;
  name: string;
  role: string;
  actionUrl: string;
}) {
  const { to, name, role, actionUrl } = opts;
  const t = getTransporter();
  const roleLabel = role.replace(/_/g, ' ');

  const html = brandedEmail({
    title: `You're invited to ${BRAND}`,
    preheader: `Finish setting up your ${BRAND} account.`,
    body: `
      ${heading(`You're invited, ${escapeHtml(name)}`)}
      ${para(`An account was created for you as <strong style="color:#0C0F14;">${escapeHtml(roleLabel)}</strong>.`)}
      ${para('Use the button below to finish setting up your account and choose a password.')}
      <p style="margin:8px 0 0;">${button(actionUrl, 'Accept invitation')}</p>
      ${linkFallback(actionUrl)}`,
  });

  const text =
    `You have been invited to ${BRAND}, ${name}\n\n` +
    `An account was created for you as ${roleLabel}.\n\n` +
    `Finish setting up your account: ${actionUrl}`;

  const info = await t.sendMail({
    from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`,
    to,
    subject: `You're invited to ${BRAND}`,
    html,
    text,
  });
  console.log('[mailer] invite email accepted', { to, messageId: info?.messageId });
}

export async function sendVerificationEmail(opts: {
  to: string;
  name: string;
  actionUrl: string;
}) {
  const { to, name, actionUrl } = opts;
  const t = getTransporter();

  const html = brandedEmail({
    title: `Verify your ${BRAND} account`,
    preheader: `Verify your ${BRAND} account to continue.`,
    body: `
      ${heading('Verify your account')}
      ${para(`Hello ${escapeHtml(name)},`)}
      ${para(`Use the button below to verify your ${BRAND} account and continue.`)}
      <p style="margin:8px 0 0;">${button(actionUrl, 'Verify account')}</p>
      ${linkFallback(actionUrl)}`,
  });

  const text = `Verify your ${BRAND} account, ${name}: ${actionUrl}`;

  const info = await t.sendMail({
    from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`,
    to,
    subject: `Verify your ${BRAND} account`,
    html,
    text,
  });
  console.log('[mailer] verification email accepted', { to, messageId: info?.messageId });
}

export async function sendPasswordResetEmail(opts: {
  to: string;
  name: string;
  actionUrl: string;
}) {
  const { to, name, actionUrl } = opts;
  const t = getTransporter();

  const html = brandedEmail({
    title: `Reset your ${BRAND} password`,
    preheader: `Choose a new password for your ${BRAND} account.`,
    body: `
      ${heading('Reset your password')}
      ${para(`Hello ${escapeHtml(name)},`)}
      ${para(`Use the button below to choose a new password for your ${BRAND} account. If you didn't ask for this, you can ignore this email.`)}
      <p style="margin:8px 0 0;">${button(actionUrl, 'Reset password')}</p>
      ${linkFallback(actionUrl)}`,
  });

  const text = `Reset your ${BRAND} password, ${name}: ${actionUrl}`;

  const info = await t.sendMail({
    from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`,
    to,
    subject: `Reset your ${BRAND} password`,
    html,
    text,
  });
  console.log('[mailer] password reset email accepted', { to, messageId: info?.messageId });
}

/**
 * Screenshot flag report email — sent via the same Gmail/SMTP transporter
 * as every other email in this file (invite, verification, credentials).
 * Uses GMAIL_USER / GMAIL_APP_PASSWORD (or SMTP_* equivalents) from the
 * environment.
 */
export async function sendScreenshotFlagReportEmail(opts: {
  to: string[];
  cc?: string[];
  subject: string;
  html: string;
  text: string;
  attachments?: Array<{ filename: string; path?: string; content?: Buffer }>;
}) {
  const t = getTransporter();
  const info = await t.sendMail({
    from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`,
    to: opts.to.join(', '),
    cc: opts.cc?.length ? opts.cc.join(', ') : undefined,
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
    attachments: opts.attachments,
  });
  console.log('[mailer] screenshot flag email accepted', {
    to: opts.to,
    cc: opts.cc || [],
    messageId: info?.messageId,
  });
}

/** Short plain notice (support access requests and break-glass alerts). */
export async function sendNoticeEmail(opts: { to: string; subject: string; text: string }) {
  const t = getTransporter();
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.55;color:#101828">${escapeHtml(opts.text).replace(/\n/g, '<br>')}</div>`;
  await t.sendMail({ from: `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`, to: opts.to, subject: opts.subject, text: opts.text, html });
}
