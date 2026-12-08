const { waNumber } = require('../../utils/phone');
const db = require('../../../config/db');
const { applyParentContact } = require('./clientContact');
const RazorpayService = require('./razorpayService');
const PartnerService = require('./razorpayPartnerService');
const InvoicePay = require('./invoicePayService');
const NotificationService = require('../notificationsAndAnnouncements/notificationService');
const InvoiceEmailService = require('./invoiceEmailService');
const { touchClient } = require('./clientActivity');
const planGuard = require('./planGuard');

// ─── FEATURE FLAG ─────────────────────────────────────────────────────────────
// true  → Razorpay creates + sends invoice (payment link included)
// false → Custom PDF generated, uploaded to S3, emailed + WhatsApp'd to client
const RAZORPAY_INVOICE_ENABLED = false;

// Prefix is the therapist's own (Profile → Billing); falls back to INV. Letters, numbers and dashes only.
const sanitizeInvoicePrefix = (raw) => {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').replace(/^-+|-+$/g, '').slice(0, 10);
  return clean || 'INV';
};

const generateInvoiceNumber = (id, prefix) => {
  const year = new Date().getFullYear();
  return `${sanitizeInvoicePrefix(prefix)}-${year}-${String(id).padStart(3, '0')}`;
};

const computeTotals = (lineItems, taxPercent = 18) => {
  const subtotal = lineItems.reduce((s, item) => s + item.qty * item.rate, 0);
  const tax = parseFloat((subtotal * taxPercent / 100).toFixed(2));
  const total = parseFloat((subtotal + tax).toFixed(2));
  return { subtotal: parseFloat(subtotal.toFixed(2)), tax, total };
};

// Write a payment log entry — used by all billing actions
const writePaymentLog = async ({ paymentId, invoiceId, referenceId, status, eventType, source, refundId = null, meta = null }) => {
  try {
    await db.query(
      `INSERT INTO prodesk_payment_log
       (payment_id, invoice_id, reference_id, status, event_type, source, refund_id, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [paymentId, invoiceId || null, referenceId || null, status, eventType, source, refundId, meta ? JSON.stringify(meta) : null]
    );
  } catch (err) {
    console.log('Error in writePaymentLog::>>', err);
  }
};

// ─── GET INVOICE BY ID ────────────────────────────────────────────────────────

const getInvoiceByIdService = async (payload) => {
  try {
    console.log('Payload in getInvoiceByIdService::>>', payload);
    const { therapist_id, invoice_id } = payload;

    const [rows] = await db.query(
      `SELECT pi.*, pc.client_code,
              CONCAT(u.first_name, ' ', u.last_name) AS client_name,
              u.email AS client_email
       FROM prodesk_invoices pi
       LEFT JOIN prodesk_clients pc ON pc.id = pi.client_id
       LEFT JOIN users u ON u.user_id = pc.user_id
       WHERE pi.id = ? AND pi.therapist_id = ?`,
      [invoice_id, therapist_id]
    );

    if (!rows || !rows.length) {
      return { status: false, code: 404, message: 'Invoice not found', data: null };
    }

    const inv = rows[0];
    if (typeof inv.line_items === 'string') {
      try { inv.line_items = JSON.parse(inv.line_items); } catch { inv.line_items = []; }
    }

    return { status: true, code: 200, message: 'Invoice fetched', data: inv };
  } catch (error) {
    console.log('Error in getInvoiceByIdService::>>', error);
    return null;
  }
};

// ─── CREATE INVOICE ───────────────────────────────────────────────────────────

const createInvoiceService = async (payload) => {
  try {
    console.log('Payload in createInvoiceService::>>', payload);
    const { therapist_id, client_id, session_id, due_date, line_items, tax_percent = 18, notes, action = 'draft', notify = true } = payload;

    if (!client_id || !line_items || !line_items.length) {
      return { status: false, code: 400, message: 'client_id and line_items are required', data: null };
    }

    const [clientCheck] = await db.query(
      'SELECT id FROM prodesk_clients WHERE id = ? AND therapist_id = ?',
      [client_id, therapist_id]
    );
    if (!clientCheck || !clientCheck.length) {
      return { status: false, code: 404, message: 'Client not found', data: null };
    }

    // Plan limit: invoices only for the clients the plan allows
    const useGate = await planGuard.checkUseClient(therapist_id, client_id);
    if (!useGate.ok) return useGate.response;

    const enriched = line_items.map(i => ({
      ...i,
      amount: parseFloat((i.qty * i.rate).toFixed(2))
    }));
    const effectiveTaxPercent = (tax_percent === 0 || tax_percent === '0') ? 0 : (tax_percent || 18);
    const { subtotal, tax, total } = computeTotals(enriched, effectiveTaxPercent);
    const issue_date = new Date().toISOString().slice(0, 10);

    const [result] = await db.query(
      `INSERT INTO prodesk_invoices
       (therapist_id, client_id, session_id, issue_date, due_date, line_items,
        subtotal, tax_percent, tax, total, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
      [therapist_id, client_id, session_id || null, issue_date, due_date || null,
       JSON.stringify(enriched), subtotal, tax_percent, tax, total, notes || null]
    );

    const [prefixRows] = await db.query('SELECT invoice_prefix FROM therapist_branding WHERE therapist_id = ?', [therapist_id]);
    touchClient(client_id); // client moves to the top of the Clients list

    const invoiceNumber = generateInvoiceNumber(result.insertId, prefixRows && prefixRows[0] && prefixRows[0].invoice_prefix);
    await db.query('UPDATE prodesk_invoices SET invoice_number = ? WHERE id = ?', [invoiceNumber, result.insertId]);

    if (action === 'send') {
      return sendInvoiceService({ therapist_id, invoice_id: result.insertId, notify });
    }

    return getInvoiceByIdService({ therapist_id, invoice_id: result.insertId });
  } catch (error) {
    console.log('Error in createInvoiceService::>>', error);
    return null;
  }
};

// ─── HELPERS — fetch client and therapist rows ────────────────────────────────

const fetchClientInfo = async (clientId) => {
  const [rows] = await db.query(
    `SELECT u.user_id, u.first_name, u.last_name, u.email, u.phone, u.country_code
     FROM prodesk_clients pc JOIN users u ON u.user_id = pc.user_id WHERE pc.id = ?`,
    [clientId]
  );
  return rows && rows.length ? applyParentContact(clientId, rows[0]) : null;
};

const fetchTherapistInfo = async (therapistId) => {
  const [rows] = await db.query(
    `SELECT u.email, CONCAT_WS(' ', u.first_name, u.last_name) AS therapist_name, COALESCE(tb.brand_name, 'NEURE INNOVATIONS LLP') AS brand_name, tb.clinic_address, tb.logo_url
     FROM therapists t
     JOIN users u ON u.user_id = t.user_id
     LEFT JOIN therapist_branding tb ON tb.therapist_id = t.id
     WHERE t.id = ?`,
    [therapistId]
  );
  return rows && rows.length ? rows[0] : { brand_name: 'NEURE INNOVATIONS LLP', email: 'support@neure.co.in' };
};

// ─── PAID INVOICE FINALISE ────────────────────────────────────────────────────
// Called whenever an invoice becomes paid (manual / prepaid / webhook): rebuilds the PDF
// with the PAID stamp, saves it as the invoice's PDF, and emails the paid copy to the client.
// Never throws — a PDF/email problem must not undo a recorded payment.

// Whatever else hangs on an invoice (a service booking) reacts once it is paid. Never blocks the payment itself.
const onInvoicePaid = async (invoice_id) => {
  try {
    await require('./servicePurchaseService').activateForInvoice(invoice_id);   // lazy: servicePurchaseService uses this file
  } catch (e) {
    console.log('onInvoicePaid failed (non-fatal)::>>', e.message);
  }
};

const finalizePaidInvoice = async (invoice_id) => {
  try {
    if (RAZORPAY_INVOICE_ENABLED) return;
    const [rows] = await db.query('SELECT therapist_id FROM prodesk_invoices WHERE id = ?', [invoice_id]);
    if (!rows || !rows.length) return;
    const therapist_id = rows[0].therapist_id;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return;
    const client = await fetchClientInfo(inv.data.client_id);
    const therapist = await fetchTherapistInfo(therapist_id);

    const pdfUrl = await InvoiceEmailService.sendPaidInvoice({ invoice: inv.data, client, therapist });
    await db.query('UPDATE prodesk_invoices SET invoice_pdf_url = ? WHERE id = ?', [pdfUrl, invoice_id]);
  } catch (e) {
    console.log('finalizePaidInvoice failed (non-fatal)::>>', e.message);
  }
};


// ─── PAYMENT OPTIONS (pay-online link + direct details shown on the invoice) ──
// Online: a Razorpay payment link created on the therapist's own connected account (money settles to them).
// Direct: UPI / QR / bank details the therapist saved on Payment integration.
// Never throws — a Razorpay hiccup must not stop the invoice from being sent.

const isPaymentLinkId = (id) => typeof id === 'string' && id.startsWith('plink_');

const buildPaymentOptions = async ({ therapist_id, invoice, client }) => {
  // For a booked service only the service's own method is offered (one way to pay). Other invoices offer both.
  const method = await InvoicePay.methodForInvoice(invoice.id).catch(() => null);
  const options = { method, pay_url: null, direct: null, page_url: null, upi_link: null, amount: invoice.total, invoice_number: invoice.invoice_number };

  try {
    const [conn] = await db.query(
      "SELECT 1 FROM therapist_razorpay_accounts WHERE therapist_id = ? AND status = 'active'", [therapist_id]
    );
    if (method !== 'direct' && conn && conn.length) options.pay_url = await InvoicePay.payUrl(invoice.id);   // our pay page (Razorpay Checkout)
  } catch (e) {
    console.log('Pay page link failed (invoice still sent)::>>', e.message);
  }

  try {
    const [rows] = await db.query(
      'SELECT upi_id, qr_url, account_holder, account_number, ifsc_code, bank_name FROM therapist_bank_accounts WHERE therapist_id = ? AND direct_pay_enabled = 1',
      [therapist_id]
    );
    const b = rows && rows[0];
    if (method !== 'razorpay' && b && (b.upi_id || b.qr_url || b.account_number)) options.direct = b;
    if (options.direct && options.direct.upi_id) options.upi_link = await InvoicePay.upiLinkUrl(invoice.id).catch(() => null);
  } catch (e) {
    console.log('Direct payment details lookup failed::>>', e.message);
  }

  // The pay page is the one link behind every "Pay now" button (email, WhatsApp). For direct payment it opens the prefilled UPI payment.
  try {
    if (options.pay_url || options.direct) options.page_url = options.pay_url || await InvoicePay.payUrl(invoice.id);
  } catch (e) { console.log('Pay page link failed::>>', e.message); }

  return options;
};


// Marks an invoice paid from a confirmed Razorpay payment (webhook or pay-page verify). Idempotent.
const markInvoicePaidByRazorpay = async ({ invoiceId, paymentId, accountId, meta }) => {
  const [[inv]] = await db.query('SELECT status FROM prodesk_invoices WHERE id = ?', [invoiceId]);
  if (!inv) return { updated: false, reason: 'not_found' };
  if (inv.status === 'paid') return { updated: false, reason: 'already_paid' };

  await db.query("UPDATE prodesk_invoices SET status = 'paid', paid_at = NOW() WHERE id = ?", [invoiceId]);

  const [payRows] = await db.query(
    'SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1', [invoiceId]
  );
  if (payRows && payRows.length) {
    await db.query(
      `UPDATE prodesk_payment
       SET provider = 'razorpay', method = 'razorpay', payment_mode = 'razorpay', status = 'captured',
           razorpay_ref_id = ?, merchant_account_id = ?, meta = ?
       WHERE id = ?`,
      [paymentId || null, accountId || null, meta ? JSON.stringify(meta) : null, payRows[0].id]
    );
    await writePaymentLog({
      paymentId: payRows[0].id, invoiceId, referenceId: paymentId,
      status: 'captured', eventType: 'payment.captured', source: meta ? 'webhook' : 'client', meta,
    });
  }
  await onInvoicePaid(invoiceId);
  finalizePaidInvoice(invoiceId);                                // PAID stamp + email, non-blocking
  return { updated: true };
};

// ─── PARTNER WEBHOOK: payment / refund events for therapist-connected accounts ─

const handlePartnerPaymentEvent = async ({ event, accountId }) => {
  const type = event.event;
  const payload = event.payload || {};

  if (type === 'payment_link.paid') {
    const link = payload.payment_link?.entity;
    const invoiceId = parseInt(link?.notes?.prodesk_invoice_id, 10);
    if (!invoiceId) return;
    await markInvoicePaidByRazorpay({ invoiceId, paymentId: payload.payment?.entity?.id, accountId, meta: event });
    PartnerService.markActiveFromPayment(accountId);   // a payment went through: the account is active
    return;
  }

  // Checkout payments on our pay page: matched through the order we stored on the invoice's payment row
  if (type === 'payment.captured' || type === 'order.paid') {
    const pay = payload.payment?.entity;
    const orderId = pay?.order_id || payload.order?.entity?.id;
    if (!orderId) return;
    const [rows] = await db.query('SELECT invoice_id FROM prodesk_payment WHERE razorpay_order_id = ? AND invoice_id IS NOT NULL LIMIT 1', [orderId]);
    if (!rows || !rows.length) return;
    await markInvoicePaidByRazorpay({ invoiceId: rows[0].invoice_id, paymentId: pay?.id, accountId, meta: event });
    PartnerService.markActiveFromPayment(accountId);   // a payment went through: the account is active
    return;
  }

  if (type === 'payment_link.expired' || type === 'payment_link.cancelled') {
    const invoiceId = parseInt(payload.payment_link?.entity?.notes?.prodesk_invoice_id, 10);
    if (!invoiceId) return;
    await db.query(
      "UPDATE prodesk_invoices SET razorpay_invoice_id = NULL, razorpay_short_url = NULL WHERE id = ? AND status <> 'paid'", [invoiceId]
    );
    return;
  }

  if (type === 'payment.failed') {
    const pay = payload.payment?.entity;
    if (!pay?.id) return;
    const [payRows] = await db.query(
      'SELECT id, invoice_id FROM prodesk_payment WHERE razorpay_order_id = ? ORDER BY created_at DESC LIMIT 1', [pay.order_id || '']
    );
    if (payRows && payRows.length) {
      await writePaymentLog({
        paymentId: payRows[0].id, invoiceId: payRows[0].invoice_id, referenceId: pay.id,
        status: 'failed', eventType: 'payment.failed', source: 'webhook',
        meta: { code: pay.error_code, description: pay.error_description, reason: pay.error_reason, step: pay.error_step, method: pay.method },
      });
    }
    return;
  }

  if (type === 'refund.created' || type === 'refund.processed' || type === 'refund.failed') {
    const refund = payload.refund?.entity;
    if (!refund?.payment_id) return;
    const [payRows] = await db.query(
      'SELECT id, invoice_id FROM prodesk_payment WHERE razorpay_ref_id = ? LIMIT 1', [refund.payment_id]
    );
    if (!payRows || !payRows.length) return;
    const status = type === 'refund.processed' ? 'refunded' : type === 'refund.failed' ? 'refund_failed' : 'refund_initiated';
    await db.query('UPDATE prodesk_payment SET status = ?, razorpay_refund_id = ? WHERE id = ?', [status, refund.id, payRows[0].id]);
    if (status === 'refunded') {
      await db.query(
        "UPDATE prodesk_invoices SET status = 'refunded', razorpay_refund_id = ?, refunded_at = NOW() WHERE id = ?",
        [refund.id, payRows[0].invoice_id]
      );
    }
    await writePaymentLog({
      paymentId: payRows[0].id, invoiceId: payRows[0].invoice_id, referenceId: refund.payment_id, refundId: refund.id,
      status, eventType: type, source: 'webhook', meta: event,
    });
  }
};

// ─── SEND INVOICE ─────────────────────────────────────────────────────────────

const sendInvoiceService = async (payload) => {
  try {
    console.log('Payload in sendInvoiceService::>>', payload);
    const { therapist_id, invoice_id, notify = true } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;
    const invoice = inv.data;

    if (!['draft', 'overdue'].includes(invoice.status)) {
      return { status: false, code: 409, message: 'Only draft invoices can be sent', data: null };
    }

    // Plan limit: sending is new work, so it follows the same rule (opening, downloading and marking paid do not)
    const useGate = await planGuard.checkUseClient(therapist_id, invoice.client_id);
    if (!useGate.ok) return useGate.response;

    const client = await fetchClientInfo(invoice.client_id);
    if (!client) return { status: false, code: 404, message: 'Client not found', data: null };

    // ── PATH A: Custom invoice (PDF → S3 → Email + WhatsApp) ─────────────────
    if (!RAZORPAY_INVOICE_ENABLED) {
      const therapist = await fetchTherapistInfo(therapist_id);

      let pdfUrl = null;
      try {
        invoice.payment_options = await buildPaymentOptions({ therapist_id, invoice, client });
        // notify:false = the client is already on the pay page (or is told another way): open the invoice for payment without emailing it
        if (notify) pdfUrl = await InvoiceEmailService.sendCustomInvoice({ invoice, client, therapist });
      } catch (e) {
        console.log('Custom invoice send error::>>', e.message);
        return { status: false, code: 502, message: `Invoice delivery failed: ${e.message}`, data: null };
      }

      await db.query(
        `UPDATE prodesk_invoices
         SET status = 'sent', invoice_pdf_url = ?, last_sent_at = NOW()
         WHERE id = ?`,
        [pdfUrl, invoice_id]
      );

      const [payResult] = await db.query(
        `INSERT INTO prodesk_payment
         (user_id, therapist_id, invoice_id, payment_type, provider, amount, currency, status, method)
         VALUES (?, ?, ?, 'invoice', 'offline', ?, 'INR', 'created', 'offline')`,
        [client.user_id, therapist_id, invoice_id, invoice.total]
      );

      await writePaymentLog({
        paymentId: payResult.insertId,
        invoiceId: invoice_id,
        status: 'created',
        eventType: 'invoice.sent',
        source: 'therapist'
      });

      return getInvoiceByIdService({ therapist_id, invoice_id });
    }

    // ── PATH B: Razorpay invoice ──────────────────────────────────────────────
    let razorpayId = null;
    let shortUrl = null;

    try {
      const rzInv = await RazorpayService.createInvoice({
        customer: {
          name: `${client.first_name} ${client.last_name}`,
          email: client.email,
          contact: waNumber(client.country_code, client.phone) || undefined
        },
        lineItems: invoice.line_items,
        taxAmount: invoice.tax,
        totalAmount: invoice.total,
        dueBy: invoice.due_date,
        receipt: invoice.invoice_number,
        notes: { prodesk_invoice_id: String(invoice.id), therapist_id: String(therapist_id) }
      });
      razorpayId = rzInv.id;
      shortUrl = rzInv.short_url;
    } catch (e) {
      console.log('Razorpay invoice creation error::>>', e.message);
      return { status: false, code: 502, message: `Razorpay error: ${e.message}`, data: null };
    }

    await db.query(
      `UPDATE prodesk_invoices
       SET status = 'sent', razorpay_invoice_id = ?, razorpay_short_url = ?, last_sent_at = NOW()
       WHERE id = ?`,
      [razorpayId, shortUrl, invoice_id]
    );

    const [payResult] = await db.query(
      `INSERT INTO prodesk_payment
       (user_id, therapist_id, invoice_id, payment_type, provider, amount, currency, status, method)
       VALUES (?, ?, ?, 'invoice', 'razorpay', ?, 'INR', 'created', 'razorpay')`,
      [client.user_id, therapist_id, invoice_id, invoice.total]
    );

    await writePaymentLog({
      paymentId: payResult.insertId,
      invoiceId: invoice_id,
      status: 'created',
      eventType: 'invoice.sent',
      source: 'therapist'
    });

    return getInvoiceByIdService({ therapist_id, invoice_id });
  } catch (error) {
    console.log('Error in sendInvoiceService::>>', error);
    return null;
  }
};

// ─── RESEND INVOICE (notify client again) ────────────────────────────────────

const resendInvoiceService = async (payload) => {
  try {
    console.log('Payload in resendInvoiceService::>>', payload);
    const { therapist_id, invoice_id, channel = 'email' } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;
    const invoice = inv.data;

    if (!['sent', 'payment_initiated', 'overdue'].includes(invoice.status)) {
      return { status: false, code: 409, message: 'Invoice must be in sent/overdue state to resend', data: null };
    }

    // 10-minute cooldown regardless of path
    if (invoice.last_sent_at) {
      const cooldownMs = 10 * 60 * 1000;
      const lastSent = new Date(invoice.last_sent_at).getTime();
      if (Date.now() - lastSent < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - (Date.now() - lastSent)) / 1000);
        return { status: false, code: 429, message: `Please wait ${waitSec}s before resending`, data: null };
      }
    }

    const [payRow] = await db.query(
      'SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1',
      [invoice_id]
    );

    // ── PATH A: Custom invoice resend (re-generate PDF + re-send email/WhatsApp) ─
    if (!RAZORPAY_INVOICE_ENABLED) {
      const client = await fetchClientInfo(invoice.client_id);
      if (!client) return { status: false, code: 404, message: 'Client not found', data: null };
      const therapist = await fetchTherapistInfo(therapist_id);

      let pdfUrl = invoice.invoice_pdf_url;
      try {
        invoice.payment_options = await buildPaymentOptions({ therapist_id, invoice, client });
        pdfUrl = await InvoiceEmailService.sendCustomInvoice({ invoice, client, therapist });
      } catch (e) {
        console.log('Custom invoice resend error::>>', e.message);
        return { status: false, code: 502, message: `Resend failed: ${e.message}`, data: null };
      }

      await db.query(
        'UPDATE prodesk_invoices SET last_sent_at = NOW(), invoice_pdf_url = ? WHERE id = ?',
        [pdfUrl, invoice_id]
      );

      if (payRow && payRow.length) {
        await writePaymentLog({
          paymentId: payRow[0].id,
          invoiceId: invoice_id,
          status: invoice.status,
          eventType: 'invoice.resent',
          source: 'therapist',
          meta: { channel }
        });
      }

      return { status: true, code: 200, message: 'Invoice resent successfully', data: { channel } };
    }

    // ── PATH B: Razorpay resend ───────────────────────────────────────────────
    if (!invoice.razorpay_invoice_id) {
      return { status: false, code: 409, message: 'No Razorpay invoice linked. Send the invoice first.', data: null };
    }

    try {
      await RazorpayService.notifyInvoice({ razorpayInvoiceId: invoice.razorpay_invoice_id, channel });
    } catch (e) {
      console.log('Razorpay notify error::>>', e.message);
      return { status: false, code: 502, message: `Razorpay error: ${e.message}`, data: null };
    }

    await db.query('UPDATE prodesk_invoices SET last_sent_at = NOW() WHERE id = ?', [invoice_id]);

    if (payRow && payRow.length) {
      await writePaymentLog({
        paymentId: payRow[0].id,
        invoiceId: invoice_id,
        status: invoice.status,
        eventType: 'invoice.resent',
        source: 'therapist',
        meta: { channel }
      });
    }

    return { status: true, code: 200, message: 'Invoice resent successfully', data: { channel } };
  } catch (error) {
    console.log('Error in resendInvoiceService::>>', error);
    return null;
  }
};

// ─── GET INVOICE PAYMENT LINK ─────────────────────────────────────────────────

const getInvoicePaymentLinkService = async (payload) => {
  try {
    console.log('Payload in getInvoicePaymentLinkService::>>', payload);
    const { therapist_id, invoice_id } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;

    if (!inv.data.razorpay_short_url) {
      return { status: false, code: 404, message: 'Payment link not available. Send the invoice first.', data: null };
    }

    return {
      status: true, code: 200, message: 'Payment link fetched',
      data: { payment_link: inv.data.razorpay_short_url, invoice_number: inv.data.invoice_number }
    };
  } catch (error) {
    console.log('Error in getInvoicePaymentLinkService::>>', error);
    return null;
  }
};

// ─── GET INVOICES (list) ──────────────────────────────────────────────────────

const getInvoicesService = async (payload) => {
  try {
    console.log('Payload in getInvoicesService::>>', payload);
    const { therapist_id, status, client_id, from, to, page = 1, limit = 20 } = payload;

    const offset = (page - 1) * limit;
    const conds = ['pi.therapist_id = ?'];
    const vals = [therapist_id];

    if (status) { conds.push('pi.status = ?'); vals.push(status); }
    if (client_id) { conds.push('pi.client_id = ?'); vals.push(client_id); }
    if (from) { conds.push('pi.issue_date >= ?'); vals.push(from); }
    if (to) { conds.push('pi.issue_date <= ?'); vals.push(to); }

    const where = conds.join(' AND ');
    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM prodesk_invoices pi WHERE ${where}`,
      vals
    );

    const [rows] = await db.query(
      `SELECT pi.*, pc.client_code, CONCAT(u.first_name, ' ', u.last_name) AS client_name
       FROM prodesk_invoices pi
       LEFT JOIN prodesk_clients pc ON pc.id = pi.client_id
       LEFT JOIN users u ON u.user_id = pc.user_id
       WHERE ${where} ORDER BY pi.created_at DESC LIMIT ? OFFSET ?`,
      [...vals, limit, offset]
    );

    return {
      status: true, code: 200, message: 'Invoices fetched',
      data: rows || [],
      pagination: { total, current_page: page, per_page: limit, total_pages: Math.ceil(total / limit) }
    };
  } catch (error) {
    console.log('Error in getInvoicesService::>>', error);
    return null;
  }
};

// ─── CANCEL INVOICE ───────────────────────────────────────────────────────────

const cancelInvoiceService = async (payload) => {
  try {
    console.log('Payload in cancelInvoiceService::>>', payload);
    const { therapist_id, invoice_id } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;
    if (inv.data.status === 'paid') {
      return { status: false, code: 409, message: 'Cannot cancel a paid invoice', data: null };
    }

    if (inv.data.razorpay_invoice_id) {
      try {
        if (isPaymentLinkId(inv.data.razorpay_invoice_id)) await PartnerService.cancelPaymentLinkForTherapist(therapist_id, inv.data.razorpay_invoice_id);
        else await RazorpayService.cancelInvoice(inv.data.razorpay_invoice_id);
      } catch (e) {
        console.log('Razorpay cancel error::>>', e.message);
      }
    }

    await db.query("UPDATE prodesk_invoices SET status = 'cancelled' WHERE id = ?", [invoice_id]);

    const [payRow] = await db.query(
      'SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1',
      [invoice_id]
    );
    if (payRow && payRow.length) {
      await writePaymentLog({
        paymentId: payRow[0].id,
        invoiceId: invoice_id,
        status: 'cancelled',
        eventType: 'invoice.cancelled',
        source: 'therapist'
      });
    }

    return getInvoiceByIdService({ therapist_id, invoice_id });
  } catch (error) {
    console.log('Error in cancelInvoiceService::>>', error);
    return null;
  }
};

// ─── MARK INVOICE PAID (offline) ─────────────────────────────────────────────

const markInvoicePaidService = async (payload) => {
  try {
    console.log('Payload in markInvoicePaidService::>>', payload);
    const { therapist_id, invoice_id, method, paid_at, reference } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;
    if (inv.data.status === 'paid') {
      return { status: false, code: 409, message: 'Invoice already paid', data: null };
    }

    const paidDate = paid_at || new Date().toISOString();
    await db.query("UPDATE prodesk_invoices SET status = 'paid', paid_at = ? WHERE id = ?", [paidDate, invoice_id]);

    const [client] = await db.query('SELECT user_id FROM prodesk_clients WHERE id = ?', [inv.data.client_id]);
    const [payResult] = await db.query(
      `INSERT INTO prodesk_payment
       (user_id, therapist_id, invoice_id, payment_type, provider, amount, currency, status, method, payment_mode, payer_reference)
       VALUES (?, ?, ?, 'invoice', 'offline', ?, 'INR', 'captured', 'offline', ?, ?)`,
      [client[0]?.user_id, therapist_id, invoice_id, inv.data.total, method || null, reference ? String(reference).slice(0, 100) : null]
    );

    await writePaymentLog({
      paymentId: payResult.insertId,
      invoiceId: invoice_id,
      status: 'captured',
      eventType: 'manual.marked_paid',
      source: 'therapist',
      meta: { method: method || 'offline', paid_at: paidDate, reference: reference || null }
    });

    await onInvoicePaid(invoice_id);
    await finalizePaidInvoice(invoice_id);

    return getInvoiceByIdService({ therapist_id, invoice_id });
  } catch (error) {
    console.log('Error in markInvoicePaidService::>>', error);
    return null;
  }
};

// ─── INITIATE REFUND ─────────────────────────────────────────────────────────

const initiateRefundService = async (payload) => {
  try {
    console.log('Payload in initiateRefundService::>>', payload);
    const { therapist_id, invoice_id, amount, notify = true } = payload;

    const inv = await getInvoiceByIdService({ therapist_id, invoice_id });
    if (!inv || !inv.status) return inv;
    if (inv.data.status !== 'paid') {
      return { status: false, code: 409, message: 'Only paid invoices can be refunded', data: null };
    }

    // Find the captured Razorpay payment record for this invoice
    const [payRows] = await db.query(
      "SELECT * FROM prodesk_payment WHERE invoice_id = ? AND status = 'captured' AND method = 'razorpay' ORDER BY created_at DESC LIMIT 1",
      [invoice_id]
    );

    if (!payRows || !payRows.length || !payRows[0].razorpay_ref_id) {
      return { status: false, code: 409, message: 'No captured Razorpay payment found for this invoice', data: null };
    }

    const payment = payRows[0];
    let refundData;

    try {
      const refundNotes = { prodesk_invoice_id: String(invoice_id), therapist_id: String(therapist_id) };
      // Payments taken on the therapist's own Razorpay account are refunded from that account
      refundData = payment.merchant_account_id
        ? await PartnerService.refundPaymentForTherapist(therapist_id, payment.razorpay_ref_id, { amount, notes: refundNotes })
        : await RazorpayService.createRefund({ razorpayPaymentId: payment.razorpay_ref_id, amount, notes: refundNotes });
    } catch (e) {
      console.log('Razorpay refund error::>>', e.message);
      return { status: false, code: 502, message: `Razorpay error: ${e.message}`, data: null };
    }

    await db.query(
      "UPDATE prodesk_payment SET status = 'refund_initiated', razorpay_refund_id = ? WHERE id = ?",
      [refundData.id, payment.id]
    );

    await writePaymentLog({
      paymentId: payment.id,
      invoiceId: invoice_id,
      referenceId: payment.razorpay_ref_id,
      refundId: refundData.id,
      status: 'refund_initiated',
      eventType: 'refund.initiated',
      source: 'therapist',
      meta: refundData
    });

    if (notify) require('./refundNotifyService').notifyRefund({ invoice_id, amount: refundData.amount / 100, stage: 'started', refund_id: refundData.id });   // background: the client is told
    return {
      status: true, code: 200, message: 'Refund initiated successfully',
      data: { refund_id: refundData.id, amount: refundData.amount / 100, status: refundData.status }
    };
  } catch (error) {
    console.log('Error in initiateRefundService::>>', error);
    return null;
  }
};

// ─── GET PAYMENT LOGS ─────────────────────────────────────────────────────────

const getPaymentLogsService = async (payload) => {
  try {
    console.log('Payload in getPaymentLogsService::>>', payload);
    const { therapist_id, invoice_id, payment_id, page = 1, limit = 50 } = payload;

    // Verify the invoice belongs to this therapist if invoice_id given
    if (invoice_id) {
      const [check] = await db.query(
        'SELECT id FROM prodesk_invoices WHERE id = ? AND therapist_id = ?',
        [invoice_id, therapist_id]
      );
      if (!check || !check.length) {
        return { status: false, code: 404, message: 'Invoice not found', data: null };
      }
    }

    const offset = (page - 1) * limit;
    const conds = [];
    const vals = [];

    if (invoice_id) { conds.push('ppl.invoice_id = ?'); vals.push(invoice_id); }
    if (payment_id) { conds.push('ppl.payment_id = ?'); vals.push(payment_id); }

    if (!conds.length) {
      return { status: false, code: 400, message: 'invoice_id or payment_id required', data: null };
    }

    const where = conds.join(' AND ');

    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM prodesk_payment_log ppl WHERE ${where}`,
      vals
    );

    const [rows] = await db.query(
      `SELECT ppl.* FROM prodesk_payment_log ppl
       WHERE ${where}
       ORDER BY ppl.created_at ASC LIMIT ? OFFSET ?`,
      [...vals, limit, offset]
    );

    return {
      status: true, code: 200, message: 'Payment logs fetched',
      data: rows || [],
      pagination: { total, current_page: page, per_page: limit, total_pages: Math.ceil(total / limit) }
    };
  } catch (error) {
    console.log('Error in getPaymentLogsService::>>', error);
    return null;
  }
};

// ─── BILLING SUMMARY ─────────────────────────────────────────────────────────

const getBillingSummaryService = async (payload) => {
  try {
    console.log('Payload in getBillingSummaryService::>>', payload);
    const { therapist_id } = payload;

    const [[totalBilled]] = await db.query(
      `SELECT COALESCE(SUM(total), 0) AS total_billed FROM prodesk_invoices
       WHERE therapist_id = ? AND status != 'draft'`,
      [therapist_id]
    );

    const [[outstanding]] = await db.query(
      `SELECT COALESCE(SUM(total), 0) AS outstanding FROM prodesk_invoices
       WHERE therapist_id = ? AND status IN ('sent','payment_initiated','overdue')`,
      [therapist_id]
    );

    const [[paidMonth]] = await db.query(
      `SELECT COALESCE(SUM(total), 0) AS paid_this_month FROM prodesk_invoices
       WHERE therapist_id = ? AND status = 'paid'
       AND MONTH(paid_at) = MONTH(NOW()) AND YEAR(paid_at) = YEAR(NOW())`,
      [therapist_id]
    );

    const [[overdueData]] = await db.query(
      "SELECT COUNT(*) AS overdue_count FROM prodesk_invoices WHERE therapist_id = ? AND status = 'overdue'",
      [therapist_id]
    );

    const [[refundedData]] = await db.query(
      "SELECT COALESCE(SUM(total), 0) AS total_refunded FROM prodesk_invoices WHERE therapist_id = ? AND status = 'refunded'",
      [therapist_id]
    );

    return {
      status: true, code: 200, message: 'Billing summary fetched',
      data: {
        total_billed: totalBilled.total_billed,
        outstanding: outstanding.outstanding,
        paid_this_month: paidMonth.paid_this_month,
        overdue_count: overdueData.overdue_count,
        total_refunded: refundedData.total_refunded,
        currency: 'INR'
      }
    };
  } catch (error) {
    console.log('Error in getBillingSummaryService::>>', error);
    return null;
  }
};

// ─── GET PAYMENTS ─────────────────────────────────────────────────────────────

const getPaymentsService = async (payload) => {
  try {
    console.log('Payload in getPaymentsService::>>', payload);
    const { therapist_id, page = 1, limit = 20 } = payload;

    const offset = (page - 1) * limit;
    const [[{ total }]] = await db.query(
      'SELECT COUNT(*) AS total FROM prodesk_payment WHERE therapist_id = ?',
      [therapist_id]
    );

    const [rows] = await db.query(
      `SELECT pp.*, CONCAT(u.first_name, ' ', u.last_name) AS client_name
       FROM prodesk_payment pp
       JOIN users u ON u.user_id = pp.user_id
       WHERE pp.therapist_id = ?
       ORDER BY pp.created_at DESC LIMIT ? OFFSET ?`,
      [therapist_id, limit, offset]
    );

    return {
      status: true, code: 200, message: 'Payments fetched',
      data: rows || [],
      pagination: { total, current_page: page, per_page: limit, total_pages: Math.ceil(total / limit) }
    };
  } catch (error) {
    console.log('Error in getPaymentsService::>>', error);
    return null;
  }
};

// ─── FLAG OVERDUE INVOICES (called by cron) ───────────────────────────────────

const flagOverdueInvoicesService = async () => {
  try {
    console.log('Running flagOverdueInvoicesService...');

    const [invoices] = await db.query(
      `SELECT id, therapist_id FROM prodesk_invoices
       WHERE due_date < CURDATE() AND status IN ('sent', 'payment_initiated')`
    );

    if (!invoices || !invoices.length) {
      console.log('No invoices to flag as overdue');
      return;
    }

    const ids = invoices.map(i => i.id);
    await db.query(
      `UPDATE prodesk_invoices SET status = 'overdue' WHERE id IN (?)`,
      [ids]
    );

    for (const inv of invoices) {
      const [payRow] = await db.query(
        'SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1',
        [inv.id]
      );
      if (payRow && payRow.length) {
        await writePaymentLog({
          paymentId: payRow[0].id,
          invoiceId: inv.id,
          status: 'overdue',
          eventType: 'overdue.flagged',
          source: 'system'
        });
      }
    }

    console.log(`Flagged ${ids.length} invoices as overdue`);
  } catch (error) {
    console.log('Error in flagOverdueInvoicesService::>>', error);
  }
};

// ─── RAZORPAY WEBHOOK HANDLER ─────────────────────────────────────────────────

const handleRazorpayWebhookService = async (payload) => {
  try {
    console.log('Payload in handleRazorpayWebhookService::>>', JSON.stringify(payload).slice(0, 300));
    const { rawBody, signature, event } = payload;

    const valid = await RazorpayService.verifyWebhookSignature(rawBody, signature);
    if (!valid) {
      return { status: false, code: 401, message: 'Invalid webhook signature', data: null };
    }

    const eventType = event?.event;
    const eventPayload = event?.payload || {};

    // Helper to safely extract notes.prodesk_invoice_id from any entity
    const extractInvoiceId = (entity) => {
      const raw = entity?.notes?.prodesk_invoice_id;
      return raw ? parseInt(raw, 10) : null;
    };

    // ── invoice.paid ─────────────────────────────────────────────────────────
    if (eventType === 'invoice.paid') {
      const entity = eventPayload?.invoice?.entity;
      const invoiceId = extractInvoiceId(entity);
      if (!invoiceId) return { status: true, code: 200, message: 'Ignored: no prodesk_invoice_id', data: null };

      const [prevInv] = await db.query("SELECT status FROM prodesk_invoices WHERE id = ?", [invoiceId]);
      const wasPaid = prevInv && prevInv.length && prevInv[0].status === 'paid';
      await db.query(
        "UPDATE prodesk_invoices SET status = 'paid', paid_at = NOW() WHERE id = ?",
        [invoiceId]
      );
      if (!wasPaid) finalizePaidInvoice(invoiceId);

      const paymentEntity = eventPayload?.payment?.entity;
      const [payRows] = await db.query(
        "SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
        [invoiceId]
      );
      if (payRows && payRows.length) {
        await db.query(
          "UPDATE prodesk_payment SET status = 'captured', razorpay_ref_id = ? WHERE id = ?",
          [paymentEntity?.id || null, payRows[0].id]
        );
        await writePaymentLog({
          paymentId: payRows[0].id,
          invoiceId,
          referenceId: paymentEntity?.id,
          status: 'captured',
          eventType: 'payment.captured',
          source: 'webhook',
          meta: event
        });
      }
    }

    // ── invoice.partially_paid ────────────────────────────────────────────────
    else if (eventType === 'invoice.partially_paid') {
      const entity = eventPayload?.invoice?.entity;
      const invoiceId = extractInvoiceId(entity);
      if (!invoiceId) return { status: true, code: 200, message: 'Ignored: no prodesk_invoice_id', data: null };

      await db.query(
        "UPDATE prodesk_invoices SET status = 'payment_initiated' WHERE id = ?",
        [invoiceId]
      );

      const [payRows] = await db.query(
        "SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
        [invoiceId]
      );
      if (payRows && payRows.length) {
        await writePaymentLog({
          paymentId: payRows[0].id,
          invoiceId,
          status: 'attempted',
          eventType: 'payment.attempted',
          source: 'webhook',
          meta: event
        });
      }
    }

    // ── invoice.expired ───────────────────────────────────────────────────────
    else if (eventType === 'invoice.expired') {
      const entity = eventPayload?.invoice?.entity;
      const invoiceId = extractInvoiceId(entity);
      if (!invoiceId) return { status: true, code: 200, message: 'Ignored: no prodesk_invoice_id', data: null };

      await db.query(
        "UPDATE prodesk_invoices SET status = 'overdue' WHERE id = ? AND status NOT IN ('paid','cancelled')",
        [invoiceId]
      );

      const [payRows] = await db.query(
        "SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
        [invoiceId]
      );
      if (payRows && payRows.length) {
        await writePaymentLog({
          paymentId: payRows[0].id,
          invoiceId,
          status: 'overdue',
          eventType: 'invoice.expired',
          source: 'webhook',
          meta: event
        });
      }
    }

    // ── invoice.cancelled (from Razorpay side) ────────────────────────────────
    else if (eventType === 'invoice.cancelled') {
      const entity = eventPayload?.invoice?.entity;
      const invoiceId = extractInvoiceId(entity);
      if (!invoiceId) return { status: true, code: 200, message: 'Ignored: no prodesk_invoice_id', data: null };

      await db.query(
        "UPDATE prodesk_invoices SET status = 'cancelled' WHERE id = ? AND status NOT IN ('paid')",
        [invoiceId]
      );

      const [payRows] = await db.query(
        "SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
        [invoiceId]
      );
      if (payRows && payRows.length) {
        await writePaymentLog({
          paymentId: payRows[0].id,
          invoiceId,
          status: 'cancelled',
          eventType: 'invoice.cancelled',
          source: 'webhook',
          meta: event
        });
      }
    }

    // ── payment.failed ────────────────────────────────────────────────────────
    else if (eventType === 'payment.failed') {
      const paymentEntity = eventPayload?.payment?.entity;
      const invoiceId = extractInvoiceId(paymentEntity);

      if (invoiceId) {
        const [payRows] = await db.query(
          "SELECT id, therapist_id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
          [invoiceId]
        );
        if (payRows && payRows.length) {
          await db.query(
            "UPDATE prodesk_payment SET status = 'failed' WHERE id = ?",
            [payRows[0].id]
          );
          await writePaymentLog({
            paymentId: payRows[0].id,
            invoiceId,
            referenceId: paymentEntity?.id,
            status: 'failed',
            eventType: 'payment.failed',
            source: 'webhook',
            meta: event
          });
        }

        // Notify therapist of the failed payment
        try {
          const [invRow] = await db.query(
            `SELECT t.user_id, i.invoice_number FROM prodesk_invoices i
             JOIN therapists t ON t.id = i.therapist_id
             WHERE i.id = ?`,
            [invoiceId]
          );
          if (invRow && invRow.length) {
            await NotificationService.createNotification({
              user_id: invRow[0].user_id,
              type: 'payment_failed',
              title: 'Payment Failed',
              content: `Payment failed for invoice ${invRow[0].invoice_number}`
            });
          }
        } catch (notifErr) {
          console.log('Notification error (non-fatal)::>>', notifErr.message);
        }
      }
    }

    // ── payment.captured (backup — already handled by invoice.paid) ───────────
    else if (eventType === 'payment.captured') {
      const paymentEntity = eventPayload?.payment?.entity;
      const invoiceId = extractInvoiceId(paymentEntity);

      if (invoiceId) {
        const [invRow] = await db.query(
          "SELECT status FROM prodesk_invoices WHERE id = ?",
          [invoiceId]
        );
        // Only update if not already marked paid (idempotent)
        if (invRow && invRow.length && invRow[0].status !== 'paid') {
          await db.query(
            "UPDATE prodesk_invoices SET status = 'paid', paid_at = NOW() WHERE id = ?",
            [invoiceId]
          );
          finalizePaidInvoice(invoiceId);
        }

        const [payRows] = await db.query(
          "SELECT id FROM prodesk_payment WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
          [invoiceId]
        );
        if (payRows && payRows.length) {
          await db.query(
            "UPDATE prodesk_payment SET status = 'captured', razorpay_ref_id = ? WHERE id = ? AND status != 'captured'",
            [paymentEntity?.id, payRows[0].id]
          );
          await writePaymentLog({
            paymentId: payRows[0].id,
            invoiceId,
            referenceId: paymentEntity?.id,
            status: 'captured',
            eventType: 'payment.captured',
            source: 'webhook',
            meta: event
          });
        }
      }
    }

    // ── refund.created ────────────────────────────────────────────────────────
    else if (eventType === 'refund.created') {
      const refundEntity = eventPayload?.refund?.entity;
      const paymentId = refundEntity?.payment_id;

      if (paymentId) {
        const [payRows] = await db.query(
          "SELECT id, invoice_id FROM prodesk_payment WHERE razorpay_ref_id = ? LIMIT 1",
          [paymentId]
        );
        if (payRows && payRows.length) {
          await writePaymentLog({
            paymentId: payRows[0].id,
            invoiceId: payRows[0].invoice_id,
            referenceId: paymentId,
            refundId: refundEntity?.id,
            status: 'refund_initiated',
            eventType: 'refund.created',
            source: 'webhook',
            meta: event
          });
        }
      }
    }

    // ── refund.processed ──────────────────────────────────────────────────────
    else if (eventType === 'refund.processed') {
      const refundEntity = eventPayload?.refund?.entity;
      const paymentId = refundEntity?.payment_id;

      if (paymentId) {
        const [payRows] = await db.query(
          "SELECT id, invoice_id, status FROM prodesk_payment WHERE razorpay_ref_id = ? LIMIT 1",
          [paymentId]
        );
        if (payRows && payRows.length) {
          const alreadyRefunded = payRows[0].status === 'refunded';   // Razorpay can send the same event twice: tell the client once
          await db.query(
            "UPDATE prodesk_payment SET status = 'refunded', razorpay_refund_id = ? WHERE id = ?",
            [refundEntity?.id, payRows[0].id]
          );
          await db.query(
            "UPDATE prodesk_invoices SET status = 'refunded', razorpay_refund_id = ?, refunded_at = NOW() WHERE id = ?",
            [refundEntity?.id, payRows[0].invoice_id]
          );
          await writePaymentLog({
            paymentId: payRows[0].id,
            invoiceId: payRows[0].invoice_id,
            referenceId: paymentId,
            refundId: refundEntity?.id,
            status: 'refunded',
            eventType: 'refund.processed',
            source: 'webhook',
            meta: event
          });
          if (!alreadyRefunded) require('./refundNotifyService').notifyRefund({ invoice_id: payRows[0].invoice_id, amount: refundEntity?.amount ? refundEntity.amount / 100 : undefined, stage: 'processed', refund_id: refundEntity?.id });
        }
      }
    }

    // ── refund.failed ─────────────────────────────────────────────────────────
    else if (eventType === 'refund.failed') {
      const refundEntity = eventPayload?.refund?.entity;
      const paymentId = refundEntity?.payment_id;

      if (paymentId) {
        const [payRows] = await db.query(
          "SELECT id, invoice_id, therapist_id FROM prodesk_payment WHERE razorpay_ref_id = ? LIMIT 1",
          [paymentId]
        );
        if (payRows && payRows.length) {
          // Revert payment status back to captured since refund failed
          await db.query(
            "UPDATE prodesk_payment SET status = 'captured' WHERE id = ?",
            [payRows[0].id]
          );
          await writePaymentLog({
            paymentId: payRows[0].id,
            invoiceId: payRows[0].invoice_id,
            referenceId: paymentId,
            refundId: refundEntity?.id,
            status: 'captured',
            eventType: 'refund.failed',
            source: 'webhook',
            meta: event
          });

          // Notify therapist
          try {
            const [invRow] = await db.query(
              `SELECT i.invoice_number, t.user_id FROM prodesk_invoices i
               JOIN therapists t ON t.id = ?
               WHERE i.id = ?`,
              [payRows[0].therapist_id, payRows[0].invoice_id]
            );
            if (invRow && invRow.length) {
              await NotificationService.createNotification({
                user_id: invRow[0].user_id,
                type: 'refund_failed',
                title: 'Refund Failed',
                content: `Refund failed for invoice ${invRow[0].invoice_number}. Please retry.`
              });
            }
          } catch (notifErr) {
            console.log('Notification error (non-fatal)::>>', notifErr.message);
          }
        }
      }
    }

    // ── subscription.activated / subscription.pending ─────────────────────────
    else if (eventType === 'subscription.activated') {
      const entity = eventPayload?.subscription?.entity;
      const rzpSubId = entity?.id;
      if (rzpSubId) {
        await db.query(
          `UPDATE prodesk_subscriptions SET status = 'authenticated' WHERE razorpay_subscription_id = ? AND status = 'pending'`,
          [rzpSubId]
        );
      }
    }

    // ── subscription.charged — payment collected for a cycle ─────────────────
    else if (eventType === 'subscription.charged') {
      const subEntity  = eventPayload?.subscription?.entity;
      const payEntity  = eventPayload?.payment?.entity;
      const rzpSubId   = subEntity?.id;
      if (!rzpSubId) return { status: true, code: 200, message: 'Ignored: no subscription id', data: null };

      const [[sub]] = await db.query(
        `SELECT ps.*, pp.billing_cycle FROM prodesk_subscriptions ps
           JOIN prodesk_plans pp ON ps.plan_id = pp.id
         WHERE ps.razorpay_subscription_id = ?`,
        [rzpSubId]
      );
      if (!sub) return { status: true, code: 200, message: 'Ignored: subscription not found in DB', data: null };

      const chargeAt     = payEntity?.created_at ? new Date(payEntity.created_at * 1000) : new Date();
      const cycleStart   = chargeAt.toISOString().slice(0, 10);
      const cycleEndDate = new Date(chargeAt);
      if (sub.billing_cycle === 'annual') {
        cycleEndDate.setFullYear(cycleEndDate.getFullYear() + 1);
      } else {
        cycleEndDate.setMonth(cycleEndDate.getMonth() + 1);
      }
      const cycleEnd = cycleEndDate.toISOString().slice(0, 10);
      const amount   = payEntity?.amount ? payEntity.amount / 100 : 0;
      // Razorpay re-sends a webhook when it doesn't get a quick 200. The same payment must only
      // count once: one cycle, one payment record, one "activated/renewed" email.
      const payId = payEntity?.id || null;
      const invId = payEntity?.invoice_id || null;
      let alreadyProcessed = false;
      if (payId || invId) {
        const [[dup]] = await db.query(
          `SELECT id FROM prodesk_subscription_payments
           WHERE (? IS NOT NULL AND razorpay_payment_id = ?) OR (? IS NOT NULL AND razorpay_invoice_id = ?) LIMIT 1`,
          [payId, payId, invId, invId]
        );
        alreadyProcessed = !!dup;
      }
      const newCycleCount = alreadyProcessed ? (sub.cycle_count || 0) : (sub.cycle_count || 0) + 1;

      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();

        await conn.query(
          `UPDATE prodesk_subscriptions
             SET status = 'active', current_period_start = ?, current_period_end = ?,
                 halted_at = NULL, grace_period_end = NULL, cycle_count = ?,
                 cancel_at_period_end = IF(?, 1, cancel_at_period_end),
                 cancelled_at = IF(?, COALESCE(cancelled_at, NOW()), cancelled_at),
                 cancellation_reason = IF(?, COALESCE(cancellation_reason, 'Auto-pay cancelled (bank / UPI app)'), cancellation_reason)
           WHERE id = ?`,
          // If Razorpay already cancelled auto-pay by the time the charge arrives (the customer switched it
          // off straight after paying), activate the paid period but make sure it is not renewed.
          [cycleStart, cycleEnd, newCycleCount, subEntity?.status === 'cancelled' ? 1 : 0, subEntity?.status === 'cancelled' ? 1 : 0, subEntity?.status === 'cancelled' ? 1 : 0, sub.id]
        );

        // First charge confirmed — now safe to retire the plan this one replaced
        if (sub.linked_old_subscription_id) {
          const [[oldSub]] = await conn.query(
            `SELECT id, razorpay_subscription_id, status FROM prodesk_subscriptions WHERE id = ?`,
            [sub.linked_old_subscription_id]
          );
          if (oldSub && ['active', 'authenticated', 'halted'].includes(oldSub.status)) {
            await conn.query(
              `UPDATE prodesk_subscriptions SET status = 'cancelled', cancelled_at = NOW() WHERE id = ?`,
              [oldSub.id]
            );
            if (oldSub.razorpay_subscription_id) {
              try {
                await RazorpayService.cancelSubscription({ razorpaySubscriptionId: oldSub.razorpay_subscription_id, cancelAtCycleEnd: 0 });
              } catch (e) {
                console.log('Non-fatal: failed to cancel old Razorpay subscription::>>', e.message);
              }
            }
          }
        }

        // Idempotent payment record
        if (!alreadyProcessed) {
          await conn.query(
            `INSERT INTO prodesk_subscription_payments
               (subscription_id, therapist_id, amount, razorpay_payment_id, razorpay_invoice_id,
                status, payment_for, cycle_number, billing_period_start, billing_period_end, paid_at)
             VALUES (?, ?, ?, ?, ?, 'captured', 'renewal', ?, ?, ?, NOW())`,
            [
              sub.id, sub.therapist_id, amount,
              payEntity?.id || null, payEntity?.invoice_id || null,
              newCycleCount, cycleStart, cycleEnd
            ]
          );
        }

        // First successful charge on an offer-linked subscription — mark the
        // offer redeemed now (not at mandate-creation) so a failed/abandoned
        // mandate never falsely burns the user's redemption.
        if (!alreadyProcessed && newCycleCount === 1 && sub.offer_id) {
          const [[offerRow]] = await conn.query(`SELECT is_email_restricted FROM prodesk_offers WHERE id = ?`, [sub.offer_id]);
          if (offerRow) {
            if (offerRow.is_email_restricted) {
              const [[therapistRow]] = await conn.query(
                `SELECT u.email FROM therapists t JOIN users u ON t.user_id = u.user_id WHERE t.id = ?`,
                [sub.therapist_id]
              );
              if (therapistRow?.email) {
                await conn.query(
                  `UPDATE prodesk_offer_emails SET is_used = 1, used_at = NOW(), used_by_therapist_id = ?
                   WHERE offer_id = ? AND email = ? AND is_used = 0`,
                  [sub.therapist_id, sub.offer_id, therapistRow.email.toLowerCase()]
                );
              }
            } else {
              await conn.query(
                `INSERT INTO prodesk_user_offers (offer_id, therapist_id, subscription_id, is_redeemed, redeemed_at)
                 VALUES (?, ?, ?, 1, NOW())`,
                [sub.offer_id, sub.therapist_id, sub.id]
              );
            }
            await conn.query(`UPDATE prodesk_offers SET total_used = total_used + 1 WHERE id = ?`, [sub.offer_id]);
          }
        }

        // Execute pending downgrade if this charge is at/after period_end
        if (sub.pending_plan_id && sub.current_period_end) {
          const today = new Date();
          const periodEnd = new Date(sub.current_period_end);
          if (today >= periodEnd) {
            const { executePendingDowngradeService } = require('./subscriptionService');
            await executePendingDowngradeService({ subscription_id: sub.id });
          }
        }

        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }

      // Send renewal confirmation email (not again for a re-delivered webhook)
      if (!alreadyProcessed) try {
        const [[therapistRow]] = await db.query(
          `SELECT u.email, u.first_name FROM therapists t JOIN users u ON t.user_id = u.user_id WHERE t.id = ?`,
          [sub.therapist_id]
        );
        const [[planRow]] = await db.query(`SELECT name FROM prodesk_plans WHERE id = ?`, [sub.plan_id]);
        if (therapistRow && newCycleCount > 1) {
          await NotificationService.sendEmail({
            toEmail: therapistRow.email, toName: therapistRow.first_name,
            template: 'prodesk_subscription_renewed',
            data: { therapist_name: therapistRow.first_name, plan_name: planRow?.name, period_end: cycleEnd }
          });
        } else if (therapistRow && newCycleCount === 1) {
          await NotificationService.sendEmail({
            toEmail: therapistRow.email, toName: therapistRow.first_name,
            template: 'prodesk_subscription_activated',
            data: { therapist_name: therapistRow.first_name, plan_name: planRow?.name, billing_cycle: sub.billing_cycle, period_end: cycleEnd }
          });

          require('./subscriptionService').notifyAdminNewSubscription({ therapist_name: therapistRow.first_name, therapist_email: therapistRow.email, plan_name: planRow?.name, plan_type: 'pro', billing_cycle: sub.billing_cycle });
        }
      } catch (_) {}
    }

    // ── subscription.halted — Razorpay gave up retrying, grace period starts ──
    else if (eventType === 'subscription.halted') {
      const subEntity = eventPayload?.subscription?.entity;
      const rzpSubId  = subEntity?.id;
      if (!rzpSubId) return { status: true, code: 200, message: 'Ignored: no subscription id', data: null };

      const [[sub]] = await db.query(
        `SELECT ps.*, pp.name AS plan_name FROM prodesk_subscriptions ps
           JOIN prodesk_plans pp ON ps.plan_id = pp.id
         WHERE ps.razorpay_subscription_id = ?`,
        [rzpSubId]
      );
      if (!sub) return { status: true, code: 200, message: 'Ignored: subscription not found', data: null };

      const gracePeriodEnd = new Date();
      gracePeriodEnd.setDate(gracePeriodEnd.getDate() + 5); // 5-day grace
      const gracePeriodEndStr = gracePeriodEnd.toISOString().slice(0, 10);

      await db.query(
        `UPDATE prodesk_subscriptions SET status = 'halted', halted_at = NOW(), grace_period_end = ? WHERE id = ?`,
        [gracePeriodEndStr, sub.id]
      );

      try {
        const [[therapistRow]] = await db.query(
          `SELECT u.email, u.first_name FROM therapists t JOIN users u ON t.user_id = u.user_id WHERE t.id = ?`,
          [sub.therapist_id]
        );
        if (therapistRow) {
          await NotificationService.sendEmail({
            toEmail: therapistRow.email, toName: therapistRow.first_name,
            template: 'prodesk_payment_failed_halted',
            data: {
              therapist_name:   therapistRow.first_name,
              plan_name:        sub.plan_name,
              grace_period_end: gracePeriodEndStr
            }
          });
        }
      } catch (_) {}
    }

    // ── subscription.cancelled — Razorpay confirms cancellation ──────────────
    else if (eventType === 'subscription.cancelled') {
      const subEntity = eventPayload?.subscription?.entity;
      const rzpSubId  = subEntity?.id;
      if (!rzpSubId) return { status: true, code: 200, message: 'Ignored: no subscription id', data: null };

      // Razorpay sends this when auto-pay is switched off — including when the customer revokes
      // the mandate in their bank / UPI app (e.g. Google Pay) right after paying. If they already
      // paid for the current period they keep access until it ends (same as our own "cancel at
      // period end"); the daily safety-net job then closes it. Only a subscription with no paid
      // period left is cancelled straight away.
      const [[existing]] = await db.query(
        `SELECT id, status, current_period_end, cancel_at_period_end FROM prodesk_subscriptions
         WHERE razorpay_subscription_id = ?`,
        [rzpSubId]
      );
      if (!existing) return { status: true, code: 200, message: 'Ignored: subscription not found in DB', data: null };

      const paidPeriodRunning =
        ['active', 'authenticated'].includes(existing.status) &&
        existing.current_period_end &&
        String(existing.current_period_end).slice(0, 10) >= new Date().toISOString().slice(0, 10);

      if (paidPeriodRunning) {
        await db.query(
          `UPDATE prodesk_subscriptions
             SET cancel_at_period_end = 1,
                 cancelled_at = COALESCE(cancelled_at, NOW()),
                 cancellation_reason = COALESCE(cancellation_reason, 'Auto-pay cancelled (bank / UPI app)')
           WHERE id = ?`,
          [existing.id]
        );
      } else {
        await db.query(
          `UPDATE prodesk_subscriptions SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, NOW())
           WHERE razorpay_subscription_id = ? AND status NOT IN ('expired')`,
          [rzpSubId]
        );
      }
    }

    // ── subscription.completed — all billing cycles done (annual) ────────────
    else if (eventType === 'subscription.completed') {
      const subEntity = eventPayload?.subscription?.entity;
      const rzpSubId  = subEntity?.id;
      if (!rzpSubId) return { status: true, code: 200, message: 'Ignored: no subscription id', data: null };

      await db.query(
        `UPDATE prodesk_subscriptions SET status = 'expired' WHERE razorpay_subscription_id = ?`,
        [rzpSubId]
      );
    }

    return { status: true, code: 200, message: 'Webhook handled', data: null };
  } catch (error) {
    console.log('Error in handleRazorpayWebhookService::>>', error);
    return null;
  }
};

const updateInvoiceService = async (payload) => {
  try {
    const { therapist_id, invoice_id, title, due_date, notes, items } = payload;
    if (!invoice_id) return { status: false, code: 400, message: 'invoice_id is required', data: null };

    const [[inv]] = await db.query(
      `SELECT id, status FROM prodesk_invoices WHERE id = ? AND therapist_id = ?`,
      [invoice_id, therapist_id]
    );
    if (!inv) return { status: false, code: 404, message: 'Invoice not found', data: null };
    if (inv.status !== 'draft') return { status: false, code: 403, message: 'Only draft invoices can be edited', data: null };

    const fields = [];
    const vals = [];

    if (title !== undefined)    { fields.push('title = ?');    vals.push(title); }
    if (due_date !== undefined) { fields.push('due_date = ?'); vals.push(due_date); }
    if (notes !== undefined)    { fields.push('notes = ?');    vals.push(notes); }

    if (items && items.length) {
      // items = [{ description, amount }] — qty defaults to 1, rate = amount
      const lineItems = items.map(i => ({
        description: i.description,
        qty: i.qty || 1,
        rate: i.amount,
        amount: (i.qty || 1) * i.amount
      }));
      const { subtotal, tax, total } = computeTotals(
        lineItems.map(i => ({ qty: i.qty, rate: i.rate }))
      );
      fields.push('line_items = ?', 'subtotal = ?', 'tax = ?', 'total = ?');
      vals.push(JSON.stringify(lineItems), subtotal, tax, total);
    }

    if (!fields.length) return { status: false, code: 400, message: 'No fields to update', data: null };

    vals.push(invoice_id);
    await db.query(`UPDATE prodesk_invoices SET ${fields.join(', ')} WHERE id = ?`, vals);

    return getInvoiceByIdService({ therapist_id, invoice_id });
  } catch (error) {
    console.log('Error in updateInvoiceService::>>', error);
    return null;
  }
};

module.exports = {
  createInvoiceService,
  getInvoicesService,
  getInvoiceByIdService,
  sendInvoiceService,
  resendInvoiceService,
  getInvoicePaymentLinkService,
  cancelInvoiceService,
  markInvoicePaidService,
  initiateRefundService,
  getPaymentLogsService,
  getBillingSummaryService,
  getPaymentsService,
  flagOverdueInvoicesService,
  handleRazorpayWebhookService,
  handlePartnerPaymentEvent,
  markInvoicePaidByRazorpay,
  buildPaymentOptions,
  updateInvoiceService
};
