const { normalizePhone, phoneUpdate } = require('../../utils/phone');
const bcrypt = require('bcrypt');
const db = require('../../../config/db');
const parentConsent = require('./parentConsentService');
const planGuard = require('./planGuard');
const { assignClientCode } = require('./clientCode');
const NotificationService = require('../notificationsAndAnnouncements/notificationService');

const AVATAR_COLORS = ['#5EA89A', '#6E8FB5', '#8B7CB0', '#C89364', '#B87276', '#A87E6A'];

const avatarColor = (name) => {
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) & 0xffffffff;
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
};

const getClientByIdService = async (payload) => {
  try {
    console.log('Payload in getClientByIdService::>>', payload);
    const { therapist_id, client_id } = payload;

    const [rows] = await db.query(
      `SELECT pc.*, u.first_name, u.last_name, u.email, u.phone, u.country_code,
              CONCAT(u.first_name, ' ', u.last_name) AS name,
              (SELECT COUNT(*) FROM prodesk_sessions ps WHERE ps.client_id = pc.id) AS sessions_count,
              EXISTS(SELECT 1 FROM prodesk_parent_consents x WHERE x.client_id = pc.id AND x.verified_at IS NOT NULL) AS has_parent_consent,
              (SELECT COUNT(*) FROM prodesk_sessions up WHERE up.client_id = pc.id AND up.status = 'scheduled' AND up.starts_at > DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)) AS upcoming_sessions
       FROM prodesk_clients pc
       JOIN users u ON u.user_id = pc.user_id
       WHERE pc.id = ? AND pc.therapist_id = ? AND pc.deleted_at IS NULL`,
      [client_id, therapist_id]
    );

    if (!rows || !rows.length) {
      return { status: false, code: 404, message: 'Client not found', data: null };
    }

    return { status: true, code: 200, message: 'Client fetched', data: rows[0] };
  } catch (error) {
    console.log('Error in getClientByIdService::>>', error);
    return null;
  }
};

// users.gender only accepts male / female / other (and cannot be empty); clients use F / M / NB / U
const USER_GENDER = { F: 'female', M: 'male', NB: 'other', U: 'other' };

const createClientService = async (payload) => {
  try {
    console.log('Payload in createClientService::>>', payload);
    const { therapist_id, name, email, phone, age, gender, city, emergency_contact,
            start_date, presenting_concerns, treatment_given, issues, default_fee, parent_consent_id } = payload;

    if (!name) {
      return { status: false, code: 400, message: 'name is required', data: null };
    }

    // Plan limit: one shared check (also used by the booking link and by approving requests)
    const gate = await planGuard.checkAddClient(therapist_id);
    if (!gate.ok) return gate.response;

    // DPDP: a client under 18 needs the parent's OTP consent first
    const minor = parentConsent.isMinor(age);
    if (minor) {
      const pc = await parentConsent.checkParentConsent({ therapist_id, consent_id: parent_consent_id, client_phone: phone });
      if (!pc.ok) return pc.response;
    }

    // Mobile number and country code are stored separately
    const num = normalizePhone({ country_code: payload.country_code, phone });
    if (!num.ok) return { status: false, code: 400, message: num.message, data: null };
    const cleanPhone = num.phone;

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      let finalUserId = null;

      if (email) {
        // Check if this email is already a client of THIS therapist — hard block
        const [dup] = await conn.query(
          `SELECT pc.id FROM prodesk_clients pc
           JOIN users u ON u.user_id = pc.user_id
           WHERE u.email = ? AND pc.therapist_id = ?`,
          [email, therapist_id]
        );
        if (dup && dup.length) {
          await conn.rollback();
          return { status: false, code: 409, message: 'Client with this email already exists for this therapist', data: null };
        }

        // If email exists in users (e.g. client of another therapist) — reuse that user_id
        const [existingUser] = await conn.query(
          'SELECT user_id FROM users WHERE email = ?',
          [email]
        );
        if (existingUser && existingUser.length) {
          finalUserId = existingUser[0].user_id;
        }
      }

      if (!finalUserId) {
        // New user — create a users row
        const tempPassword = await bcrypt.hash(Math.random().toString(36).slice(-8), 10);
        const nameParts = name.trim().split(/\s+/);
        const firstName = nameParts[0];
        const lastName = nameParts.slice(1).join(' ') || '';

        const [userResult] = await conn.query(
          `INSERT INTO users (first_name, last_name, email, phone, country_code, password, role_id, gender)
           VALUES (?, ?, ?, ?, ?, ?, 5, ?)`,
          [firstName, lastName, email || null, cleanPhone, num.country_code, tempPassword, USER_GENDER[gender] || 'other']
        );
        finalUserId = userResult.insertId;
      }

      const color = avatarColor(name);
      const [clientResult] = await conn.query(
        `INSERT INTO prodesk_clients
         (user_id, therapist_id, age, gender, city, emergency_contact, start_date,
          presenting_concerns, treatment_given, issues, default_fee, avatar_color, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          finalUserId, therapist_id, age || null, gender || null,
          city || null, emergency_contact || null,
          start_date || new Date().toISOString().slice(0, 10),
          presenting_concerns || null,
          treatment_given || null,
          issues ? JSON.stringify(issues) : null,
          default_fee || 0, color
        ]
      );

      await assignClientCode(clientResult.insertId, therapist_id, conn);
      await conn.commit();
      if (minor) await parentConsent.attachParentConsent(parent_consent_id, clientResult.insertId);
      await planGuard.markClientActive(therapist_id, clientResult.insertId, gate.access); // takes one of the active places on Starter
      return getClientByIdService({ therapist_id, client_id: clientResult.insertId });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  } catch (error) {
    console.log('Error in createClientService::>>', error);
    // Give the therapist a clear message instead of a bare "Internal server error"
    if (error && error.code === 'ER_BAD_NULL_ERROR' && /email/i.test(error.sqlMessage || '')) {
      return { status: false, code: 422, message: 'An email is still required for new clients on this system. Please enter the client\'s email.', data: null };
    }
    if (error && error.code === 'ER_DUP_ENTRY') {
      return { status: false, code: 409, message: 'A client with this email already exists.', data: null };
    }
    return null;
  }
};

const getClientsService = async (payload) => {
  try {
    console.log('Payload in getClientsService::>>', payload);
    const { therapist_id, page = 1, limit = 20, search = '', status = 'active', blocked } = payload;

    const offset = (page - 1) * limit;
    const searchCond = search ? 'AND (u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ?)' : '';
    const searchVals = search ? [`%${search}%`, `%${search}%`, `%${search}%`] : [];
    const statusCond = status ? 'AND pc.status = ?' : '';
    const statusVals = status ? [status] : [];
    const blockedCond = (blocked === true || blocked === 1 || blocked === '1') ? 'AND pc.is_blocked = 1' : '';

    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM prodesk_clients pc
       JOIN users u ON u.user_id = pc.user_id
       WHERE pc.therapist_id = ? AND pc.is_confirmed = 1 AND pc.deleted_at IS NULL ${statusCond} ${blockedCond} ${searchCond}`,
      [therapist_id, ...statusVals, ...searchVals]
    );

    const [rows] = await db.query(
      `SELECT pc.*, u.first_name, u.last_name, u.email, u.phone, u.country_code,
              CONCAT(u.first_name, ' ', u.last_name) AS name,
              (SELECT COUNT(*) FROM prodesk_sessions ps WHERE ps.client_id = pc.id) AS sessions_count,
              (SELECT ps2.starts_at
               FROM prodesk_sessions ps2
               WHERE ps2.client_id = pc.id AND ps2.status = 'scheduled'
                 AND ps2.starts_at >= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)
               ORDER BY ps2.starts_at ASC LIMIT 1) AS next_session_at
       FROM prodesk_clients pc
       JOIN users u ON u.user_id = pc.user_id
       WHERE pc.therapist_id = ? AND pc.is_confirmed = 1 AND pc.deleted_at IS NULL ${statusCond} ${blockedCond} ${searchCond}
       ORDER BY COALESCE(pc.last_activity_at, pc.created_at) DESC, pc.id DESC LIMIT ? OFFSET ?`,
      [therapist_id, ...statusVals, ...searchVals, limit, offset]
    );

    return {
      status: true, code: 200, message: 'Clients fetched',
      data: rows || [],
      pagination: { total, current_page: page, per_page: limit, total_pages: Math.ceil(total / limit) }
    };
  } catch (error) {
    console.log('Error in getClientsService::>>', error);
    return null;
  }
};

const updateClientService = async (payload) => {
  try {
    console.log('Payload in updateClientService::>>', payload);
    const { therapist_id, client_id, ...data } = payload;

    const [check] = await db.query(
      'SELECT user_id FROM prodesk_clients WHERE id = ? AND therapist_id = ?',
      [client_id, therapist_id]
    );

    if (!check || !check.length) {
      return { status: false, code: 404, message: 'Client not found', data: null };
    }

    const userId = check[0].user_id;

    // DPDP: setting a client's age to under 18 needs the parent's OTP consent, unless it is already on file
    if (data.age !== undefined && data.age !== null && data.age !== '' && parentConsent.isMinor(data.age)) {
      if (!(await parentConsent.hasParentConsent(client_id))) {
        const [[cu]] = await db.query('SELECT u.phone FROM prodesk_clients pc JOIN users u ON u.user_id = pc.user_id WHERE pc.id = ?', [client_id]);
        const pc = await parentConsent.checkParentConsent({ therapist_id, consent_id: data.parent_consent_id, client_phone: data.phone || (cu && cu.phone) });
        if (!pc.ok) return pc.response;
        await parentConsent.attachParentConsent(data.parent_consent_id, client_id);
      }
    }

    // Starter plan: a client's name is locked (renaming one client into another person would be a way round the 2-client limit)
    if (data.first_name !== undefined || data.last_name !== undefined) {
      const info = await planGuard.getPlanInfo(therapist_id);
      if (info.plan === 'starter') {
        const [[cur]] = await db.query('SELECT first_name, last_name FROM users WHERE user_id = ?', [userId]);
        const same = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
        const changed = (data.first_name !== undefined && !same(data.first_name, cur.first_name)) ||
                        (data.last_name !== undefined && !same(data.last_name, cur.last_name));
        if (changed) {
          return { status: false, code: 403, message: "A client's name can't be changed on the Starter plan. Upgrade to Professional, or contact support to correct a mistake.", data: null };
        }
      }
    }

    // An emptied email/phone is stored as NULL (not '') so it never clashes with the unique email rule
    const blankToNull = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
    const ph = await phoneUpdate(db, userId, data);
    if (!ph.ok) return { status: false, code: 400, message: ph.message, data: null };
    const userMap = { first_name: data.first_name, last_name: data.last_name, email: blankToNull(data.email), ...ph.set };
    const uFields = []; const uVals = [];
    for (const [k, v] of Object.entries(userMap)) {
      if (v !== undefined) { uFields.push(`${k} = ?`); uVals.push(v); }
    }
    if (uFields.length) {
      uVals.push(userId);
      await db.query(`UPDATE users SET ${uFields.join(', ')} WHERE user_id = ?`, uVals);
    }

    // Archiving / restoring is never a plain field edit: it goes through the plan rules
    if (data.status !== undefined) {
      if (data.status === 'archived') {
        const a = await archiveClientService({ therapist_id, client_id });
        if (!a || !a.status) return a;
      } else if (data.status === 'active') {
        const [[cur]] = await db.query('SELECT status FROM prodesk_clients WHERE id = ?', [client_id]);
        if (cur && cur.status !== 'active') {
          const gate = await planGuard.checkRestore(therapist_id, client_id);
          if (!gate.ok) return gate.response;
          await db.query("UPDATE prodesk_clients SET status = 'active' WHERE id = ?", [client_id]);
          await planGuard.markClientActive(therapist_id, client_id, gate.access);
        }
      }
    }

    const clientMap = {
      age: data.age, gender: data.gender, city: data.city,
      emergency_contact: data.emergency_contact, start_date: data.start_date,
      presenting_concerns: data.presenting_concerns,
      treatment_given: data.treatment_given,
      issues: data.issues ? JSON.stringify(data.issues) : undefined,
      default_fee: data.default_fee
    };
    const cFields = []; const cVals = [];
    for (const [k, v] of Object.entries(clientMap)) {
      if (v !== undefined) { cFields.push(`${k} = ?`); cVals.push(v); }
    }
    if (cFields.length) {
      cVals.push(client_id);
      await db.query(`UPDATE prodesk_clients SET ${cFields.join(', ')} WHERE id = ?`, cVals);
    }

    return getClientByIdService({ therapist_id, client_id });
  } catch (error) {
    console.log('Error in updateClientService::>>', error);
    return null;
  }
};

const archiveClientService = async (payload) => {
  try {
    console.log('Payload in archiveClientService::>>', payload);
    const { therapist_id, client_id } = payload;

    const [rows] = await db.query(
      'SELECT id FROM prodesk_clients WHERE id = ? AND therapist_id = ?',
      [client_id, therapist_id]
    );

    if (!rows || !rows.length) {
      return { status: false, code: 404, message: 'Client not found', data: null };
    }

    // Plan rule: archiving does not free a Starter place (the flag stays), so it is not a way to swap clients
    await db.query("UPDATE prodesk_clients SET status = 'archived' WHERE id = ?", [client_id]);
    return { status: true, code: 200, message: 'Client archived', data: null };
  } catch (error) {
    console.log('Error in archiveClientService::>>', error);
    return null;
  }
};

// "Record history" is no longer editable in-app — therapists request updates
// via a WhatsApp message to the admin team instead.
const RECORD_HISTORY_ADMIN_PHONE = '918850352266';
const RECORD_HISTORY_WHATSAPP_TEMPLATE = 'prodesk_record_history_request';

const requestRecordHistoryUpdateService = async (payload) => {
  try {
    console.log('Payload in requestRecordHistoryUpdateService::>>', payload);
    const { therapist_id, client_id } = payload;

    const [[row]] = await db.query(
      `SELECT CONCAT(u.first_name, ' ', u.last_name) AS client_name,
              CONCAT(tu.first_name, ' ', tu.last_name) AS therapist_name,
              COALESCE(tb.brand_name, CONCAT(tu.first_name, ' ', tu.last_name)) AS clinic_name
       FROM prodesk_clients pc
       JOIN users u ON u.user_id = pc.user_id
       JOIN therapists t ON t.id = pc.therapist_id
       JOIN users tu ON tu.user_id = t.user_id
       LEFT JOIN therapist_branding tb ON tb.therapist_id = t.id
       WHERE pc.id = ? AND pc.therapist_id = ?`,
      [client_id, therapist_id]
    );

    if (!row) {
      return { status: false, code: 404, message: 'Client not found', data: null };
    }

    const { client_name, therapist_name, clinic_name } = row;

    // Fire-and-forget — the therapist's request should always succeed even
    // if the WhatsApp send fails (network hiccup, MSG91 outage, etc.).
    NotificationService.sendWhatsAppNotification({
      to: RECORD_HISTORY_ADMIN_PHONE,
      templateName: RECORD_HISTORY_WHATSAPP_TEMPLATE,
      variables: [
        clinic_name,    // {{1}} clinic/therapist name
        therapist_name, // {{2}} therapist name
        client_name     // {{3}} client name
      ],
      meta: { therapist_id, client_id, type: 'record_history_request' }
    }).catch((e) => console.log('Record history WhatsApp send failed (non-blocking):', e.message));

    return { status: true, code: 200, message: 'Request sent. Our team will reach out shortly.', data: null };
  } catch (error) {
    console.log('Error in requestRecordHistoryUpdateService::>>', error);
    return null;
  }
};

// Set (or clear, with profile_url = null) a client's profile photo. Therapist must own the client.
const setClientPhotoService = async ({ therapist_id, client_id, profile_url }) => {
  try {
    const [rows] = await db.query('SELECT id FROM prodesk_clients WHERE id = ? AND therapist_id = ?', [client_id, therapist_id]);
    if (!rows || !rows.length) return { status: false, code: 404, message: 'Client not found', data: null };
    await db.query('UPDATE prodesk_clients SET profile_url = ? WHERE id = ?', [profile_url || null, client_id]);
    return { status: true, code: 200, message: profile_url ? 'Photo updated' : 'Photo removed', data: { profile_url: profile_url || null } };
  } catch (error) {
    console.log('Error in setClientPhotoService::>>', error);
    return null;
  }
};

const clientBelongsToTherapist = async (therapist_id, client_id) => {
  const [rows] = await db.query('SELECT id FROM prodesk_clients WHERE id = ? AND therapist_id = ?', [client_id, therapist_id]);
  return !!(rows && rows.length);
};

// ─── Block / unblock ─────────────────────────────────────────────────────────
// A blocked client cannot book (booking link) and no new session can be created for them.
// Open booking requests are declined quietly. Upcoming sessions are cancelled only if the therapist chooses.
// The client is never told. Their Starter place (if any) is kept.
const NOW_IST = 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)';

const blockClientService = async ({ therapist_id, client_id, cancel_upcoming = false }) => {
  try {
    const [[c]] = await db.query(
      'SELECT id FROM prodesk_clients WHERE id = ? AND therapist_id = ? AND deleted_at IS NULL',
      [client_id, therapist_id]
    );
    if (!c) return { status: false, code: 404, message: 'Client not found', data: null };

    await db.query('UPDATE prodesk_clients SET is_blocked = 1, blocked_at = NOW() WHERE id = ?', [client_id]);
    const [pend] = await db.query("UPDATE prodesk_sessions SET status = 'cancelled' WHERE client_id = ? AND status = 'pending'", [client_id]);
    let cancelled = pend.affectedRows;
    if (cancel_upcoming === true) {
      const [up] = await db.query(
        `UPDATE prodesk_sessions SET status = 'cancelled' WHERE client_id = ? AND status = 'scheduled' AND starts_at > ${NOW_IST}`,
        [client_id]
      );
      cancelled += up.affectedRows;
    }
    return { status: true, code: 200, message: 'Client blocked', data: { cancelled_sessions: cancelled } };
  } catch (error) {
    console.log('Error in blockClientService::>>', error);
    return null;
  }
};

const unblockClientService = async ({ therapist_id, client_id }) => {
  try {
    const [r] = await db.query(
      'UPDATE prodesk_clients SET is_blocked = 0, blocked_at = NULL WHERE id = ? AND therapist_id = ? AND deleted_at IS NULL',
      [client_id, therapist_id]
    );
    if (!r.affectedRows) return { status: false, code: 404, message: 'Client not found', data: null };
    return { status: true, code: 200, message: 'Client unblocked', data: null };
  } catch (error) {
    console.log('Error in unblockClientService::>>', error);
    return null;
  }
};

module.exports = {
  blockClientService,
  unblockClientService,
  clientBelongsToTherapist,
  setClientPhotoService,
  createClientService,
  getClientsService,
  getClientByIdService,
  updateClientService,
  archiveClientService,
  requestRecordHistoryUpdateService
};
