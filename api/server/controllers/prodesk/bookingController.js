const {
  getPublicProfileService,
  getAvailableSlotsService,
  holdSlotService,
  confirmBookingService,
  verifyBookingPaymentService,
  getBookingSlotsService,
  lookupBookingClientService,
  createBookingSessionService,
  getPublicServicesService,
  getPublicBookingRequirementsService,
  sendBookingParentOtpService,
  verifyBookingParentOtpService
} = require('../../services/prodesk/bookingService');
const { convertDatesToIST } = require('../../utils/dateHelper');

const respond = (res, result) => {
  if (!result) return res.status(500).json({ status: false, code: 500, message: 'Internal server error', data: null });
  return res.status(result.code).json({ ...result, data: convertDatesToIST(result.data) });
};

class ProdeskBookingController {
  static async getPublicProfile(req, res) {
    try {
      const { slug } = req.body;
      if (!slug) return res.status(400).json({ status: false, code: 400, message: 'slug required', data: null });
      const result = await getPublicProfileService({ slug });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async getAvailableSlots(req, res) {
    try {
      const { slug, from, to, modality } = req.body;
      if (!slug) return res.status(400).json({ status: false, code: 400, message: 'slug required', data: null });
      const result = await getAvailableSlotsService({ slug, from, to, modality });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async holdSlot(req, res) {
    try {
      const { slug, date, time, modality } = req.body;
      if (!slug || !date || !time || !modality) {
        return res.status(400).json({ status: false, code: 400, message: 'slug, date, time and modality are required', data: null });
      }
      const result = await holdSlotService({ slug, date, time, modality });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async confirmBooking(req, res) {
    try {
      const { hold_token } = req.body;
      if (!hold_token) return res.status(400).json({ status: false, code: 400, message: 'hold_token required', data: null });
      const result = await confirmBookingService(req.body);
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async verifyBookingPayment(req, res) {
    try {
      const { hold_token, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
      if (!hold_token || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ status: false, code: 400, message: 'hold_token, razorpay_order_id, razorpay_payment_id, razorpay_signature are required', data: null });
      }
      const result = await verifyBookingPaymentService(req.body);
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async getBookingSlots(req, res) {
    try {
      const { slug, date, session_duration, modality } = req.body;
      if (!slug || !date || !session_duration) {
        return res.status(400).json({ status: false, code: 400, message: 'slug, date and session_duration are required', data: null });
      }
      const result = await getBookingSlotsService({ slug, date, session_duration, modality });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async getPublicServices(req, res) {
    try {
      return respond(res, await getPublicServicesService({ slug: req.body.slug }));
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async getPublicBookingRequirements(req, res) {
    try {
      const { slug, service_id, email } = req.body;
      return respond(res, await getPublicBookingRequirementsService({ slug, service_id, email }));
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async lookupBookingClient(req, res) {
    try {
      const { slug, email } = req.body;
      if (!slug || !email) {
        return res.status(400).json({ status: false, code: 400, message: 'slug and email are required', data: null });
      }
      const result = await lookupBookingClientService({ slug, email });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async sendBookingParentOtp(req, res) {
    try {
      const { slug, parent_name, parent_phone, parent_country_code, parent_email } = req.body;
      return respond(res, await sendBookingParentOtpService({ slug, parent_name, parent_phone, parent_country_code, parent_email, ip_address: req.ip }));
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async verifyBookingParentOtp(req, res) {
    try {
      const { slug, consent_id, otp } = req.body;
      return respond(res, await verifyBookingParentOtpService({ slug, consent_id, otp }));
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }

  static async createBookingSession(req, res) {
    try {
      const { slug, date, time, duration_min, modality, email, name, phone, country_code, concern, consent_accepted, age, parent_consent_id, service_id, intake_answers, slots } = req.body;
      if (!slug || !date || !time || !modality || !email) {
        return res.status(400).json({ status: false, code: 400, message: 'slug, date, time, modality and email are required', data: null });
      }
      const result = await createBookingSessionService({
        slug, date, time, duration_min, modality, email, name, phone, country_code, concern, consent_accepted, age, parent_consent_id, service_id, intake_answers, slots,
        ip_address: req.ip,
        user_agent: req.headers['user-agent']
      });
      return respond(res, result);
    } catch (e) {
      return res.status(500).json({ status: false, code: 500, message: e.message, data: null });
    }
  }
}

module.exports = ProdeskBookingController;
