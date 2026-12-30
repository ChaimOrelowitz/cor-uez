// /api/v1 - key-based access for Muse: read every case, upload documents
// into a case's slots, change a case's overall status (the admin's status
// dropdown), set the UEZ Enrollment step's status, mark a payment received
// (the admin's "Confirm payment"), which also emails the client the
// payment-received receipt, send the "UEZ application submitted" email, and
// get a one-time link that signs a browser in to PBS. No other edits; those
// are the only two emails the API sends.
//
// Data comes from the same loaders the admin uses (routes/uez.js), and stages,
// "My move / Waiting" and the dashboard counts from the same shared logic the
// admin sidebar uses (shared/caseLogic.mjs) - so the numbers always match.
//
// Every response is built from an explicit list of fields: owners' SSN and
// date of birth, the MyNJ password and security answer, and storage paths are
// never returned (the MyNJ login ID is), and a
// column added to the database later stays hidden until it's listed here.
const express = require('express');
const multer = require('multer');
const supabase = require('../db/supabase');
const uez = require('./uez');
const { logTemplateEmail } = require('./uezEmail');
const { issuePbsLoginLink, getMyNjLoginId, HOURLY_LIMIT } = require('../services/pbsLoginLinks');
const { safeSendApplicationEmail } = require('../services/uezEmail');
const { requireApiKey, rateLimit, accessLog, apiError } = require('../middleware/apiKeyAuth');

const caseLogicPromise = import('../shared/caseLogic.mjs');

const router = express.Router();
router.use(accessLog, requireApiKey, rateLimit);

// The six required-document slots, by the names the admin shows.
const SLOTS = [
  ['Certificate of Formation', 'formation'],
  ['BRC', 'brc'],
  ['Tax Clearance Letter', 'tax_clearance'],
  ['UEZ Pending Certification', 'uez_pending_certification'],
  ['UEZ Approval Email', 'uez_approval_email'],
  ['Signed LDC Application', 'ldc_application'],
];
const SLOT_BY_NAME = new Map(SLOTS.map(([name, type]) => [name.toLowerCase(), type]));
const SLOT_NAME_BY_TYPE = Object.fromEntries(SLOTS.map(([name, type]) => [type, name]));
const OTHER_TYPE_LABELS = { tax_clearance_issue: 'Tax clearance issue screenshot', supporting: 'Other / supporting' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BUSINESS_FIELDS = [
  'id', 'status', 'program_code', 'contact_email', 'contact_phone',
  'business_name_input', 'registered_business_name', 'brc_registered_name', 'has_dba', 'dba_name',
  'ein', 'business_description', 'year_founded', 'is_sole_proprietorship',
  'full_time_employees', 'part_time_employees', 'grant_amount_requested',
  'address_line1', 'address_line2', 'city', 'state', 'zip',
  'zone_identifier', 'zone_name', 'zone_eligible',
  'brc_status', 'brc_checked_at', 'brc_name_control', 'brc_nj_tax_id', 'brc_last_error', 'brc_data',
  'pbs_status', 'has_existing_pbs_account', 'pbs_account_created',
  'formation_review_status', 'uez_application_status', 'uez_application_submitted', 'uez_approval_review_status',
  'tax_clearance_good', 'tax_clearance_status', 'tax_clearance_recheck_requested_at',
  'payment_expected_amount', 'payment_requested_at',
  'ldc_approved_at', 'ldc_board_approved_at', 'ldc_board_meeting_date', 'ldc_status', 'ldc_linked', 'ldc_application_id',
  'submitted_at', 'created_at', 'updated_at',
];

function pick(object, fields) {
  return Object.fromEntries(fields.map((key) => [key, object?.[key] ?? null]));
}

// Per-slot state, same rules as the admin's Docs checklist: Formation and
// the UEZ Approval Email count only once approved in the admin.
function slotStates(row) {
  const types = new Set(row.document_types || []);
  return Object.fromEntries(SLOTS.map(([name, type]) => {
    let state = types.has(type) ? 'on file' : 'missing';
    if (type === 'formation') {
      if (!types.has(type)) state = row.is_sole_proprietorship ? 'not needed' : 'missing';
      else if (row.formation_review_status === 'approved') state = 'on file';
      else state = row.formation_review_status === 'rejected' ? 'rejected' : 'needs review';
    }
    if (type === 'uez_approval_email' && types.has(type)) {
      if (row.uez_approval_review_status === 'approved') state = 'on file';
      else state = row.uez_approval_review_status === 'rejected' ? 'rejected' : 'needs review';
    }
    return [name, state];
  }));
}

function summarize(row, logic) {
  const incomplete = logic.isIncompleteSignup(row);
  const slots = slotStates(row);
  const states = Object.values(slots);
  const owner = (row.owners_search || [])[0];
  return {
    id: row.id,
    name: logic.displayBusinessName(row),
    program: logic.programLabel(row.program_code),
    contact_name: owner ? [owner.first_name, owner.last_name].filter(Boolean).join(' ') || null : null,
    contact_email: row.contact_email || null,
    contact_phone: row.contact_phone || null,
    status: row.status || 'not_started',
    status_label: logic.ROW_STATUS_LABELS[logic.toGroup(row)],
    // The admin sidebar's section ("Needs TC", "Awaiting LDC", ...) and block.
    stage: incomplete ? 'Not completed signup' : logic.sidebarSection(row),
    turn: incomplete ? 'incomplete_signup' : logic.sidebarBlock(row),
    documents: slots,
    docs_filed: states.filter((s) => s === 'on file' || s === 'not needed').length,
    docs_total: SLOTS.length,
    missing_slots: Object.keys(slots).filter((name) => slots[name] === 'missing' || slots[name] === 'rejected'),
    needs_review_slots: Object.keys(slots).filter((name) => slots[name] === 'needs review'),
    payment_status: row.payment_status || 'not_paid',
    payment_amount: row.payment_amount ?? row.payment_expected_amount ?? null,
    ldc_board_meeting_date: row.ldc_board_meeting_date || null,
    ldc_board_approved_at: row.ldc_board_approved_at || null,
    submitted_at: row.submitted_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

function documentOut(doc, application) {
  const reviewStatus = doc.document_type === 'formation' ? application.formation_review_status
    : doc.document_type === 'uez_approval_email' ? application.uez_approval_review_status
    : null;
  return {
    id: doc.id,
    slot: SLOT_NAME_BY_TYPE[doc.document_type] || OTHER_TYPE_LABELS[doc.document_type] || doc.document_type,
    document_type: doc.document_type,
    filename: doc.filename,
    source: doc.source,
    status: doc.status,
    review_status: reviewStatus || null,
    mime_type: doc.metadata?.mimeType || null,
    size: doc.metadata?.size ?? null,
    uploaded_at: doc.created_at,
  };
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error('[api-v1] error:', err.message);
      apiError(res, 500, 'server_error', 'Something went wrong on the server.');
    }
  };
}

function badId(res) {
  return apiError(res, 404, 'not_found', 'No business with that id.');
}

router.get('/dashboard', wrap(async (_req, res) => {
  const [logic, rows] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationRows()]);
  const active = rows.filter((row) => !logic.isIncompleteSignup(row));
  const blocks = { call_state: 0, mine: 0, waiting: 0, done: 0, cancelled: 0 };
  const byStage = Object.fromEntries(logic.SECTION_ORDER.map((section) => [section, 0]));
  for (const row of active) {
    blocks[logic.sidebarBlock(row)] += 1;
    byStage[logic.sidebarSection(row)] = (byStage[logic.sidebarSection(row)] || 0) + 1;
  }
  res.json({
    total: rows.length,
    submitted_cases: active.length,
    incomplete_signups: rows.length - active.length,
    call_state: blocks.call_state,
    my_move: blocks.mine,
    waiting_on_applicant_or_state: blocks.waiting,
    complete: blocks.done,
    cancelled: blocks.cancelled,
    by_stage: byStage,
    generated_at: new Date().toISOString(),
  });
}));

router.get('/businesses', wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const offset = req.query.cursor ? parseInt(req.query.cursor, 10) : 0;
  if (!Number.isInteger(offset) || offset < 0) return apiError(res, 400, 'bad_cursor', 'Invalid cursor.');

  const [logic, rows] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationRows()]);
  let list = rows.map((row) => summarize(row, logic));
  const stage = String(req.query.stage || '').trim().toLowerCase();
  const status = String(req.query.status || '').trim().toLowerCase();
  const turn = String(req.query.turn || '').trim().toLowerCase();
  if (stage) list = list.filter((b) => b.stage.toLowerCase() === stage);
  if (status) list = list.filter((b) => b.status === status || b.status_label.toLowerCase() === status);
  if (turn) list = list.filter((b) => b.turn === turn);

  const page = list.slice(offset, offset + limit);
  const next = offset + limit < list.length ? String(offset + limit) : null;
  res.json({ businesses: page, total: list.length, next_cursor: next });
}));

router.get('/businesses/:id', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const [logic, detail] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationDetail(req.params.id, { includeSensitive: false })]);
  if (!detail) return badId(res);

  const application = detail.application;
  // A login that can't be read shouldn't take the whole case down with it.
  const myNjLoginId = await getMyNjLoginId(application.id).catch((err) => {
    console.error('[api-v1] MyNJ login ID unavailable:', err.message);
    return null;
  });
  // Shape it like a list row so the summary uses the exact same logic.
  const row = {
    ...application,
    process_steps: detail.processSteps || [],
    owners_search: (detail.owners || []).map((o) => ({ first_name: o.firstName, last_name: o.lastName, phone: o.phone })),
  };

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ...summarize(row, logic),
    business: pick(application, BUSINESS_FIELDS),
    // The ID only, never the password.
    mynj_login_id: myNjLoginId,
    // No SSN or date of birth, ever.
    owners: (detail.owners || []).map((o) => ({
      id: o.id,
      order: o.ownerOrder,
      title: o.title,
      first_name: o.firstName,
      last_name: o.lastName,
      position_title: o.positionTitle,
      email: o.email,
      phone: o.phone,
      ownership_percent: o.ownershipPercent,
      address_line1: o.addressLine1,
      address_line2: o.addressLine2,
      city: o.city,
      state: o.state,
      zip: o.zip,
    })),
    document_files: (detail.documents || []).map((doc) => documentOut(doc, application)),
    payments: (detail.payments || []).map((p) => pick(p, [
      'id', 'amount', 'status', 'payment_date', 'payment_method', 'reference', 'notes', 'refund_amount', 'refunded_at', 'created_at',
    ])),
    process_steps: (detail.processSteps || []).map((s) => pick(s, [
      'step_key', 'state', 'waiting_on', 'waiting_since', 'waiting_reason', 'manual_note', 'updated_at', 'updated_by_name',
    ])),
    activity: (detail.statusEvents || []).map((e) => ({
      status: e.status,
      label: e.label,
      message: e.message,
      visible_to_client: e.visible_to_applicant,
      at: e.created_at,
    })),
    notes: (detail.notes || []).map((n) => pick(n, ['id', 'body', 'author_name', 'created_at', 'updated_at'])),
    // Client email history; attachment links are signed and expire in an hour.
    messages: detail.messages || [],
  });
}));

// A short-lived link to download one document file.
router.get('/businesses/:id/documents/:documentId/file', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.documentId)) {
    return apiError(res, 404, 'not_found', 'No such document.');
  }
  const { data: doc, error } = await supabase.from('uez_documents')
    .select('id, storage_path, filename')
    .eq('id', req.params.documentId)
    .eq('application_id', req.params.id)
    .maybeSingle();
  if (error) throw error;
  if (!doc) return apiError(res, 404, 'not_found', 'No such document.');
  const expiresIn = 600;
  const { data, error: signError } = await supabase.storage.from(uez.DOCUMENT_BUCKET).createSignedUrl(doc.storage_path, expiresIn);
  if (signError) throw signError;
  res.json({ filename: doc.filename, url: data.signedUrl, expires_at: new Date(Date.now() + expiresIn * 1000).toISOString() });
}));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });

function receiveFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return apiError(res, 400, 'file_too_large', 'Files can be at most 12 MB.');
    return apiError(res, 400, 'bad_upload', err.message);
  });
}

// Upload a file into one of the six slots. Same as an admin upload: the file
// is added (the latest one in a slot is the one that counts; nothing is
// deleted), and the same follow-ups run - e.g. Formation and the UEZ Approval
// Email go back to "needs review", a Pending Certification marks UEZ as
// applied, and the case activity gets an entry.
router.post('/businesses/:id/documents', receiveFile, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const documentType = SLOT_BY_NAME.get(String(req.body?.slot || '').trim().toLowerCase());
  if (!documentType) {
    return apiError(res, 400, 'bad_slot', `slot must be one of: ${SLOTS.map(([name]) => name).join(', ')}.`);
  }
  if (!req.file) return apiError(res, 400, 'missing_file', 'Send the file in a multipart field named "file".');
  const isEmailFile = /\.eml$/i.test(req.file.originalname) && ['message/rfc822', 'application/octet-stream'].includes(req.file.mimetype);
  if (!uez.ALLOWED_MIME_TYPES.has(req.file.mimetype) && !isEmailFile) {
    return apiError(res, 400, 'bad_file_type', 'Upload a PDF, .eml email file, JPG, PNG or WebP.');
  }

  const { data: application, error } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);

  const doc = await uez.saveUploadedDocument(application, req.file, documentType, {
    source: 'admin_upload',
    metadata: { uploadedBy: 'muse_api' },
  });
  const { data: fresh } = await supabase.from('uez_applications').select('*').eq('id', application.id).maybeSingle();
  res.status(201).json(documentOut(doc, fresh || application));
}));

// Change a case's overall status - the same six choices as the status
// dropdown on the admin case page, with the same effects: the client's
// activity shows "Application updated", and no email is sent.
const STATUSES = ['not_started', 'in_progress', 'ready_for_submission', 'applied', 'call_state', 'cancelled'];

router.post('/businesses/:id/status', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!STATUSES.includes(status)) {
    return apiError(res, 400, 'bad_status', `status must be one of: ${STATUSES.join(', ')}.`);
  }

  const { data: application, error } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);

  await uez.setApplicationStatus(application, status, {});
  const [logic, rows] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationRows()]);
  const row = rows.find((r) => r.id === application.id);
  res.json(summarize(row, logic));
}));

// Mark the case's payment as received - same as the admin's "Confirm
// payment": the latest payment becomes "paid" (or one is created), the
// payment step is cleared, and the client's activity shows "Client payment
// recorded". Then the "Payment received" email template goes to the client,
// unless send_email is false. The email is sent once per payment: calling
// this again does not email the client a second time.
//
// Optional body: amount (defaults to the expected amount, $500), payment_date
// (YYYY-MM-DD, defaults to today), payment_method, reference, notes,
// send_email (default true).
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.post('/businesses/:id/payment-received', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const body = req.body || {};
  if (body.amount !== undefined && body.amount !== null) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount < 0) return apiError(res, 400, 'bad_amount', 'amount must be a number, 0 or more.');
  }
  if (body.payment_date && !DATE_RE.test(String(body.payment_date))) {
    return apiError(res, 400, 'bad_date', 'payment_date must look like YYYY-MM-DD.');
  }
  const sendEmail = body.send_email !== false && String(body.send_email).toLowerCase() !== 'false';

  const { data: application, error } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);

  const payment = await uez.recordPayment(application, {
    status: 'paid',
    amount: body.amount ?? undefined,
    paymentDate: body.payment_date || undefined,
    paymentMethod: body.payment_method,
    reference: body.reference,
    notes: body.notes,
  });

  let email = { sent: false, skipped: true, reason: 'send_email_false' };
  if (sendEmail) {
    if (!application.contact_email) {
      email = { sent: false, skipped: true, reason: 'no_contact_email' };
    } else {
      const result = await safeSendApplicationEmail(application, 'payment_received', {
        mode: 'manual',
        dedupeKey: `payment_received:${payment.id}`,
      });
      email = result.sent && !result.skipped
        ? { sent: true, to: application.contact_email }
        : result.reason === 'duplicate'
          ? { sent: false, skipped: true, reason: 'already_sent' }
          : { sent: false, skipped: !!result.skipped, reason: result.reason || 'send_failed', error: result.error || null };
    }
  }

  const [logic, rows] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationRows()]);
  const row = rows.find((r) => r.id === application.id);
  res.json({
    business: summarize(row, logic),
    payment: pick(payment, ['id', 'amount', 'status', 'payment_date', 'payment_method', 'reference', 'notes', 'created_at']),
    email,
  });
}));

// A one-time link that signs a browser in to PBS as this business, without
// the password passing through the API. login_id says which account it is.
router.post('/businesses/:id/pbs-login-link', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const { data: application, error } = await supabase.from('uez_applications').select('id').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);

  const result = await issuePbsLoginLink(application.id);
  if (result.error === 'no_mynj_credentials') {
    // Flat "error" string, unlike the rest of this API: that's the format
    // Muse's spec asks for here.
    return res.status(404).json({ error: 'no_mynj_credentials', message: 'This business has no MyNJ login on file.' });
  }
  if (result.error === 'rate_limited') {
    return apiError(res, 429, 'rate_limited', `Limit is ${HOURLY_LIMIT} PBS login links per business per hour.`);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(result.link);
}));

// Send the "UEZ application submitted" email - same template and activity
// entry as the admin's button. Sent once per case, counting sends from the
// admin too, unless force is true.
//
// Optional body: to (defaults to the case's contact email), force.
const SUBMITTED_TEMPLATE = 'uez_application_submitted';
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

router.post('/businesses/:id/send-uez-submitted-email', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const body = req.body || {};
  const force = body.force === true;
  if (body.to != null && !EMAIL_RE.test(String(body.to).trim())) {
    return apiError(res, 400, 'bad_recipient', 'to must be one email address.');
  }

  const { data: application, error } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);
  const to = String(body.to || application.contact_email || '').trim().toLowerCase();
  if (!to) return apiError(res, 400, 'no_contact_email', 'This business has no contact email. Send one in "to".');

  if (!force) {
    const { data: earlier, error: logError } = await supabase.from('uez_email_log')
      .select('sent_at')
      .eq('application_id', application.id)
      .eq('template_key', SUBMITTED_TEMPLATE)
      .eq('status', 'sent')
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (logError) throw logError;
    if (earlier) return res.json({ sent: false, reason: 'already_sent', sent_at: earlier.sent_at });
  }

  const result = await safeSendApplicationEmail(application, SUBMITTED_TEMPLATE, {
    mode: 'manual',
    recipient: to,
    // Stops two simultaneous calls from both sending.
    dedupeKey: force ? null : `${SUBMITTED_TEMPLATE}:${application.id}`,
  });
  if (result.reason === 'duplicate') {
    return res.json(result.sent
      ? { sent: false, reason: 'already_sent', sent_at: result.log?.sent_at || null }
      : { sent: false, reason: 'send_in_progress' });
  }
  await logTemplateEmail(application, SUBMITTED_TEMPLATE, result, null);
  if (!result.sent) {
    return res.status(502).json({ sent: false, reason: result.reason || 'send_failed', error: { code: result.reason || 'send_failed', message: result.error || 'The email was not sent.' } });
  }
  res.json({ sent: true, to: result.log.recipient, subject: result.log.subject });
}));

// Set the UEZ Enrollment step - the same three choices as the chips on the
// admin's UEZ Enrollment tab, with the same effects. The admin has no
// "denied" state, so it's refused rather than recorded as something else.
const UEZ_ENROLLMENT_STATES = { not_started: 'not_started', applied_waiting: 'in_progress', approved: 'complete' };

router.post('/businesses/:id/uez-enrollment', wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return badId(res);
  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!Object.hasOwn(UEZ_ENROLLMENT_STATES, status)) {
    return apiError(res, 400, 'bad_status', `status must be one of: ${Object.keys(UEZ_ENROLLMENT_STATES).join(', ')}.`);
  }

  const { data: application, error } = await supabase.from('uez_applications').select('id').eq('id', req.params.id).maybeSingle();
  if (error) throw error;
  if (!application) return badId(res);

  // The admin's chips keep the step's note, so this does too.
  const { data: step, error: stepError } = await supabase.from('uez_process_steps')
    .select('manual_note').eq('application_id', application.id).eq('step_key', 'uez_enrollment').maybeSingle();
  if (stepError) throw stepError;
  await uez.setProcessStep(application.id, 'uez_enrollment', {
    state: UEZ_ENROLLMENT_STATES[status],
    manualNote: step?.manual_note || null,
  });

  const [logic, rows] = await Promise.all([caseLogicPromise, uez.loadAdminApplicationRows()]);
  const row = rows.find((r) => r.id === application.id);
  res.json(summarize(row, logic));
}));

router.use((_req, res) => apiError(res, 404, 'not_found', 'No such endpoint.'));

module.exports = router;
