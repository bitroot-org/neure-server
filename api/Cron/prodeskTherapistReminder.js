const { waNumber } = require('../server/utils/phone');
const cron = require('node-cron');
const db = require('../config/db');
const NotificationService = require('../server/services/notificationsAndAnnouncements/notificationService');
const { formatISTWallClock } = require('../server/utils/dateHelper');

// Runs every minute — reminds therapists ~15 minutes before their next
// session via email + WhatsApp (the first minute a session is 15 minutes away or less, and not later than 5 minutes before). `therapist_reminder_sent_at` dedupes so a
// session already reminded (or caught in an earlier/overlapping tick) is
// never reminded twice.
const sendTherapistSessionReminders = async () => {
  try {
    const [sessions] = await db.query(
      `SELECT ps.id, ps.starts_at, ps.modality, ps.meet_url,
              CONCAT(cu.first_name, ' ', cu.last_name) AS client_name,
              CONCAT(tu.first_name, ' ', tu.last_name) AS therapist_name,
              tu.email AS therapist_email, tu.phone AS therapist_phone, tu.country_code AS therapist_country_code,
              COALESCE(tb.brand_name, CONCAT(tu.first_name, ' ', tu.last_name)) AS clinic_name
       FROM prodesk_sessions ps
       JOIN prodesk_clients pc ON pc.id = ps.client_id
       JOIN users cu ON cu.user_id = pc.user_id
       JOIN therapists t ON t.id = ps.therapist_id
       JOIN users tu ON tu.user_id = t.user_id
       LEFT JOIN therapist_branding tb ON tb.therapist_id = t.id
       WHERE ps.status = 'scheduled'
         AND ps.therapist_reminder_sent_at IS NULL
         AND TIMESTAMPDIFF(MINUTE, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), ps.starts_at) BETWEEN 5 AND 15`,   // a 10-minute window, like the client reminder: a busy moment or a restart cannot make it skip one
      []
    );

    if (!sessions.length) return;

    for (const s of sessions) {
      const sessionTime = formatISTWallClock(s.starts_at);

      if (s.therapist_email) {
        await NotificationService.sendTherapistSessionReminderEmail({
          toEmail: s.therapist_email,
          toName: s.therapist_name,
          clientName: s.client_name,
          sessionTime,
          meetUrl: s.meet_url || null,
          clinicName: s.clinic_name,
          meta: { session_id: s.id, type: 'therapist_reminder' }
        });
      }

      if (s.therapist_phone) {
        const phone_e164 = waNumber(s.therapist_country_code, s.therapist_phone);
        // 'therapist_session_reminder' is not an actually-registered MSG91
        // template (confirmed via the template dashboard — it silently never
        // delivers), so this reuses the real, approved 'session_scheduled'
        // template instead. Recipient's own name goes first (body_1), same
        // convention as the client-facing sends.
        await NotificationService.sendWhatsAppNotification({
          to: phone_e164,
          templateName: 'session_scheduled',
          variables: [s.therapist_name, s.client_name, sessionTime, s.meet_url || 'N/A'],
          meta: { session_id: s.id, type: 'therapist_reminder' }
        });
      }

      await db.query(
        'UPDATE prodesk_sessions SET therapist_reminder_sent_at = NOW() WHERE id = ?',
        [s.id]
      );
    }

    console.log(`[Cron] prodeskTherapistReminder: reminded ${sessions.length} therapist(s)`);
  } catch (error) {
    console.error('[Cron] prodeskTherapistReminder error:', error.message);
  }
};

const initProdeskTherapistReminder = () => {
  cron.schedule('* * * * *', sendTherapistSessionReminders);
};

module.exports = initProdeskTherapistReminder;
module.exports.run = sendTherapistSessionReminders; // exposed for tests
