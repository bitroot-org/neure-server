const { waNumber } = require('../../utils/phone');
const puppeteer = require('puppeteer');
const axios = require('axios');
const { s3Client } = require('../../../config/s3Client');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const NotificationService = require('../notificationsAndAnnouncements/notificationService');

const fs = require('fs');
const path = require('path');
let NEURE_LOGO_DATA_URI = '';
try {
  NEURE_LOGO_DATA_URI = 'data:image/png;base64,' +
    fs.readFileSync(path.join(__dirname, '../../../templates/assets/neure-white-strip-logo.png')).toString('base64');
} catch (e) {
  console.log('Neure invoice logo not loaded:', e.message);
}

const TERMS = `
  <ul style="margin:0;padding-left:18px;list-style:disc;">
    <li>Payment is due as per the agreed fee schedule.</li>
    <li>Services are billed for sessions conducted and professional services rendered.</li>
    <li>Cancellation and refund matters are governed by the practitioner's policies.</li>
    <li>Limited client information may be displayed to maintain confidentiality.</li>
  </ul>
`;

const MSG91_INVOICE_TEMPLATE = 'neure_invoice1';
const MSG91_INVOICE_PAY_TEMPLATE = 'neure_invoice_pay';   // same message with a "Pay now" button

const BREVO_SENDER = { name: 'Prodesk Invoice', email: 'prodesk@neure.co.in' };

const db = require('../../../config/db');
let _brevoApiKey = null;
const getBrevoApiKey = async () => {
  if (_brevoApiKey) return _brevoApiKey;
  const [rows] = await db.query(
    "SELECT secret FROM client_integration WHERE type = 'email' AND is_active = 1 LIMIT 1"
  );
  if (!rows || !rows.length) throw new Error('Brevo API key not configured in client_integration table');
  _brevoApiKey = rows[0].secret;
  return _brevoApiKey;
};

// ─── HELPERS ─────────────────────────────────────────────────────────────────

const formatDate = (d) => {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const formatINR = (n) =>
  parseFloat(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// "How to pay" block: online pay link and/or the therapist's direct details. Hidden once paid.
const buildPaymentSection = (opts) => {
  if (!opts || (!opts.pay_url && !opts.direct)) return '';
  const d = opts.direct;
  const row = (k, v) => `<tr><td style="padding:3px 14px 3px 0;color:#777;font-size:12px;white-space:nowrap;">${k}</td><td style="font-size:13px;color:#222;font-weight:600;">${esc(v)}</td></tr>`;

  const online = opts.pay_url ? `
    <div style="margin-bottom:${d ? '16px' : '0'};">
      <div style="font-size:12px;color:#555;margin-bottom:8px;">Pay securely online (UPI, cards, net banking):</div>
      <a href="${esc(opts.pay_url)}" style="display:inline-block;background:#5EA89A;color:#fff;text-decoration:none;font-weight:700;font-size:13px;padding:10px 22px;border-radius:8px;">Pay now</a>
      <div style="font-size:11px;color:#888;margin-top:6px;word-break:break-all;">${esc(opts.pay_url)}</div>
    </div>` : '';

  const direct = d ? `
    <div>
      <div style="font-size:12px;color:#555;margin-bottom:8px;">${opts.pay_url ? 'Or pay directly:' : 'Pay directly using:'}</div>
      <table style="border-collapse:collapse;"><tbody>
        ${opts.amount != null ? row('Amount', '₹' + formatINR(opts.amount)) : ''}
        ${opts.invoice_number ? row('Payment note', 'Invoice ' + opts.invoice_number) : ''}
        ${d.upi_id ? row('UPI ID', d.upi_id) : ''}
        ${d.account_number ? row('Bank', d.bank_name || '') + row('Account holder', d.account_holder || '') + row('Account number', d.account_number) + row('IFSC', d.ifsc_code || '') : ''}
      </tbody></table>
      ${opts.upi_link ? `<div style="margin-top:12px;"><a href="${esc(opts.upi_link)}" style="display:inline-block;background:#5EA89A;color:#fff;text-decoration:none;font-weight:700;font-size:13px;padding:10px 22px;border-radius:8px;">Pay ₹${formatINR(opts.amount)} with your UPI app</a><div style="font-size:11px;color:#888;margin-top:6px;">Opens your UPI app with the amount and invoice number already filled in (on your phone).</div></div>` : ''}
      ${d.qr_url ? `<img src="${esc(d.qr_url)}" alt="Payment QR" style="width:130px;height:130px;object-fit:contain;margin-top:10px;border:1px solid #eee;border-radius:8px;" />` : ''}
      <div style="font-size:11px;color:#888;margin-top:8px;">After paying, please share the transaction reference (UTR) with your therapist.</div>
    </div>` : '';

  return `
  <!-- HOW TO PAY -->
  <div style="padding:0 28px 16px;">
    <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:8px;">HOW TO PAY</div>
    <div style="border:1px solid #e3e3e3;border-radius:10px;padding:14px 16px;background:#fcfcfc;">${online}${direct}</div>
  </div>`;
};

// ─── HTML TEMPLATE ────────────────────────────────────────────────────────────
// forPDF = true  → no download button (the PDF itself is the download)
// forPDF = false → shows "Download Invoice PDF" button

const buildInvoiceHTML = ({ invoice, client, therapist, forPDF = false }) => {
  const lineItems = Array.isArray(invoice.line_items)
    ? invoice.line_items
    : JSON.parse(invoice.line_items || '[]');

  const clinicName   = therapist.brand_name || 'NEURE INNOVATIONS LLP';
  const supportEmail = therapist.email || 'support@neure.co.in';
  const hasGST       = parseFloat(invoice.tax_percent) > 0 && parseFloat(invoice.tax) > 0;
  const isPaid       = invoice.status === 'paid';

  const TD  = 'padding:10px 14px;border:1px solid #d0d0d0;font-size:13px;color:#222;';
  const TDC = TD + 'text-align:center;';
  const TDR = TD + 'text-align:right;';
  const TH  = 'padding:10px 14px;border:1px solid #d0d0d0;font-size:12px;font-weight:700;background:#f5f5f5;color:#333;text-align:center;';

  const lineRows = lineItems.map((item, i) => `
    <tr>
      <td style="${TDC}">${i + 1}</td>
      <td style="${TD}">${item.description}</td>
      <td style="${TDC}">${item.duration || '—'}</td>
      <td style="${TDR}">₹${formatINR(item.amount != null ? item.amount : item.qty * item.rate)}</td>
    </tr>`).join('');

  const gstRow = hasGST ? `
    <tr>
      <td style="${TDC}"></td>
      <td style="${TD}">GST (${invoice.tax_percent}%)</td>
      <td style="${TDC}">${invoice.tax_percent}%</td>
      <td style="${TDR}">₹${formatINR(invoice.tax)}</td>
    </tr>` : '';

  const totalRow = `
    <tr style="background:#f9f9f9;">
      <td style="${TDC}"></td>
      <td style="${TD}font-weight:700;">Grand total</td>
      <td style="${TDC}"></td>
      <td style="${TDR}font-weight:700;font-size:14px;">₹${formatINR(invoice.total)}</td>
    </tr>`;

  // Header: the Neure logo, centred, on every invoice (clinic name appears in the FROM block and footer).
  // PDF embeds the logo from the local file; email can't use data: URIs so it links to the app's public file.
  const neureLogoSrc = forPDF
    ? NEURE_LOGO_DATA_URI
    : (process.env.PRODESK_PUBLIC_URL || process.env.PRODESK_DASHBOARD_URL
        ? `${String(process.env.PRODESK_PUBLIC_URL || process.env.PRODESK_DASHBOARD_URL).replace(/\/$/, '')}/neure-white-strip-logo.png`
        : '');
  const logoHtml = neureLogoSrc
    ? `<img src="${neureLogoSrc}" alt="Neure" onerror="this.style.display='none'" style="height:72px;width:72px;display:block;margin:0 auto;" />`
    : '';
  const clinicAddress = therapist.clinic_address ? String(therapist.clinic_address).replace(/\n/g, '<br>') : '';

  const downloadBtn = (!forPDF && invoice.invoice_pdf_url) ? `
    <div style="text-align:center;margin:24px 0 8px;">
      <a href="${invoice.invoice_pdf_url}"
         style="display:inline-block;padding:13px 32px;background:#1a1a2e;
                color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">
        &#128196; Download Invoice PDF
      </a>
    </div>` : '';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
</head>
<body style="margin:0;padding:${forPDF ? '0' : '20px 0'};background:${forPDF ? '#ffffff' : '#f4f4f4'};font-family:Arial,sans-serif;">
<div style="max-width:620px;margin:0 auto;background:#ffffff;border:${forPDF ? '0' : '1px solid #ddd'};
            border-radius:${forPDF ? '0' : '10px'};overflow:hidden;">

  <!-- HEADER -->
  <div style="background:#1a1a2e;padding:24px 28px;text-align:center;">
    ${logoHtml}
    <div style="font-size:11px;font-weight:700;letter-spacing:3px;color:#9898b8;text-transform:uppercase;margin-top:8px;">TAX INVOICE</div>
  </div>

  <!-- INVOICE META -->
  <div style="padding:20px 28px;border-bottom:2px solid #1a1a2e;">
    <table style="width:100%;border-collapse:collapse;">
      <tr>
        <td style="vertical-align:top;width:55%;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:4px;">FROM</div>
          <div style="font-size:15px;font-weight:700;color:#1a1a2e;">${clinicName}</div>
          <div style="font-size:12px;color:#666;margin-top:2px;">${supportEmail}</div>
          ${clinicAddress ? `<div style="font-size:12px;color:#666;margin-top:2px;line-height:1.5;">${clinicAddress}</div>` : ''}
        </td>
        <td style="vertical-align:top;text-align:right;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:4px;">INVOICE NO.</div>
          <div style="font-size:15px;font-weight:700;color:#1a1a2e;">${invoice.invoice_number}</div>
          <div style="font-size:12px;color:#666;margin-top:6px;">
            <span style="font-weight:700;">Issue date:</span> ${formatDate(invoice.issue_date)}
          </div>
          ${isPaid
            ? `<div style="font-size:12px;color:#2e9e6b;margin-top:2px;">
            <span style="font-weight:700;">Paid on:</span> ${formatDate(invoice.paid_at || new Date())}
          </div>`
            : (invoice.due_date ? `<div style="font-size:12px;color:#c0603a;margin-top:2px;">
            <span style="font-weight:700;">Due date:</span> ${formatDate(invoice.due_date)}
          </div>` : '')}
        </td>
      </tr>
    </table>
  </div>

  <!-- BILLING TO -->
  <div style="padding:16px 28px;border-bottom:1px solid #eee;background:#fafafa;">
    <table style="width:100%;border-collapse:collapse;"><tr>
      <td style="vertical-align:top;">
        <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:6px;">BILLED TO</div>
        <div style="font-size:14px;font-weight:700;color:#1a1a2e;">${client.first_name} ${client.last_name}</div>
        ${client.phone ? `<div style="font-size:12px;color:#555;margin-top:2px;">${client.phone}</div>` : ''}
        ${client.email ? `<div style="font-size:12px;color:#555;margin-top:2px;">${client.email}</div>` : ''}
      </td>
      ${isPaid ? `<td style="width:120px;vertical-align:middle;text-align:right;">
        <div style="display:inline-block;width:92px;height:92px;box-sizing:border-box;border:4px solid #2e9e6b;border-radius:50%;
                    color:#2e9e6b;text-align:center;transform:rotate(-12deg);padding-top:20px;">
          <div style="font-size:24px;font-weight:800;letter-spacing:2px;line-height:1;">PAID</div>
          <div style="font-size:9px;font-weight:700;margin-top:6px;">${formatDate(invoice.paid_at || new Date())}</div>
        </div>
      </td>` : ''}
    </tr></table>
  </div>

  <!-- LINE ITEMS TABLE -->
  <div style="padding:20px 28px;">
    <table style="width:100%;border-collapse:collapse;border:1px solid #d0d0d0;">
      <thead>
        <tr>
          <th style="${TH}width:50px;">Sr. No</th>
          <th style="${TH}text-align:left;">Description</th>
          <th style="${TH}width:90px;">Duration</th>
          <th style="${TH}width:100px;">Fees</th>
        </tr>
      </thead>
      <tbody>
        ${lineRows}
        ${gstRow}
        ${totalRow}
      </tbody>
    </table>
  </div>

  ${isPaid ? '' : buildPaymentSection(invoice.payment_options)}

  <!-- NOTES -->
  ${invoice.notes ? `
  <div style="padding:0 28px 16px;">
    <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:6px;">NOTES</div>
    <p style="font-size:13px;color:#555;margin:0;font-style:italic;">${invoice.notes}</p>
  </div>` : ''}

  <!-- DOWNLOAD BUTTON (email only) -->
  ${downloadBtn}

  <!-- TERMS & CONDITIONS -->
  <div style="padding:16px 28px;border-top:1px solid #eee;background:#fafafa;">
    <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#888;text-transform:uppercase;margin-bottom:8px;">TERMS AND CONDITIONS</div>
    <div style="font-size:12px;color:#666;line-height:1.7;">${TERMS}</div>
  </div>

  <!-- FOOTER -->
  <div style="background:#1a1a2e;padding:16px 28px;text-align:center;">
    <div style="font-size:12px;color:#9898b8;">${clinicName}</div>
    <div style="font-size:10px;color:#555;margin-top:6px;">
      This is a computer-generated invoice and does not require a signature.
    </div>
  </div>

</div>
</body>
</html>`;
};

// ─── PDF GENERATION ───────────────────────────────────────────────────────────

const generatePDF = async (html) => {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    // Size the PDF page to the invoice itself (620px wide, as tall as the content) — no A4 white space.
    await page.setViewport({ width: 620, height: 800 });
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const contentHeight = await page.evaluate(() =>
      Math.ceil(document.querySelector('body > div').getBoundingClientRect().height)
    );
    const pdf = await page.pdf({
      width: '620px',
      height: `${contentHeight + 1}px`,
      printBackground: true,
      pageRanges: '1',
      margin: { top: '0', bottom: '0', left: '0', right: '0' }
    });
    return pdf;
  } finally {
    if (browser) await browser.close();
  }
};

// ─── S3 UPLOAD ────────────────────────────────────────────────────────────────

const uploadPDFToS3 = async (pdfBuffer, invoiceNumber) => {
  const key = `prodesk/invoices/${invoiceNumber}.pdf`;
  await s3Client.send(new PutObjectCommand({
    Bucket: process.env.AWS_BUCKET_NAME,
    Key: key,
    Body: pdfBuffer,
    ContentType: 'application/pdf',
    ContentDisposition: `attachment; filename="${invoiceNumber}.pdf"`
  }));
  return `https://${process.env.AWS_BUCKET_NAME}.s3.${process.env.AWS_REGION || 'ap-south-1'}.amazonaws.com/${key}`;
};

// ─── SHORT REDIRECT URL ───────────────────────────────────────────────────────
// Builds an internal redirect URL — instant 302, no interstitial, your own domain.
// Route: GET /api/prodesk/i/:invoice_number → redirects to S3 PDF

const getInvoiceShortUrl = (invoiceNumber) => {
  return `https://api.neure.co.in/api/prodesk/i/${invoiceNumber}`;
};

// ─── EMAIL (via Brevo) ────────────────────────────────────────────────────────

const sendInvoiceEmail = async ({ invoice, client, therapist, pdfUrl, paid = false }) => {
  const invoiceWithUrl = { ...invoice, invoice_pdf_url: pdfUrl };
  const htmlContent = buildInvoiceHTML({ invoice: invoiceWithUrl, client, therapist, forPDF: false });
  const clinicName = therapist.brand_name || 'Neure';

  try {
    const response = await axios.post(
      'https://api.brevo.com/v3/smtp/email',
      {
        sender: { name: 'Prodesk Invoice', email: BREVO_SENDER.email },
        to: [{ email: client.email, name: `${client.first_name} ${client.last_name}` }],
        subject: paid
          ? `Payment received — Invoice ${invoice.invoice_number} from ${clinicName} (INR ${formatINR(invoice.total)})`
          : `Invoice ${invoice.invoice_number} from ${clinicName} — INR ${formatINR(invoice.total)}`,
        htmlContent
      },
      {
        headers: {
          'api-key': await getBrevoApiKey(),
          'Content-Type': 'application/json'
        }
      }
    );
    console.log('Invoice email sent via Brevo to', client.email, '| status:', response.status);
  } catch (err) {
    console.error('Brevo invoice email error:', err.response?.data || err.message);
    throw new Error(`Brevo email failed: ${err.response?.data?.message || err.message}`);
  }
};

// ─── WHATSAPP ─────────────────────────────────────────────────────────────────

const sendInvoiceWhatsApp = async ({ invoice, client, therapist, pdfUrl }) => {
  const rawPhone = (client.phone || '').replace(/\D/g, '');
  if (!rawPhone) {
    console.log('No phone number for client — skipping WhatsApp');
    return;
  }
  const to = waNumber(client.country_code, client.phone);
  const dueDate = invoice.due_date
    ? new Date(invoice.due_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'N/A';

  const shortUrl = getInvoiceShortUrl(invoice.invoice_number);

  // "Pay now" button: the template has a URL button ending in {{1}} = the pay-page token
  const pageUrl = invoice.payment_options && invoice.payment_options.page_url;
  const payToken = pageUrl && pageUrl.includes('/pay/') ? pageUrl.split('/pay/')[1] : null;
  const withButton = !!(payToken && invoice.status !== 'paid');

  const clinicName = (therapist && therapist.therapist_name) || (therapist && therapist.brand_name) || 'Neure';
  const meta = { invoice_id: invoice.id, invoice_number: invoice.invoice_number };

  if (withButton) {
    // The pay template is numbered in reading order: name, clinic, invoice no., amount, due date, PDF link.
    const sent = await NotificationService.sendWhatsAppNotification({
      to,
      templateName: MSG91_INVOICE_PAY_TEMPLATE,
      buttonUrlSuffix: payToken,
      variables: [client.first_name, clinicName, invoice.invoice_number, formatINR(invoice.total), dueDate, shortUrl],
      meta,
    });
    if (sent) return;
    console.log('Pay-now invoice template was not sent (not approved yet?) - sending the plain invoice WhatsApp instead');
  }

  // neure_invoice1 order: name, invoice no., amount, due date, PDF link, clinic.
  await NotificationService.sendWhatsAppNotification({
    to,
    templateName: MSG91_INVOICE_TEMPLATE,
    variables: [client.first_name, invoice.invoice_number, formatINR(invoice.total), dueDate, shortUrl, clinicName],
    meta,
  });
};

// ─── MAIN ORCHESTRATOR ────────────────────────────────────────────────────────

const sendCustomInvoice = async ({ invoice, client, therapist }) => {
  // A client may have no email and/or no phone: send on whatever they have, and stop clearly if neither
  const hasEmail = !!(client.email && String(client.email).trim());
  const hasPhone = !!String(client.phone || '').replace(/\D/g, '');
  if (!hasEmail && !hasPhone) {
    throw new Error("this client has no email or phone number saved, so the invoice can't be sent. Add one to the client's profile, or download the PDF and share it yourself");
  }

  const pdfHtml   = buildInvoiceHTML({ invoice, client, therapist, forPDF: true });
  const pdfBuffer = await generatePDF(pdfHtml);
  const pdfUrl    = await uploadPDFToS3(pdfBuffer, invoice.invoice_number);

  if (hasEmail) await sendInvoiceEmail({ invoice, client, therapist, pdfUrl });

  try {
    await sendInvoiceWhatsApp({ invoice, client, therapist, pdfUrl });
  } catch (e) {
    console.log('WhatsApp send failed (non-fatal):', e.message);
  }

  return pdfUrl;
};

// Regenerates the PDF with the PAID stamp, stores it, and emails the paid copy to the client.
// `invoice` must already have status 'paid' and paid_at set. Returns the new pdfUrl.
const sendPaidInvoice = async ({ invoice, client, therapist, notify = true }) => {
  const pdfHtml   = buildInvoiceHTML({ invoice, client, therapist, forPDF: true });
  const pdfBuffer = await generatePDF(pdfHtml);
  const pdfUrl    = await uploadPDFToS3(pdfBuffer, invoice.invoice_number);

  if (notify && client?.email) {
    try {
      await sendInvoiceEmail({ invoice, client, therapist, pdfUrl, paid: true });
    } catch (e) {
      console.log('Paid invoice email failed (non-fatal):', e.message);
    }
  }
  return pdfUrl;
};

module.exports = { sendCustomInvoice, sendPaidInvoice, sendInvoiceWhatsApp, buildInvoiceHTML, generatePDF, uploadPDFToS3, getBrevoApiKey };
