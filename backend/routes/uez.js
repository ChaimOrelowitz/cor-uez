const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { chromium } = require('playwright');
const supabase = require('../db/supabase');
const { requireUezAuth, requireUezAdmin } = require('../middleware/uezAuth');
const { encryptText, decryptText } = require('../utils/uezCrypto');
const { verifyMyNjLogin, USER_FIXABLE_CODES, MYNJ_CHECK_MESSAGES } = require('../services/myNjVerify');
const { decryptCredential, ensureMyNjCredentials } = require('../services/uezMyNj');
const { safeSendApplicationEmail, ensureTemplateExists } = require('../services/uezEmail');
const { clearExplicitProcessStep } = require('../services/uezProcessSteps');
const { clean, formatAddress, checkZone, resolveBrcAddress, identityPatch, logIdentityChanges } = require('../services/businessIdentity');
const { syncGmail, listCaseMessages, gmailConfigured, getCaseMessage } = require('../services/gmail');
const { syncLdcApprovals, ldcRecordFor, cachedLdcRecord, APPROVED_STATUS: LDC_APPROVED_STATUS, LINKED_STATUS: LDC_LINKED_STATUS } = require('../services/ldcApprovals');

const router = express.Router();
router.use('/brc', require('./uezBrc'));
router.use('/email', require('./uezEmail'));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

const DOCUMENT_BUCKET = 'uez-documents';

// Grandfather clause: only applications created from this date onward are
// required to provide their own BRC before submitting. Anything started
// earlier never saw the wizard's BRC step, so it's exempt. Keep this in sync
// with the identical constant in src/App.jsx.
const BRC_REQUIRED_SINCE = new Date('2026-09-06T00:00:00Z');

const DEFAULT_HOME_STATS = { applicationsSubmitted: 0, grantsLeft: 0 };

const DEFAULT_SIGNUP_LAYOUT = {
  account: ['email', 'password'],
  business: ['businessName', 'businessDescription', 'ein', 'yearFounded', 'hasDba', 'dbaName', 'fullTimeEmployees', 'partTimeEmployees'],
  ownerCore: ['title', 'firstName', 'lastName', 'email', 'phone', 'dob', 'ssn', 'ownershipPercent'],
  ownerAddress: ['addressLine1', 'addressLine2', 'city', 'state', 'zip'],
  documents: ['formation', 'soleProp', 'brc', 'pbsAccount', 'supporting'],
  widths: {
    account: { email: 1, password: 1 },
    business: { businessName: 2, businessDescription: 2, ein: 1, yearFounded: 1, hasDba: 1, dbaName: 1, fullTimeEmployees: 1, partTimeEmployees: 1 },
    ownerCore: { title: 1, firstName: 1, lastName: 1, email: 1, phone: 1, dob: 1, ssn: 1, ownershipPercent: 1 },
    ownerAddress: { addressLine1: 1, addressLine2: 1, city: 1, state: 1, zip: 1 },
    documents: { formation: 2, soleProp: 2, brc: 2, pbsAccount: 2, supporting: 2 }
  }
};

// A layout item is normally a field-key string. An admin can also insert a
// section break via the Signup Layout editor - stored as {break:true, id,
// line} instead of a string, since it isn't a real field and shouldn't be
// checked against DEFAULT_SIGNUP_LAYOUT's fixed field set below.
function isBreakItem(item) {
  return item && typeof item === 'object' && item.break === true;
}

function validateSignupLayout(layout) {
  const clean = { widths: {} };
  for (const [group, defaults] of Object.entries(DEFAULT_SIGNUP_LAYOUT)) {
    if (group === 'widths') continue;
    const receivedRaw = Array.isArray(layout?.[group]) ? layout[group] : defaults;
    const received = receivedRaw.map((item) => (isBreakItem(item)
      ? { break: true, id: String(item.id || '').slice(0, 40) || `brk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, line: item.line !== false }
      : item));
    const fieldKeys = received.filter((item) => !isBreakItem(item));
    if (fieldKeys.length !== defaults.length || new Set(fieldKeys).size !== defaults.length || fieldKeys.some((key) => !defaults.includes(key))) {
      throw new Error(`Invalid signup layout for ${group}. Fields can only be reordered within their existing page.`);
    }
    clean[group] = received;
    clean.widths[group] = {};
    for (const key of defaults) {
      const requested = Number(layout?.widths?.[group]?.[key]);
      clean.widths[group][key] = requested === 2 ? 2 : requested === 1 ? 1 : (DEFAULT_SIGNUP_LAYOUT.widths[group][key] || 1);
    }
  }
  return clean;
}
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'message/rfc822'
]);

function normalizeEin(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 9);
}

function assertOwnership(owners) {
  if (!Array.isArray(owners) || owners.length === 0) throw new Error('At least one owner is required');
  const total = owners.reduce((sum, owner) => sum + (Number(owner.ownershipPercent) || 0), 0);
  if (Math.abs(total - 100) > 0.001) throw new Error(`Ownership percentages must total exactly 100%; received ${total}%`);
}

function safeFilename(value) {
  const cleaned = String(value || 'document')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned.slice(0, 120) || 'document';
}

async function getOwnedApplication(applicationId, user) {
  let query = supabase.from('uez_applications').select('*').eq('id', applicationId);
  if (user.role !== 'admin') query = query.eq('applicant_user_id', user.id);
  const { data, error } = await query.single();
  if (error || !data) return null;
  return data;
}

async function addStatusEvent(applicationId, status, label, message, userId, visible = true) {
  const { error } = await supabase.from('uez_status_events').insert({
    application_id: applicationId,
    status,
    label,
    message,
    visible_to_applicant: visible,
    created_by: userId || null
  });
  if (error) throw error;
}

async function getApplicationBundle(application, user) {
  const [ownersResult, docsResult, eventsResult, paymentsResult] = await Promise.all([
    supabase.from('uez_owners')
      .select('id, owner_order, honorific_title, first_name, last_name, email, phone, ownership_percent, position_title, address_line1, address_line2, city, state, zip')
      .eq('application_id', application.id)
      .order('owner_order'),
    supabase.from('uez_documents')
      .select('id, document_type, filename, source, status, metadata, created_at')
      .eq('application_id', application.id)
      .order('created_at'),
    supabase.from('uez_status_events')
      .select('id, status, label, message, visible_to_applicant, created_at')
      .eq('application_id', application.id)
      .order('created_at'),
    supabase.from('uez_payments')
      .select('id, amount, payment_date, payment_method, status, refund_amount, refunded_at, created_at')
      .eq('application_id', application.id)
      .order('created_at')
  ]);

  if (ownersResult.error) throw ownersResult.error;
  if (docsResult.error) throw docsResult.error;
  if (eventsResult.error) throw eventsResult.error;
  if (paymentsResult.error) throw paymentsResult.error;

  const payments = paymentsResult.data || [];
  const isAdmin = user.role === 'admin';
  // Payment is now the penultimate step, requested only when an admin is
  // ready - the client gets none of the narrative "here's how far along you
  // are" detail until it's actually paid, only the bare "please upload X"
  // prompts the App.jsx portal still needs to keep asking for what it needs.
  // Stripped server-side, not just hidden in the UI, since a client with dev
  // tools open could otherwise still read this off the network response.
  const paid = payments[payments.length - 1]?.status === 'paid';
  const statusEvents = isAdmin
    ? (eventsResult.data || [])
    : paid
      ? (eventsResult.data || []).filter((event) => event.visible_to_applicant)
      : [];

  return {
    application,
    owners: ownersResult.data || [],
    documents: docsResult.data || [],
    statusEvents,
    payments
  };
}

router.post('/signup', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true
    });
    if (error) throw error;
    res.status(201).json({ id: data.user?.id || null, email });
  } catch (err) {
    const message = /already|registered|exists/i.test(err.message || '') ? 'An account already exists for this email. Sign in instead.' : err.message;
    res.status(400).json({ error: message });
  }
});

router.get('/signup-layout', async (_req, res) => {
  try {
    const { data, error } = await supabase.from('uez_signup_layout').select('layout').eq('id', 'default').maybeSingle();
    if (error) throw error;
    res.json({ layout: validateSignupLayout(data?.layout || DEFAULT_SIGNUP_LAYOUT) });
  } catch (err) {
    res.json({ layout: DEFAULT_SIGNUP_LAYOUT });
  }
});

// The two homepage "ticker" numbers (applications submitted / grants left) -
// manually set by an admin for now, shown to every anonymous visitor on the
// service-intro screen. Same public-GET/admin-PUT shape as signup-layout
// above, single row keyed id='default' in uez_home_stats.
router.get('/home-stats', async (_req, res) => {
  try {
    const { data, error } = await supabase.from('uez_home_stats').select('applications_submitted, grants_left').eq('id', 'default').maybeSingle();
    if (error) throw error;
    res.json({
      applicationsSubmitted: data?.applications_submitted ?? DEFAULT_HOME_STATS.applicationsSubmitted,
      grantsLeft: data?.grants_left ?? DEFAULT_HOME_STATS.grantsLeft
    });
  } catch (err) {
    res.json(DEFAULT_HOME_STATS);
  }
});

router.use(requireUezAuth);


router.put('/admin/signup-layout', requireUezAdmin, async (req, res) => {
  try {
    const layout = validateSignupLayout(req.body?.layout);
    const { data, error } = await supabase.from('uez_signup_layout')
      .upsert({ id: 'default', layout, updated_at: new Date().toISOString() }, { onConflict: 'id' })
      .select('layout, updated_at').single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/admin/home-stats', requireUezAdmin, async (req, res) => {
  try {
    const applicationsSubmitted = Number(req.body?.applicationsSubmitted);
    const grantsLeft = Number(req.body?.grantsLeft);
    if (!Number.isFinite(applicationsSubmitted) || applicationsSubmitted < 0) {
      return res.status(400).json({ error: 'Applications submitted must be a non-negative number.' });
    }
    if (!Number.isFinite(grantsLeft) || grantsLeft < 0) {
      return res.status(400).json({ error: 'Grants left must be a non-negative number.' });
    }
    const { data, error } = await supabase.from('uez_home_stats')
      .upsert({
        id: 'default',
        applications_submitted: Math.round(applicationsSubmitted),
        grants_left: Math.round(grantsLeft),
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' })
      .select('applications_submitted, grants_left, updated_at')
      .single();
    if (error) throw error;
    res.json({ applicationsSubmitted: data.applications_submitted, grantsLeft: data.grants_left, updatedAt: data.updated_at });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/signup-layout/reset', requireUezAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabase.from('uez_signup_layout')
      .upsert({ id: 'default', layout: DEFAULT_SIGNUP_LAYOUT, updated_at: new Date().toISOString() }, { onConflict: 'id' })
      .select('layout, updated_at').single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/whoami', (req, res) => {
  res.json({ id: req.user.id, email: req.user.email, role: req.user.role });
});

router.get('/me', async (req, res) => {
  try {
    const { data, error } = await supabase.from('uez_applications')
      .select('*')
      .eq('applicant_user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/applications', async (req, res) => {
  try {
    const body = req.body || {};
    const payload = {
      applicant_user_id: req.user.id,
      contact_email: body.contactEmail || req.user.email || null,
      contact_phone: body.contactPhone || null,
      business_name_input: body.businessName || null,
      address_line1: body.addressLine1 || body.address || null,
      address_line2: body.addressLine2 || null,
      city: body.city || null,
      state: body.state || 'NJ',
      zip: body.zip || null,
      zone_identifier: body.zoneIdentifier || null,
      zone_name: body.zoneName || null,
      zone_eligible: body.zoneEligible === true,
      program_code: body.programCode || null,
      grant_amount_requested: body.programCode === 'lakewood_technology_grant' ? 5000 : null,
      status: 'in_progress'
    };

    const { data, error } = await supabase.from('uez_applications').insert(payload).select('*').single();
    if (error) throw error;
    res.status(201).json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/applications/:id/business', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const body = req.body || {};
    const ein = normalizeEin(body.ein);
    const patch = {
      business_name_input: body.businessName ?? application.business_name_input,
      business_description: body.businessDescription ?? application.business_description,
      ein: ein || application.ein,
      year_founded: body.yearFounded === '' || body.yearFounded == null ? application.year_founded : Number(body.yearFounded),
      is_sole_proprietorship: body.isSoleProprietorship == null
        ? application.is_sole_proprietorship
        : body.isSoleProprietorship === true,
      full_time_employees: body.fullTimeEmployees === '' || body.fullTimeEmployees == null
        ? application.full_time_employees
        : Number(body.fullTimeEmployees),
      part_time_employees: body.partTimeEmployees === '' || body.partTimeEmployees == null
        ? application.part_time_employees
        : Number(body.partTimeEmployees),
      has_dba: body.hasDba == null ? application.has_dba : body.hasDba === true,
      dba_name: body.hasDba === true ? (String(body.dbaName || '').trim() || null) : (body.hasDba === false ? null : application.dba_name),
      grant_amount_requested: application.grant_amount_requested ?? (application.program_code === 'lakewood_technology_grant' ? 5000 : null),
      contact_phone: body.contactPhone ?? application.contact_phone,
      updated_at: new Date().toISOString()
    };

    if (!String(patch.business_name_input || '').trim()) throw new Error('Business name is required.');
    if (!String(patch.business_description || '').trim()) throw new Error('Business description is required.');
    if (normalizeEin(patch.ein).length !== 9) throw new Error('A 9-digit EIN is required.');
    if (!Number.isInteger(patch.year_founded) || String(patch.year_founded).length !== 4) throw new Error('A 4-digit year founded is required.');
    if (typeof patch.is_sole_proprietorship !== 'boolean') throw new Error('Please answer whether the business is a sole proprietorship.');
    if (!Number.isInteger(patch.full_time_employees) || patch.full_time_employees < 0) throw new Error('Full-time employees is required and cannot be negative.');
    if (!Number.isInteger(patch.part_time_employees) || patch.part_time_employees < 0) throw new Error('Part-time employees is required and cannot be negative.');
    if (typeof patch.has_dba !== 'boolean') throw new Error('Please answer whether the business has a DBA.');
    if (patch.has_dba === true && !patch.dba_name) throw new Error('DBA name is required when the business has a DBA.');

    const { data, error } = await supabase.from('uez_applications')
      .update(patch)
      .eq('id', application.id)
      .select('*')
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/applications/:id/owners', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const owners = req.body?.owners || [];
    assertOwnership(owners);

    const rows = owners.map((owner, index) => ({
      application_id: application.id,
      owner_order: index + 1,
      honorific_title: String(owner.title || '').trim(),
      first_name: String(owner.firstName || '').trim(),
      last_name: String(owner.lastName || '').trim(),
      email: owner.email || null,
      phone: owner.phone || null,
      ownership_percent: Number(owner.ownershipPercent),
      position_title: String(owner.positionTitle || (owners.length === 1 ? 'Owner' : 'Partner')).trim(),
      address_line1: owner.addressLine1 || null,
      address_line2: owner.addressLine2 || null,
      city: owner.city || null,
      state: owner.state || null,
      zip: owner.zip || null,
      dob_enc: encryptText(owner.dob),
      ssn_enc: encryptText(String(owner.ssn || '').replace(/\D/g, '')),
      updated_at: new Date().toISOString()
    }));

    if (req.user.role !== 'admin' && rows.some((row) => !row.honorific_title)) throw new Error('Each owner requires a title.');
    if (rows.some((row) => !row.first_name || !row.last_name)) throw new Error('Each owner requires a first and last name.');
    if (owners.some((owner) => !/^\S+@\S+\.\S+$/.test(String(owner.email || '').trim()))) {
      throw new Error('Each owner requires a valid email address.');
    }
    if (owners.some((owner) => String(owner.phone || '').replace(/\D/g, '').length !== 10)) {
      throw new Error('Each owner requires a 10-digit phone number.');
    }
    if (owners.some((owner) => !String(owner.dob || '').trim())) {
      throw new Error('Each owner requires a date of birth.');
    }
    if (owners.some((owner) => String(owner.ssn || '').replace(/\D/g, '').length !== 9)) {
      throw new Error('Each owner requires a 9-digit SSN.');
    }
    if (owners.some((owner) => !(Number(owner.ownershipPercent) > 0))) {
      throw new Error('Each owner requires an ownership percentage greater than zero.');
    }
    if (owners.some((owner) => !String(owner.addressLine1 || '').trim() || !String(owner.city || '').trim() || !/^[A-Za-z]{2}$/.test(String(owner.state || '').trim()) || !/^\d{5}$/.test(String(owner.zip || '').trim()))) {
      throw new Error('Each owner requires a complete home address: street, city, 2-letter state, and 5-digit ZIP. Address Line 2 is optional.');
    }

    const { error: deleteError } = await supabase.from('uez_owners').delete().eq('application_id', application.id);
    if (deleteError) throw deleteError;

    const { data, error } = await supabase.from('uez_owners')
      .insert(rows)
      .select('id, owner_order, honorific_title, first_name, last_name, email, phone, ownership_percent, position_title, address_line1, address_line2, city, state, zip, created_at, updated_at')
      .order('owner_order');
    if (error) throw error;

    const primaryPhone = rows[0]?.phone || null;
    if (primaryPhone && primaryPhone !== application.contact_phone) {
      const { error: phoneError } = await supabase.from('uez_applications')
        .update({ contact_phone: primaryPhone, updated_at: new Date().toISOString() })
        .eq('id', application.id);
      if (phoneError) throw phoneError;
    }

    res.json(data || []);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// What happens when a document of a given type lands on a case - shared by
// uploads and by filing an email attachment, so both move the case the same way.
async function applyDocumentSideEffects(application, documentType, userId) {
  if (documentType === 'formation') {
    await supabase.from('uez_applications').update({ formation_review_status: 'not_reviewed', updated_at: new Date().toISOString() }).eq('id', application.id);
    await clearExplicitProcessStep(application.id, 'formation');
    await addStatusEvent(
      application.id,
      'formation_uploaded',
      'Certificate of Formation uploaded',
      'Certificate of Formation uploaded and awaiting review.',
      userId,
      true
    );
  }

  if (documentType === 'brc') {
    await supabase.from('uez_applications').update({
      brc_status: 'uploaded',
      updated_at: new Date().toISOString()
    }).eq('id', application.id);
    await clearExplicitProcessStep(application.id, 'brc');

    await addStatusEvent(
      application.id,
      'brc_uploaded',
      'BRC uploaded',
      'We received your Business Registration Certificate. COR will review it and continue your application.',
      userId,
      true
    );
  }

  if (documentType === 'ldc_application') {
    // deriveDefaultProcessStep for this step is purely "does the document
    // exist" - nothing else to update, just make sure a stale manual
    // override can't outlive the real document state.
    await clearExplicitProcessStep(application.id, 'ldc_application');
  }

  if (documentType === 'uez_pending_certification') {
    // Uploading the pending-certification application is the "applied,
    // waiting on the state" milestone — advance it here so the admin
    // doesn't have to also flip the process-flags toggle by hand. Skip
    // only if it's already past this point (approved) so a later
    // re-upload can't demote an approved application back to "applied".
    const now = new Date().toISOString();
    if (application.uez_application_status !== 'approved') {
      const { error: appError } = await supabase.from('uez_applications').update({
        uez_application_status: 'applied',
        uez_application_submitted: true,
        updated_at: now
      }).eq('id', application.id);
      if (appError) throw appError;

      await clearExplicitProcessStep(application.id, 'uez_enrollment');
      await addStatusEvent(
        application.id,
        'uez_application_submitted',
        'UEZ application submitted',
        'Your UEZ Pending Certification application was submitted and is awaiting New Jersey state approval.',
        userId,
        true
      );
    }
  }

  if (documentType === 'uez_approval_email') {
    // The file arriving is a fact; whether it's actually a valid approval
    // email is a verdict the software can't read from a PDF — that stays a
    // deliberate admin click (documents/:id/review's "✓ Approve" / "Wrong
    // document"), not something the upload itself decides.
    const now = new Date().toISOString();
    const { error: appError } = await supabase.from('uez_applications').update({
      pbs_status: 'uez_approval_uploaded',
      uez_approval_review_status: 'not_reviewed',
      updated_at: now
    }).eq('id', application.id);
    if (appError) throw appError;
    await clearExplicitProcessStep(application.id, 'uez_enrollment');

    await addStatusEvent(
      application.id,
      'uez_approval_uploaded',
      'UEZ approval email uploaded',
      'We received your Notice of Certification Application Approved email. COR will verify it and continue your application.',
      userId,
      true
    );
  }

  if (documentType === 'tax_clearance') {
    await supabase.from('uez_applications').update({ tax_clearance_good: true, tax_clearance_status: 'good', tax_clearance_recheck_requested_at: null, updated_at: new Date().toISOString() }).eq('id', application.id);
    await clearExplicitProcessStep(application.id, 'tax_clearance');
    await addStatusEvent(
      application.id,
      'tax_clearance_received',
      'Tax-clearance letter received',
      'COR retrieved the New Jersey tax-clearance letter and added it to your UEZ application.',
      userId,
      true
    );
  }

  if (documentType === 'tax_clearance_issue') {
    await supabase.from('uez_applications').update({
      tax_clearance_good: false,
      tax_clearance_status: 'issue',
      tax_clearance_recheck_requested_at: null,
      updated_at: new Date().toISOString()
    }).eq('id', application.id);
    await clearExplicitProcessStep(application.id, 'tax_clearance');
  }
}

// File an attachment from a client email (already stored by the Gmail sync)
// as one of the case's documents. The file is copied, not moved, so deleting
// the document later never breaks the email's own attachment link.
router.post('/admin/applications/:id/documents/from-message', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*').eq('id', req.params.id).single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const documentType = String(req.body?.documentType || '').trim().toLowerCase();
    if (!documentType) return res.status(400).json({ error: 'Choose what this document is.' });
    const message = await getCaseMessage(application.id, String(req.body?.messageId || ''));
    if (!message) return res.status(404).json({ error: 'Email not found on this case.' });
    const attachment = (message.attachments || [])[Number(req.body?.attachmentIndex)];
    if (!attachment?.storagePath) return res.status(400).json({ error: 'That attachment was not saved from Gmail, so it cannot be filed.' });
    const mimeType = attachment.mimeType || 'application/octet-stream';
    if (!ALLOWED_MIME_TYPES.has(mimeType)) return res.status(400).json({ error: 'Only PDF and image attachments can be filed as documents.' });

    const storagePath = `${application.applicant_user_id}/${application.id}/${Date.now()}-${crypto.randomUUID()}-${safeFilename(attachment.filename || 'attachment')}`;
    const { error: copyError } = await supabase.storage.from(DOCUMENT_BUCKET).copy(attachment.storagePath, storagePath);
    if (copyError) throw copyError;

    const { data, error } = await supabase.from('uez_documents').insert({
      application_id: application.id,
      document_type: documentType,
      storage_path: storagePath,
      filename: attachment.filename || 'attachment',
      source: 'email',
      status: 'received',
      metadata: {
        mimeType,
        size: attachment.size || null,
        fromMessageId: message.id,
        attachmentIndex: Number(req.body?.attachmentIndex),
        emailFrom: message.from_address || null,
        emailSentAt: message.sent_at || null
      },
      created_by: req.user.id
    }).select('id, document_type, filename, source, status, metadata, created_at').single();
    if (error) throw error;

    await applyDocumentSideEffects(application, documentType, req.user.id);
    res.status(201).json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/applications/:id/documents', upload.single('file'), async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    if (!req.file) return res.status(400).json({ error: 'Choose a document to upload.' });
    const isEmailFile = /\.eml$/i.test(req.file.originalname) && ['message/rfc822', 'application/octet-stream'].includes(req.file.mimetype);
    if (!ALLOWED_MIME_TYPES.has(req.file.mimetype) && !isEmailFile) {
      return res.status(400).json({ error: 'Please upload a PDF, email file, JPG, PNG, or WebP file.' });
    }

    const documentType = String(req.body?.documentType || 'supporting').trim().toLowerCase();
    // BRC uploads used to be admin-only (COR ran the lookup for you); clients
    // can now provide their own via the signup wizard's Documents step, which
    // is why the block that used to live here is gone. getOwnedApplication()
    // above already keeps a client scoped to their own application.
    if (documentType === 'tax_clearance' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only a UEZ admin can add the tax-clearance letter.' });
    }
    const data = await saveUploadedDocument(application, req.file, documentType, {
      source: req.user.role === 'admin' ? 'admin_upload' : 'applicant_upload',
      userId: req.user.id
    });
    res.status(201).json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Store an uploaded file, record it on the application and run the same side
// effects as any other upload of that type (review reset, BRC status, activity
// entry). Never replaces: a new upload is added and the latest one wins.
// Shared with the /api/v1 key-based API (routes/apiV1.js).
async function saveUploadedDocument(application, file, documentType, { source, userId = null, metadata = {} }) {
  const storagePath = `${application.applicant_user_id}/${application.id}/${Date.now()}-${crypto.randomUUID()}-${safeFilename(file.originalname)}`;

  const { error: storageError } = await supabase.storage.from(DOCUMENT_BUCKET).upload(storagePath, file.buffer, {
    contentType: file.mimetype,
    upsert: false
  });
  if (storageError) throw storageError;

  const { data, error } = await supabase.from('uez_documents').insert({
    application_id: application.id,
    document_type: documentType,
    storage_path: storagePath,
    filename: file.originalname,
    source,
    status: 'received',
    metadata: {
      ...metadata,
      mimeType: file.mimetype,
      size: file.size
    },
    created_by: userId
  }).select('id, document_type, filename, source, status, metadata, created_at').single();
  if (error) throw error;

  await applyDocumentSideEffects(application, documentType, userId);
  return data;
}

router.post('/admin/applications/:id/tax-clearance-issue', requireUezAdmin, upload.single('file'), async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    if (!req.file) return res.status(400).json({ error: 'Tax-clearance screenshot is required.' });
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(req.file.mimetype)) {
      return res.status(400).json({ error: 'Tax-clearance issue evidence must be an image.' });
    }

    const storagePath = `${application.applicant_user_id}/${application.id}/${Date.now()}-${crypto.randomUUID()}-${safeFilename(req.file.originalname || 'NJ-Tax-Clearance-Issue.png')}`;
    const { error: storageError } = await supabase.storage.from(DOCUMENT_BUCKET).upload(storagePath, req.file.buffer, {
      contentType: req.file.mimetype,
      upsert: false
    });
    if (storageError) throw storageError;

    const { data: document, error: documentError } = await supabase.from('uez_documents').insert({
      application_id: application.id,
      document_type: 'tax_clearance_issue',
      storage_path: storagePath,
      filename: req.file.originalname || 'NJ-Tax-Clearance-Issue.png',
      source: 'extension_capture',
      status: 'received',
      metadata: { mimeType: req.file.mimetype, size: req.file.size, referenceOnly: true },
      created_by: req.user.id
    }).select('id, document_type, filename, source, status, metadata, created_at').single();
    if (documentError) throw documentError;

    const { error: appError } = await supabase.from('uez_applications').update({
      tax_clearance_good: false,
      tax_clearance_status: 'issue',
      tax_clearance_recheck_requested_at: null,
      updated_at: new Date().toISOString()
    }).eq('id', application.id);
    if (appError) throw appError;
    await clearExplicitProcessStep(application.id, 'tax_clearance');

    await addStatusEvent(
      application.id,
      'tax_clearance_issue',
      'Tax clearance follow-up needed',
      'New Jersey could not issue the Tax Clearance Certificate. COR saved the state error and sent follow-up instructions.',
      req.user.id,
      true
    );

    // No auto-email — the admin reviews the captured screenshot and sends the
    // tax-issue instructions themselves via the "Send email" button, which
    // opens the composer to preview/edit before it goes out.

    res.status(201).json({ document });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/applications/:id/documents/:documentId/url', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const { data: doc, error } = await supabase.from('uez_documents')
      .select('id, application_id, storage_path, filename')
      .eq('id', req.params.documentId)
      .eq('application_id', application.id)
      .single();
    if (error || !doc) return res.status(404).json({ error: 'Document not found' });

    const { data, error: signedError } = await supabase.storage.from(DOCUMENT_BUCKET).createSignedUrl(doc.storage_path, 600);
    if (signedError) throw signedError;
    res.json({ url: data.signedUrl, filename: doc.filename });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/applications/:id/documents/:documentId', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const { data: doc, error: docError } = await supabase.from('uez_documents')
      .select('*')
      .eq('id', req.params.documentId)
      .eq('application_id', application.id)
      .single();
    if (docError || !doc) return res.status(404).json({ error: 'Document not found' });

    // Was this the newest document of its type? The admin case workspace now
    // lets an admin browse and delete *any* document in a type's history, not
    // just the current one - the review-status resets below must only fire
    // when the current (newest) doc is the one being removed, or deleting an
    // old duplicate would wrongly knock an already-approved newer doc back to
    // "not reviewed".
    const { data: sameTypeDocs } = await supabase.from('uez_documents')
      .select('id, created_at')
      .eq('application_id', application.id)
      .eq('document_type', doc.document_type)
      .order('created_at', { ascending: false });
    const isNewestOfType = (sameTypeDocs || [])[0]?.id === doc.id;

    if (doc.storage_path) {
      await supabase.storage.from(DOCUMENT_BUCKET).remove([doc.storage_path]).catch(() => {});
    }

    const { error: deleteError } = await supabase.from('uez_documents').delete().eq('id', doc.id);
    if (deleteError) throw deleteError;

    if (isNewestOfType && doc.document_type === 'formation') {
      await supabase.from('uez_applications').update({ formation_review_status: 'not_reviewed', updated_at: new Date().toISOString() }).eq('id', application.id);
      await clearExplicitProcessStep(application.id, 'formation');
    }

    if (isNewestOfType && doc.document_type === 'uez_approval_email') {
      await supabase.from('uez_applications').update({
        uez_approval_review_status: 'not_reviewed',
        uez_application_status: application.uez_application_status === 'approved' ? 'applied' : application.uez_application_status,
        updated_at: new Date().toISOString()
      }).eq('id', application.id);
      await clearExplicitProcessStep(application.id, 'uez_enrollment');
    }

    if (isNewestOfType && doc.document_type === 'brc') {
      // Clients can delete their own mis-uploaded BRC now too (removeUploadedDocument
      // in App.jsx) — reset the status either way so a deleted file can't leave
      // brc_status stuck at 'uploaded' with nothing backing it.
      await supabase.from('uez_applications').update({
        brc_status: 'pending',
        updated_at: new Date().toISOString()
      }).eq('id', application.id);
      await clearExplicitProcessStep(application.id, 'brc');
    }

    if (isNewestOfType && doc.document_type === 'ldc_application') {
      await clearExplicitProcessStep(application.id, 'ldc_application');
    }

    res.json({ ok: true, id: doc.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/applications/:id/submit', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const [ownersResult, docsResult] = await Promise.all([
      supabase.from('uez_owners').select('*').eq('application_id', application.id),
      supabase.from('uez_documents').select('id, document_type').eq('application_id', application.id)
    ]);

    if (ownersResult.error) throw ownersResult.error;
    if (docsResult.error) throw docsResult.error;

    if (!String(application.contact_email || '').trim()) return res.status(400).json({ error: 'Contact email is required before submission.' });
    if (!String(application.address_line1 || '').trim()) return res.status(400).json({ error: 'Business address is required before submission.' });
    if (!String(application.business_name_input || '').trim()) return res.status(400).json({ error: 'Business name is required before submission.' });
    if (!String(application.business_description || '').trim()) return res.status(400).json({ error: 'Business description is required before submission.' });
    if (normalizeEin(application.ein).length !== 9) return res.status(400).json({ error: 'A 9-digit EIN is required before submission.' });
    if (!Number.isInteger(application.year_founded) || String(application.year_founded).length !== 4) return res.status(400).json({ error: 'Year founded is required before submission.' });
    if (typeof application.is_sole_proprietorship !== 'boolean') return res.status(400).json({ error: 'Sole proprietorship answer is required before submission.' });
    if (!Number.isInteger(application.full_time_employees) || application.full_time_employees < 0) return res.status(400).json({ error: 'Full-time employees is required before submission.' });
    if (!Number.isInteger(application.part_time_employees) || application.part_time_employees < 0) return res.status(400).json({ error: 'Part-time employees is required before submission.' });
    if (application.has_dba == null) return res.status(400).json({ error: 'Please answer whether the business has a DBA before submission.' });
    if (application.has_dba && !String(application.dba_name || '').trim()) return res.status(400).json({ error: 'Please enter the DBA name before submission.' });
    if (!String(application.contact_phone || '').trim()) return res.status(400).json({ error: 'Primary owner phone is required before submission.' });

    const submittedOwners = ownersResult.data || [];
    const ownershipTotal = submittedOwners.reduce((sum, owner) => sum + Number(owner.ownership_percent || 0), 0);
    if (!submittedOwners.length || Math.abs(ownershipTotal - 100) > 0.001) {
      return res.status(400).json({ error: 'Business ownership must be complete and total 100% before submission.' });
    }
    if (submittedOwners.some((owner) => !String(owner.honorific_title || '').trim() || !String(owner.first_name || '').trim() || !String(owner.last_name || '').trim() || !String(owner.email || '').trim() || !String(owner.phone || '').trim() || !owner.dob_enc || !owner.ssn_enc || !(Number(owner.ownership_percent) > 0) || !String(owner.address_line1 || '').trim() || !String(owner.city || '').trim() || !String(owner.state || '').trim() || !String(owner.zip || '').trim())) {
      return res.status(400).json({ error: 'Every owner field is required before submission except Address Line 2.' });
    }

    // The Certificate of Formation is optional at signup (COR can get it
    // later). The BRC is not: clients must upload it before submitting —
    // only enforced for applications created after BRC_REQUIRED_SINCE.
    const hasBrc = (docsResult.data || []).some((doc) => doc.document_type === 'brc');
    const brcRequired = new Date(application.created_at) >= BRC_REQUIRED_SINCE;
    if (brcRequired && !hasBrc) {
      return res.status(400).json({ error: 'Please upload your Business Registration Certificate (BRC) before submitting.' });
    }

    const submittedAt = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications').update({
      status: 'in_progress',
      submitted_at: submittedAt,
      updated_at: submittedAt
    }).eq('id', application.id).select('*').single();
    if (error) throw error;

    await addStatusEvent(
      application.id,
      'submitted_for_review',
      'Application submitted',
      'COR received your application and will begin processing after payment is confirmed.',
      req.user.id,
      true
    );
    await ensureTemplateExists('submission_received', {
      display_name: 'Application received',
      subject: 'We received your UEZ application',
      body: `Hi {{first_name}},\n\nGreat news — we've received your UEZ application and created your account.\n\nYou can log in to your applicant portal at any time to check your application status and respond to any requests from our team.\n\nOur team will review your application and be in touch with next steps. If you have any questions in the meantime, feel free to reach out.\n\nBest,\nThe COR UEZ Team`,
      sort_order: 1
    });
    await safeSendApplicationEmail(data, 'submission_received', {
      dedupeKey: `submission_received:${application.id}`
    });

    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/applications/:id', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    res.json(await getApplicationBundle(application, req.user));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Real myNJ sign-ins are slow and count toward myNJ's lockout, so cap how
// often one application can trigger a check.
const myNjCheckLog = new Map(); // applicationId -> [timestamps]
const MYNJ_CHECK_WINDOW_MS = 15 * 60 * 1000;
const MYNJ_CHECK_LIMIT = 6;
function takeMyNjCheck(applicationId) {
  const now = Date.now();
  const recent = (myNjCheckLog.get(applicationId) || []).filter((t) => now - t < MYNJ_CHECK_WINDOW_MS);
  if (recent.length >= MYNJ_CHECK_LIMIT) { myNjCheckLog.set(applicationId, recent); return false; }
  recent.push(now);
  myNjCheckLog.set(applicationId, recent);
  return true;
}

// Demo client only: a real myNJ sign-in for an admin testing the checker
// with their own login. Nothing is saved; only the result code comes back.
router.post('/admin/mynj-check', requireUezAdmin, async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const challengeAnswer = String(req.body?.challengeAnswer || '').trim();
    if (!username || !password) return res.status(400).json({ error: 'Enter the MyNJ username and password.' });
    if (!takeMyNjCheck(`admin:${req.user.id}`)) {
      return res.status(429).json({ code: 'too_many_checks', error: 'Too many login checks in a short time. Wait about 15 minutes, then try again.' });
    }
    const result = await verifyMyNjLogin({ username, password, challengeAnswer });
    if (USER_FIXABLE_CODES.has(result.code)) {
      return res.status(422).json({ code: result.code, question: result.question || null, error: MYNJ_CHECK_MESSAGES[result.code] });
    }
    res.json({ myNjVerified: result.code === 'ok', code: result.code });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/applications/:id/pbs-account-info', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    const hasExisting = req.body?.hasExistingPbsAccount;
    if (typeof hasExisting !== 'boolean') return res.status(400).json({ error: 'Please answer whether you already have a New Jersey PBS account.' });
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const now = new Date().toISOString();

    const { data: existingCredential, error: credentialReadError } = await supabase.from('uez_credentials')
      .select('*').eq('application_id', application.id).eq('provider', 'mynj').maybeSingle();
    if (credentialReadError) throw credentialReadError;

    // Sign in to myNJ for real before saving. Wrong password / lock / security
    // question go back to the applicant to fix. If the check itself fails on
    // our side (bot check, timeout, server busy) we don't hold them up: the
    // login is saved unverified and COR is told to check it by hand.
    let myNjCheck = null;
    const challengeAnswer = String(req.body?.challengeAnswer || '').trim();
    if (hasExisting) {
      if (!username || !password) return res.status(400).json({ error: 'Enter the MyNJ username and password for the existing PBS account.' });
      if (!takeMyNjCheck(application.id)) {
        return res.status(429).json({ code: 'too_many_checks', error: 'Too many login checks in a short time. Wait about 15 minutes, then try again.' });
      }
      myNjCheck = await verifyMyNjLogin({ username, password, challengeAnswer });
      if (USER_FIXABLE_CODES.has(myNjCheck.code)) {
        return res.status(422).json({ code: myNjCheck.code, question: myNjCheck.question || null, error: MYNJ_CHECK_MESSAGES[myNjCheck.code] });
      }
      const verified = myNjCheck.code === 'ok';
      const { error: credentialError } = await supabase.from('uez_credentials').upsert({
        application_id: application.id, provider: 'mynj',
        username_enc: encryptText(username), password_enc: encryptText(password),
        challenge_question_enc: verified && challengeAnswer && myNjCheck.question ? encryptText(myNjCheck.question) : (existingCredential?.challenge_question_enc || null),
        challenge_answer_enc: verified && challengeAnswer ? encryptText(challengeAnswer) : (existingCredential?.challenge_answer_enc || null), updated_at: now
      }, { onConflict: 'application_id,provider' });
      if (credentialError) throw credentialError;
      await addStatusEvent(
        application.id,
        verified ? 'mynj_login_verified' : 'mynj_login_unverified',
        verified ? 'MyNJ login verified' : 'MyNJ login not verified',
        verified ? 'COR signed in to MyNJ with the login the applicant entered, and it worked.' : `COR could not check the MyNJ login automatically (${myNjCheck.code}). It was saved; check it by hand.`,
        req.user.id,
        false
      );
    } else if (application.pbs_status === 'existing_account_reported' && existingCredential) {
      const { error: deleteError } = await supabase.from('uez_credentials').delete().eq('id', existingCredential.id);
      if (deleteError) throw deleteError;
    }

    const patch = { has_existing_pbs_account: hasExisting, updated_at: now };
    if (hasExisting) { patch.pbs_account_created = true; patch.pbs_status = 'existing_account_reported'; }
    else if (application.pbs_status === 'existing_account_reported') { patch.pbs_account_created = false; patch.pbs_status = 'not_started'; }

    const { data, error } = await supabase.from('uez_applications').update(patch).eq('id', application.id).select('*').single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'pbs_mynj');
    if (application.has_existing_pbs_account !== hasExisting) {
      await addStatusEvent(application.id, hasExisting ? 'existing_pbs_reported' : 'pbs_account_needed', hasExisting ? 'Existing PBS account reported' : 'PBS account needed', hasExisting ? 'Applicant reported that the business already has a New Jersey PBS account and supplied the MyNJ login.' : 'Applicant reported that the business does not already have a New Jersey PBS account.', req.user.id, false);
    }
    res.json({ application: data, myNjVerified: myNjCheck ? myNjCheck.code === 'ok' : null });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/applications/:id/credentials/mynj', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    // Real login credentials to a state tax portal - never hand these to a
    // non-admin caller until payment is actually confirmed, not just
    // requested. Report "doesn't exist" rather than a 403 so the client's
    // MyNJ card just quietly doesn't render, same as before any credentials
    // were ever generated.
    if (req.user.role !== 'admin') {
      const { data: latestPayment, error: paymentError } = await supabase.from('uez_payments')
        .select('status').eq('application_id', application.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (paymentError) throw paymentError;
      if (latestPayment?.status !== 'paid') {
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ exists: false, credentials: null });
      }
    }

    const { data, error } = await supabase.from('uez_credentials')
      .select('*')
      .eq('application_id', application.id)
      .eq('provider', 'mynj')
      .maybeSingle();
    if (error) throw error;
    res.setHeader('Cache-Control', 'no-store');
    res.json(data ? { exists: true, credentials: decryptCredential(data) } : { exists: false, credentials: null });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/credentials/mynj', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });
    if (application.brc_status !== 'found') {
      return res.status(400).json({ error: 'Confirm the BRC before creating MyNJ credentials.' });
    }

    const result = await ensureMyNjCredentials(application, req.user.id);

    res.setHeader('Cache-Control', 'no-store');
    res.status(result.created ? 201 : 200).json({ exists: true, credentials: result.credentials });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/admin/applications/:id/credentials/mynj', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('id')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const body = req.body || {};
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const challengeQuestion = String(body.challengeQuestion || '').trim();
    const challengeAnswer = String(body.challengeAnswer || '');
    if (!username || !password || !challengeQuestion || !challengeAnswer) {
      return res.status(400).json({ error: 'Username, password, challenge question, and challenge answer are all required.' });
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase.from('uez_credentials').update({
      username_enc: encryptText(username),
      password_enc: encryptText(password),
      challenge_question_enc: encryptText(challengeQuestion),
      challenge_answer_enc: encryptText(challengeAnswer),
      updated_at: now
    }).eq('application_id', application.id).eq('provider', 'mynj').select('*').single();
    if (error || !data) throw error || new Error('MyNJ credentials have not been created yet.');

    res.setHeader('Cache-Control', 'no-store');
    res.json({ exists: true, credentials: decryptCredential(data) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Wipes the stored MyNJ / PBS login so it can be generated or entered again.
// The admin UI asks twice before calling this. It does not touch the PBS
// account itself or the "PBS account created" flag.
router.delete('/admin/applications/:id/credentials/mynj', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('id, pbs_status')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const { data: deleted, error } = await supabase.from('uez_credentials')
      .delete()
      .eq('application_id', application.id)
      .eq('provider', 'mynj')
      .select('id');
    if (error) throw error;
    if (!deleted?.length) return res.status(404).json({ error: 'There are no MyNJ credentials to reset.' });

    if (application.pbs_status === 'mynj_credentials_created') {
      const { error: patchError } = await supabase.from('uez_applications')
        .update({ pbs_status: 'not_started', updated_at: new Date().toISOString() })
        .eq('id', application.id);
      if (patchError) throw patchError;
    }
    await addStatusEvent(application.id, 'mynj_credentials_reset', 'MyNJ credentials reset',
      'An admin cleared the stored MyNJ / PBS username, password, and challenge question.', req.user.id, false);

    res.setHeader('Cache-Control', 'no-store');
    res.json({ exists: false, credentials: null });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/pbs-account-created', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const { data: credential, error: credentialError } = await supabase.from('uez_credentials')
      .select('*')
      .eq('application_id', application.id)
      .eq('provider', 'mynj')
      .maybeSingle();
    if (credentialError) throw credentialError;
    if (!credential) return res.status(400).json({ error: 'MyNJ account information must exist before marking the PBS account created.' });

    const now = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications').update({
      pbs_status: 'account_created',
      pbs_account_created: true,
      updated_at: now
    }).eq('id', application.id).select('*').single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'pbs_mynj');

    if (!application.pbs_account_created && application.pbs_status !== 'account_created') {
      await addStatusEvent(
        application.id,
        'waiting_for_uez_approval',
        'PBS account created',
        "Your PBS account is ready. Upload the 'Notice of Certification Application Approved' email from UEZdonotreply@dca.nj.gov when you receive it.",
        req.user.id,
        true
      );
      // No auto-email — the admin sends the PBS login details via the
      // "Send email" button, which opens the composer to preview/edit first.
    }

    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/documents/:documentId/review', requireUezAdmin, async (req, res) => {
  try {
    const decision = String(req.body?.decision || '').trim().toLowerCase();
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'Review decision must be approved or rejected.' });
    }

    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const { data: document, error: docError } = await supabase.from('uez_documents')
      .select('id, document_type, filename')
      .eq('id', req.params.documentId)
      .eq('application_id', application.id)
      .single();
    if (docError || !document) return res.status(404).json({ error: 'Document not found' });

    const now = new Date().toISOString();
    let patch = { updated_at: now };
    let eventStatus;
    let eventLabel;

    if (document.document_type === 'formation') {
      patch.formation_review_status = decision;
      eventStatus = decision === 'approved' ? 'formation_approved' : 'formation_rejected';
      eventLabel = decision === 'approved' ? 'Certificate of Formation approved' : 'Certificate of Formation needs replacement';
    } else if (document.document_type === 'uez_approval_email') {
      patch.uez_approval_review_status = decision;
      patch.uez_application_status = decision === 'approved' ? 'approved' : 'applied';
      patch.uez_application_submitted = true;
      eventStatus = decision === 'approved' ? 'uez_approval_approved' : 'uez_approval_rejected';
      eventLabel = decision === 'approved' ? 'UEZ approval confirmed' : 'UEZ approval document needs replacement';
    } else {
      return res.status(400).json({ error: 'This document does not require admin review.' });
    }

    const { data: updated, error: updateError } = await supabase.from('uez_applications')
      .update(patch)
      .eq('id', application.id)
      .select('*')
      .single();
    if (updateError) throw updateError;

    // A previously-set manual state (via the step's state chip) otherwise
    // permanently overrides the derived status just computed above
    // (resolveProcessStep in caseLogic.js checks for an explicit
    // uez_process_steps row before ever falling back to the derived value) —
    // clear it so the step immediately reflects this review instead of
    // silently staying stuck on whatever it was manually set to before.
    await clearExplicitProcessStep(application.id, document.document_type === 'formation' ? 'formation' : 'uez_enrollment');

    await addStatusEvent(
      application.id,
      eventStatus,
      eventLabel,
      decision === 'approved'
        ? `${document.filename} was reviewed and accepted.`
        : `${document.filename} needs to be replaced.`,
      req.user.id,
      true
    );
    // No auto-email on rejection — rejecting a document is already a deliberate
    // admin decision, but the wording of "please send a new one" is a judgment
    // call. Sent explicitly via the "Send replacement request email" button.

    res.json({ application: updated, document, decision });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/admin/applications/:id/process-flags', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const body = req.body || {};
    const patch = { updated_at: new Date().toISOString() };
    // This route is itself a manual override tool - but a distinct one from
    // the step state chip, and it writes the real status columns the chip's
    // derived value is computed from, so touching a field here should still
    // clear any stale chip override for that step (tracked per-field below,
    // not a blanket clear, since a single request can touch several steps
    // or none).
    const affectedSteps = new Set();
    if (typeof body.pbsAccountCreated === 'boolean') {
      patch.pbs_account_created = body.pbsAccountCreated;
      patch.pbs_status = body.pbsAccountCreated ? 'account_created' : null;
      affectedSteps.add('pbs_mynj');
    }
    if (body.pbsStatus === 'creds_requested') {
      patch.pbs_status = 'creds_requested';
      affectedSteps.add('pbs_mynj');
    }
    if (typeof body.taxClearanceGood === 'boolean') {
      patch.tax_clearance_good = body.taxClearanceGood;
      patch.tax_clearance_status = body.taxClearanceGood ? 'good' : 'no';
      patch.tax_clearance_recheck_requested_at = null;
      affectedSteps.add('tax_clearance');
    }
    if (['no', 'issue', 'good'].includes(body.taxClearanceStatus)) {
      patch.tax_clearance_status = body.taxClearanceStatus;
      patch.tax_clearance_good = body.taxClearanceStatus === 'good';
      patch.tax_clearance_recheck_requested_at = null;
      affectedSteps.add('tax_clearance');
    }
    if (['not_started', 'applied', 'approved'].includes(body.uezApplicationStatus)) {
      patch.uez_application_status = body.uezApplicationStatus;
      patch.uez_application_submitted = body.uezApplicationStatus !== 'not_started';
      affectedSteps.add('uez_enrollment');
    }
    if (['not_reviewed', 'approved', 'rejected'].includes(body.formationReviewStatus)) {
      patch.formation_review_status = body.formationReviewStatus;
      affectedSteps.add('formation');
    }
    if (['not_reviewed', 'approved', 'rejected'].includes(body.uezApprovalReviewStatus)) {
      patch.uez_approval_review_status = body.uezApprovalReviewStatus;
      if (body.uezApprovalReviewStatus === 'approved') {
        patch.uez_application_status = 'approved';
        patch.uez_application_submitted = true;
      } else if (body.uezApprovalReviewStatus === 'rejected') {
        patch.uez_application_status = 'applied';
        patch.uez_application_submitted = true;
      }
      affectedSteps.add('uez_enrollment');
    }

    if (Object.keys(patch).length === 1) return res.status(400).json({ error: 'No process status was supplied.' });
    const { data, error } = await supabase.from('uez_applications').update(patch).eq('id', application.id).select('*').single();
    if (error) throw error;
    for (const stepKey of affectedSteps) await clearExplicitProcessStep(application.id, stepKey);
    // No auto-email — the admin sends the "UEZ application submitted"
    // notice via the "Send email" button, which opens the composer first.
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/applications/:id/payment-reported', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const { data: existing, error: existingError } = await supabase.from('uez_payments')
      .select('*')
      .eq('application_id', application.id)
      .in('status', ['client_reported', 'paid'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) return res.json(existing);

    const { data, error } = await supabase.from('uez_payments').insert({
      application_id: application.id,
      amount: Number(application.payment_expected_amount || 500),
      status: 'client_reported',
      notes: 'Applicant reported that payment was sent.',
      recorded_by: req.user.id
    }).select('*').single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'payment');
    await addStatusEvent(application.id, 'payment_reported', 'Payment reported', 'You told COR that your payment was sent. We will verify receipt.', req.user.id, true);
    res.status(201).json(data);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/applications/:id/tax-clearance-resolved', async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    if ((application.tax_clearance_status || 'no') !== 'issue') {
      return res.status(400).json({ error: 'There is no open tax-clearance issue to report as resolved.' });
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications').update({
      tax_clearance_recheck_requested_at: now,
      updated_at: now
    }).eq('id', application.id).select('*').single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'tax_clearance');

    await addStatusEvent(
      application.id,
      'tax_clearance_client_resolved',
      'Tax-clearance issue reported resolved',
      'You told COR that New Jersey says the tax-clearance issue is resolved. COR will recheck the Tax Clearance Certificate.',
      req.user.id,
      true
    );

    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Payment is now the penultimate step, admin-triggered - the client sees no
// payment ask at all until this fires. Separate from the PUT below, which
// records an actual payment (client_reported/paid); this only asks for one.
router.post('/admin/applications/:id/request-payment', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const now = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications')
      .update({ payment_requested_at: now })
      .eq('id', application.id)
      .select('*')
      .single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'payment');

    await addStatusEvent(application.id, 'payment_requested', 'Payment requested', 'COR requested the $500 service fee.', req.user.id, true);

    // Email is NOT sent here — the frontend opens the email composer so
    // the admin can preview and edit before sending (same UX as every other
    // email in the system). ensureTemplateExists still runs so the template
    // row exists in time for the preview fetch.
    await ensureTemplateExists('payment_requested', {
      display_name: 'Payment requested',
      description: 'Sent when an admin asks the client to pay the $500 service fee.',
      sort_order: 90,
      subject: 'Grant Application Ready — Please Pay Your Balance',
      body: 'Hi {{first_name}},\n\nCongratulations! COR Solutions has successfully enrolled your business in the UEZ program — you\'re officially a member!\n\nWe now have everything we need to submit your grant application to the LDC. To move forward, please Zelle $500 to 216-315-9824.\n\nYour payment will be held until your application is approved by the LDC. If the LDC rejects the application for any reason, your payment will be fully refunded. Once the LDC approves your application, the $500 service fee is no longer refundable.\n\nAfter sending the payment, please visit your account at UEZ.corsolutions.io and click "I sent my payment".\n\nIf you have any questions, don\'t hesitate to reach out. We\'re excited to get your grant submitted!\n\nThank you,\nCOR Solutions'
    });

    res.json({ application: data });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.put('/admin/applications/:id/payment', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications').select('*').eq('id', req.params.id).single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });
    res.json(await recordPayment(application, req.body || {}, req.user.id));
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// Records (or updates) the case's latest payment - the admin's "Confirm
// payment" and the /api/v1 payment-received endpoint both run this. Sends no
// email; callers decide. Throws on a bad amount.
async function recordPayment(application, input = {}, userId = null) {
    const amount = Number(input.amount ?? application.payment_expected_amount ?? 500);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('Enter a valid payment amount.');
    const status = input.status === 'client_reported' ? 'client_reported' : 'paid';
    const paymentDate = status === 'paid' ? (input.paymentDate || new Date().toISOString().slice(0, 10)) : null;
    const method = String(input.paymentMethod || '').trim() || null;
    const reference = String(input.reference || '').trim() || null;
    const notes = String(input.notes || '').trim() || null;

    const { data: existing, error: existingError } = await supabase.from('uez_payments')
      .select('*').eq('application_id', application.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (existingError) throw existingError;

    let result;
    if (existing) {
      const { data, error } = await supabase.from('uez_payments').update({
        amount, status, payment_date: paymentDate, payment_method: method, reference, notes, recorded_by: userId
      }).eq('id', existing.id).select('*').single();
      if (error) throw error;
      result = data;
    } else {
      const { data, error } = await supabase.from('uez_payments').insert({
        application_id: application.id, amount, status, payment_date: paymentDate,
        payment_method: method, reference, notes, recorded_by: userId
      }).select('*').single();
      if (error) throw error;
      result = data;
    }

    await clearExplicitProcessStep(application.id, 'payment');
    if (status === 'paid') {
      await addStatusEvent(application.id, 'payment_recorded', 'Client payment recorded', 'COR confirmed that your payment was received.', userId, true);
      // Email is NOT sent here - in the admin the frontend opens the composer
      // so the admin previews it and clicks Send.
    }
    return result;
}

router.get('/admin/applications', requireUezAdmin, async (_req, res) => {
  try {
    // Opening the admin also nudges the LDC-approval sync (throttled, not
    // awaited - new approvals show up on the next load).
    syncLdcApprovals();
    syncGmail();
    res.json(await loadAdminApplicationRows());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Every application with the per-row fields the admin sidebar computes from
// (document types, payment status, process steps, LDC dates). Shared by the
// admin list above and the /api/v1 key-based API (routes/apiV1.js).
async function loadAdminApplicationRows() {
  const { data, error } = await supabase.from('uez_applications')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;

  const ids = (data || []).map((row) => row.id);
  if (!ids.length) return [];

  const [ownersResult, docsResult, paymentsResult, processStepsResult, ldcApprovalsResult] = await Promise.all([
    supabase.from('uez_owners').select('application_id, first_name, last_name, phone').in('application_id', ids),
    supabase.from('uez_documents').select('application_id, document_type, created_at').in('application_id', ids),
    supabase.from('uez_payments').select('application_id, status, amount, payment_date, created_at').in('application_id', ids).order('created_at'),
    supabase.from('uez_process_steps').select('*').in('application_id', ids),
    supabase.from('uez_status_events').select('application_id, status, metadata, created_at')
      .in('status', [LDC_APPROVED_STATUS, LDC_LINKED_STATUS]).in('application_id', ids).order('created_at')
  ]);
  if (ownersResult.error) throw ownersResult.error;
  if (ldcApprovalsResult.error) throw ldcApprovalsResult.error;
  const ldcApprovedAt = {};
  const ldcMeetingDate = {};
  for (const row of ldcApprovalsResult.data || []) {
    if (row.status === LDC_APPROVED_STATUS) ldcApprovedAt[row.application_id] = row.created_at;
    // Board meeting date, live from the last Airtable sync, falling back to
    // the date frozen on the approval record.
    const meeting = cachedLdcRecord(row.metadata?.airtableRecordId)?.boardMeetingDate
      || (row.status === LDC_APPROVED_STATUS ? row.metadata?.boardMeetingDate : null);
    if (meeting) ldcMeetingDate[row.application_id] = meeting;
  }
  if (docsResult.error) throw docsResult.error;
  if (paymentsResult.error) throw paymentsResult.error;
  if (processStepsResult.error) throw processStepsResult.error;

  const ownerCounts = {};
  const ownerNames = {};
  const docCounts = {};
  const docTypes = {};
  const latestPayments = {};
  const processStepsByApp = {};
  for (const row of processStepsResult.data || []) {
    if (!processStepsByApp[row.application_id]) processStepsByApp[row.application_id] = [];
    processStepsByApp[row.application_id].push(row);
  }
  for (const row of ownersResult.data || []) {
    ownerCounts[row.application_id] = (ownerCounts[row.application_id] || 0) + 1;
    if (!ownerNames[row.application_id]) ownerNames[row.application_id] = [];
    ownerNames[row.application_id].push({ first_name: row.first_name, last_name: row.last_name, phone: row.phone });
  }
  for (const row of docsResult.data || []) {
    docCounts[row.application_id] = (docCounts[row.application_id] || 0) + 1;
    if (!docTypes[row.application_id]) docTypes[row.application_id] = new Set();
    docTypes[row.application_id].add(row.document_type);
  }
  for (const row of paymentsResult.data || []) latestPayments[row.application_id] = row;

  return (data || []).map((row) => {
    const types = docTypes[row.id] || new Set();
    const formationReady = row.is_sole_proprietorship || (types.has('formation') && row.formation_review_status === 'approved');
    const readyCount = (formationReady ? 1 : 0)
      + (types.has('brc') ? 1 : 0)
      + (types.has('uez_approval_email') && row.uez_approval_review_status === 'approved' ? 1 : 0)
      + (types.has('tax_clearance') ? 1 : 0)
      + (types.has('ldc_application') ? 1 : 0);
    return {
      ...row,
      owner_count: ownerCounts[row.id] || 0,
      owners_search: ownerNames[row.id] || [],
      ldc_board_approved_at: ldcApprovedAt[row.id] || null,
      ldc_board_meeting_date: ldcMeetingDate[row.id] || null,
      document_count: docCounts[row.id] || 0,
      document_types: [...types],
      required_document_ready_count: readyCount,
      process_steps: processStepsByApp[row.id] || [],
      payment_status: latestPayments[row.id]?.status || null,
      payment_amount: latestPayments[row.id]?.amount || null
    };
  });
}

router.get('/admin/applications/:id', requireUezAdmin, async (req, res) => {
  try {
    const detail = await loadAdminApplicationDetail(req.params.id);
    if (!detail) return res.status(404).json({ error: 'Application not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.json(detail);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Everything the admin case page shows for one application, or null if the
// id is unknown. Owners' DOB and SSN are decrypted only when
// includeSensitive is true (the admin page); the /api/v1 API passes false.
async function loadAdminApplicationDetail(applicationId, { includeSensitive = true } = {}) {
  const { data: application, error: appError } = await supabase.from('uez_applications')
    .select('*')
    .eq('id', applicationId)
    .single();
  if (appError || !application) return null;

  const [ownersResult, docsResult, eventsResult, paymentsResult, caseNotesResult, processStepsResult] = await Promise.all([
    supabase.from('uez_owners').select('*').eq('application_id', application.id).order('owner_order'),
    supabase.from('uez_documents').select('id, document_type, filename, source, status, metadata, created_at').eq('application_id', application.id).order('created_at'),
    supabase.from('uez_status_events').select('*').eq('application_id', application.id).order('created_at'),
    supabase.from('uez_payments').select('id, amount, payment_date, payment_method, reference, notes, status, refund_amount, refunded_at, created_at').eq('application_id', application.id).order('created_at'),
    supabase.from('uez_case_notes').select('*').eq('application_id', application.id).order('created_at', { ascending: false }),
    supabase.from('uez_process_steps').select('*').eq('application_id', application.id)
  ]);

  if (ownersResult.error) throw ownersResult.error;
  if (docsResult.error) throw docsResult.error;
  if (eventsResult.error) throw eventsResult.error;
  if (paymentsResult.error) throw paymentsResult.error;
  if (caseNotesResult.error) throw caseNotesResult.error;
  if (processStepsResult.error) throw processStepsResult.error;

  const owners = (ownersResult.data || []).map((owner) => ({
    id: owner.id,
    ownerOrder: owner.owner_order,
    title: owner.honorific_title,
    firstName: owner.first_name,
    lastName: owner.last_name,
    email: owner.email,
    phone: owner.phone,
    ownershipPercent: owner.ownership_percent,
    positionTitle: owner.position_title || ((ownersResult.data || []).length === 1 ? 'Owner' : 'Partner'),
    addressLine1: owner.address_line1,
    addressLine2: owner.address_line2,
    city: owner.city,
    state: owner.state,
    zip: owner.zip,
    dob: includeSensitive ? decryptText(owner.dob_enc) : undefined,
    ssn: includeSensitive ? decryptText(owner.ssn_enc) : undefined
  }));

  // adminStageLabel/adminQueueInfo/attentionItems (src/admin/caseLogic.js) all
  // read application.document_types, .required_document_ready_count, and
  // .payment_status - the list endpoint above computes these per row, but this
  // single-application `application` is just the raw uez_applications row, so
  // those fields were silently missing here. That's not cosmetic: with
  // document_types undefined, every types.has(...) check in those functions is
  // always false, so the Recommended-action banner and "Needs attention" strip
  // on the case page itself (not the sidebar) treated every document as
  // missing regardless of what's actually on file - e.g. recommending "Fetch
  // BRC" after the BRC was already found and on the BRC card, or never
  // surfacing "Confirm payment"/"Waiting for payment" at all. Compute the same
  // fields the same way the list endpoint does so the case page agrees with
  // what it's actually showing.
  const docTypes = new Set((docsResult.data || []).map((doc) => doc.document_type));
  const formationReady = application.is_sole_proprietorship
    || (docTypes.has('formation') && application.formation_review_status === 'approved');
  const requiredDocumentReadyCount = (formationReady ? 1 : 0)
    + (docTypes.has('brc') ? 1 : 0)
    + (docTypes.has('uez_approval_email') && application.uez_approval_review_status === 'approved' ? 1 : 0)
    + (docTypes.has('tax_clearance') ? 1 : 0)
    + (docTypes.has('ldc_application') ? 1 : 0);
  const latestPayment = (paymentsResult.data || [])[(paymentsResult.data || []).length - 1];
  const ldcApproval = (eventsResult.data || []).find((e) => e.status === LDC_APPROVED_STATUS);
  const ldcLink = [...(eventsResult.data || [])].reverse().find((e) => e.status === LDC_LINKED_STATUS);
  // Live from the LDC's Airtable (as of the last sync): the board meeting
  // the grant is on, scheduled or past. Falls back to the date frozen on
  // the approval record.
  const ldcRecord = await ldcRecordFor(ldcLink?.metadata?.airtableRecordId || ldcApproval?.metadata?.airtableRecordId)
    .catch((err) => { console.warn('LDC record lookup failed:', err.message); return null; });

  return {
    application: {
      ...application,
      ldc_board_approved_at: ldcApproval?.created_at || null,
      ldc_board_meeting_date: ldcRecord?.boardMeetingDate || ldcApproval?.metadata?.boardMeetingDate || null,
      ldc_status: ldcRecord?.ldcStatus || null,
      ldc_linked: Boolean(ldcLink || ldcApproval),
      ldc_application_id: ldcLink?.metadata?.ldcApplicationId || ldcApproval?.metadata?.ldcApplicationId || null,
      document_types: [...docTypes],
      required_document_ready_count: requiredDocumentReadyCount,
      payment_status: latestPayment?.status || null,
      payment_amount: latestPayment?.amount || null
    },
    owners,
    documents: docsResult.data || [],
    statusEvents: eventsResult.data || [],
    payments: paymentsResult.data || [],
    notes: await attachAuthorNames(caseNotesResult.data || []),
    processSteps: await attachUserNames(processStepsResult.data || [], 'updated_by', 'updated_by_name'),
    messages: await listCaseMessages(application.id).catch((err) => {
      console.warn('Case messages failed to load:', err.message);
      return [];
    }),
    gmailConnected: gmailConfigured()
  };
}

router.patch('/admin/applications/:id', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const body = req.body || {};
    const ein = normalizeEin(body.ein);
    const yearFounded = body.yearFounded === '' || body.yearFounded == null ? null : Number(body.yearFounded);
    const fullTimeEmployees = body.fullTimeEmployees === '' || body.fullTimeEmployees == null ? null : Number(body.fullTimeEmployees);
    const partTimeEmployees = body.partTimeEmployees === '' || body.partTimeEmployees == null ? null : Number(body.partTimeEmployees);
    const grantAmountRequested = body.grantAmountRequested === '' || body.grantAmountRequested == null ? null : Number(body.grantAmountRequested);

    if (!String(body.businessName || '').trim()) return res.status(400).json({ error: 'Business name is required.' });
    if (ein.length !== 9) return res.status(400).json({ error: 'Enter a valid 9-digit EIN.' });
    if (!String(body.contactEmail || '').trim()) return res.status(400).json({ error: 'Contact email is required.' });
    if (yearFounded != null && (!Number.isInteger(yearFounded) || yearFounded < 1800 || yearFounded > new Date().getFullYear())) {
      return res.status(400).json({ error: 'Enter a valid year founded.' });
    }
    if (fullTimeEmployees != null && (!Number.isInteger(fullTimeEmployees) || fullTimeEmployees < 0)) {
      return res.status(400).json({ error: 'Full-time employees must be zero or greater.' });
    }
    if (partTimeEmployees != null && (!Number.isInteger(partTimeEmployees) || partTimeEmployees < 0)) {
      return res.status(400).json({ error: 'Part-time employees must be zero or greater.' });
    }
    if (body.hasDba !== true && body.hasDba !== false) return res.status(400).json({ error: 'DBA selection is required.' });
    if (body.hasDba === true && !String(body.dbaName || '').trim()) return res.status(400).json({ error: 'DBA name is required when the business has a DBA.' });
    if (grantAmountRequested != null && (!Number.isFinite(grantAmountRequested) || grantAmountRequested < 0)) return res.status(400).json({ error: 'Grant amount must be zero or greater.' });

    const patch = {
      contact_email: String(body.contactEmail).trim().toLowerCase(),
      contact_phone: String(body.contactPhone || '').trim() || null,
      ein,
      business_description: String(body.businessDescription || '').trim() || null,
      year_founded: yearFounded,
      is_sole_proprietorship: body.isSoleProprietorship === true,
      full_time_employees: fullTimeEmployees,
      part_time_employees: partTimeEmployees,
      has_dba: body.hasDba === true,
      dba_name: body.hasDba === true ? String(body.dbaName || '').trim() : null,
      grant_amount_requested: grantAmountRequested ?? (application.program_code === 'lakewood_technology_grant' ? 5000 : application.grant_amount_requested),
      updated_at: new Date().toISOString()
    };

    // Name + address go through the shared identity rule: whatever is typed
    // here becomes the business name/address everywhere (all name columns,
    // the address columns, and the BRC card), and each change is logged.
    const address = {
      addressLine1: clean(body.addressLine1),
      addressLine2: clean(body.addressLine2),
      city: clean(body.city),
      state: clean(body.state || 'NJ').toUpperCase().slice(0, 2) || 'NJ',
      zip: clean(body.zip)
    };
    const caseAddress = formatAddress({ addressLine1: application.address_line1, addressLine2: application.address_line2, city: application.city, state: application.state, zip: application.zip });
    const addressChanged = formatAddress(address).toUpperCase() !== caseAddress.toUpperCase();
    let zoneCheck = null;
    if (addressChanged && address.addressLine1) zoneCheck = await checkZone(formatAddress(address)).catch(() => null);
    const identity = identityPatch(application, {
      name: clean(body.businessName),
      address: addressChanged && address.addressLine1 ? address : undefined,
      zoneCheck
    });
    // Clearing the street entirely is allowed here (it was before) - it just
    // isn't something the BRC card can propagate.
    if (addressChanged && !address.addressLine1) {
      Object.assign(identity.patch, { address_line1: null, address_line2: address.addressLine2 || null, city: address.city || null, state: address.state, zip: address.zip || null });
    }

    const { data, error } = await supabase.from('uez_applications')
      .update({ ...patch, ...identity.patch })
      .eq('id', application.id)
      .select('*')
      .single();
    if (error) throw error;
    await logIdentityChanges(application.id, identity.changes, 'drawer', req.user.id, zoneCheck);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/admin/applications/:id', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('id, business_name_input')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const { data: documents, error: docsError } = await supabase.from('uez_documents')
      .select('storage_path')
      .eq('application_id', application.id);
    if (docsError) throw docsError;

    const storagePaths = (documents || []).map((doc) => doc.storage_path).filter(Boolean);
    if (storagePaths.length) {
      const { error: storageError } = await supabase.storage.from(DOCUMENT_BUCKET).remove(storagePaths);
      if (storageError) throw storageError;
    }

    const { error } = await supabase.from('uez_applications').delete().eq('id', application.id);
    if (error) throw error;
    res.json({ ok: true, id: application.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/brc-found', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const body = req.body || {};
    const registeredBusinessName = clean(body.registeredBusinessName) || clean(application.registered_business_name || application.brc_registered_name || application.business_name_input);
    if (!registeredBusinessName) return res.status(400).json({ error: 'Enter the official registered business name.' });

    // Merge onto what's already captured - this button must never blank out a
    // certificate number/dates the extension saved, and a form that still shows
    // the current values changes nothing.
    const existing = application.brc_data || {};
    const keep = (key) => clean(body[key]) || existing[key] || null;
    const brcData = {
      ...existing,
      taxpayerName: registeredBusinessName,
      tradeName: body.tradeName === undefined ? (existing.tradeName || null) : (clean(body.tradeName) || null),
      certificateNumber: keep('certificateNumber'),
      effectiveDate: keep('effectiveDate'),
      issuanceDate: keep('issuanceDate')
    };

    // The BRC card's address is one line. If it differs from the case's
    // address, it becomes the case address everywhere (newest edit wins).
    const typedAddress = clean(body.address);
    const caseAddress = formatAddress({ addressLine1: application.address_line1, addressLine2: application.address_line2, city: application.city, state: application.state, zip: application.zip });
    let resolved = null;
    if (typedAddress && typedAddress.toUpperCase() !== caseAddress.toUpperCase()) {
      resolved = await resolveBrcAddress(typedAddress).catch(() => null);
      if (!resolved) return res.status(400).json({ error: 'Could not read that address. Use the form "123 Main St, Lakewood, NJ 08701".' });
    }

    const { patch, changes } = identityPatch(application, {
      name: registeredBusinessName,
      address: resolved?.address,
      zoneCheck: resolved?.zoneCheck,
      brcData
    });
    const checkedAt = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications').update({
      ...patch,
      brc_status: 'found',
      brc_checked_at: application.brc_status === 'found' && application.brc_checked_at ? application.brc_checked_at : checkedAt,
      brc_last_error: null,
      updated_at: checkedAt
    }).eq('id', application.id).select('*').single();
    if (error) throw error;
    await logIdentityChanges(application.id, changes, 'brc_card', req.user.id, resolved?.zoneCheck);

    // Re-saving an already-found BRC is just an edit - don't stack up another
    // "BRC confirmed" event (and applicant-visible message) every click.
    if (application.brc_status === 'found') return res.json(data);
    await clearExplicitProcessStep(application.id, 'brc');

    await addStatusEvent(
      application.id,
      'brc_confirmed',
      'BRC confirmed',
      'COR confirmed your New Jersey Business Registration Certificate and is continuing your application.',
      req.user.id,
      true
    );

    // Recording that the BRC was found is a fact and stays automatic. Creating
    // MyNJ/PBS credentials is a separate, consequential action (it generates and
    // stores a real login) — it's an explicit admin action via
    // POST /admin/applications/:id/credentials/mynj, not a side effect of this.

    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/brc-not-found', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const checkedAt = new Date().toISOString();
    const { data, error } = await supabase.from('uez_applications').update({
      brc_status: 'not_found',
      brc_checked_at: checkedAt,
      brc_last_error: null,
      updated_at: checkedAt
    }).eq('id', application.id).select('*').single();
    if (error) throw error;
    await clearExplicitProcessStep(application.id, 'brc');
    // No auto-email here — recording "not found" is a fact, but telling the
    // applicant is a judgment/wording call. Sent explicitly via the "Send BRC
    // problem email" button, which uses this same brc_not_found template.

    await addStatusEvent(
      application.id,
      'waiting_for_brc',
      'BRC follow-up in progress',
      'COR is handling the New Jersey Business Registration Certificate follow-up.',
      req.user.id,
      false
    );

    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// The Lakewood grant portal's only "it worked" signal today is a text match on
// the confirmation page — no submission ID, nothing independently verifiable
// (unlike the LDC application, which gets a real JotForm submission ID + a
// signed PDF fetched via that ID). So instead of the extension marking the
// grant submitted outright, it reports a detection here, and an admin has to
// explicitly confirm via the existing /status endpoint below before anything
// (status, email) actually changes.
router.post('/admin/applications/:id/grant-submission/detected', requireUezAdmin, async (req, res) => {
  try {
    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('id')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    // The grant form's JotForm submission ID, when the extension could read it
    // off the thank-you page - the LDC's Airtable keys the grant on it, so
    // the LDC sync uses it to link this case exactly (services/ldcApprovals.js).
    const submissionId = /^\d{15,}$/.test(String(req.body?.submissionId || '')) ? String(req.body.submissionId) : null;
    const { error: eventError } = await supabase.from('uez_status_events').insert({
      application_id: application.id,
      status: 'grant_submission_detected',
      label: 'Possible grant submission detected',
      message: submissionId
        ? `The COR extension saw the Lakewood grant thank-you page (JotForm submission ID ${submissionId}). COR will confirm it against the LDC's records.`
        : 'The COR extension saw what looks like a successful Lakewood submission page, but there was no submission ID available to confirm it automatically. Review and confirm.',
      visible_to_applicant: false,
      created_by: req.user.id,
      metadata: submissionId ? { grantSubmissionId: submissionId } : {}
    });
    if (eventError) throw eventError;

    // The LDC's JotForm-to-Airtable import takes a moment; look for the new
    // record shortly after rather than waiting for the 30-minute timer.
    setTimeout(() => syncLdcApprovals({ force: true }), 2 * 60 * 1000);

    res.json({ ok: true, submissionId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// The admin drives the NJ UEZ certification wizard by hand (the extension only
// pre-fills fields it already has data for and never auto-submits a page -
// see brc-helper-extension/uez-application.js), then clicks "Capture" on
// whichever page shows the finished/pending certificate. This renders that
// screenshot into a PDF the same way the BRC capture route does
// (backend/routes/uezBrc.js) and uploads it as the uez_pending_certification
// document, which is what actually flips the step - see the
// documentType === 'uez_pending_certification' branch in
// POST /applications/:id/documents above.
// The extension records each page of NJ's UEZ Certification Application it
// sees (field names, types, labels, choices - not what was typed), so the
// prefill can be mapped against the real form instead of guessed names.
// Stored as a hidden status event on the case; one row per page per visit.
router.post('/admin/applications/:id/uez-form-recording', requireUezAdmin, async (req, res) => {
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    const page = String(req.body?.page || '').slice(0, 40);
    const fields = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 400) : [];
    if (!page || !fields.length) return res.status(400).json({ error: 'Nothing to record.' });
    const { error } = await supabase.from('uez_status_events').insert({
      application_id: application.id,
      status: 'uez_form_recorded',
      label: `NJ UEZ form page ${page} recorded`,
      message: `${fields.length} fields`,
      visible_to_applicant: false,
      created_by: req.user.id,
      metadata: {
        page,
        url: String(req.body?.url || '').slice(0, 500),
        title: String(req.body?.title || '').slice(0, 300),
        headings: Array.isArray(req.body?.headings) ? req.body.headings.slice(0, 30) : [],
        fields
      }
    });
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/uez-application-captured', requireUezAdmin, async (req, res) => {
  let browser;
  try {
    const application = await getOwnedApplication(req.params.id, req.user);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const screenshotBase64 = typeof req.body?.screenshotBase64 === 'string' ? req.body.screenshotBase64.trim() : '';
    const submittedId = typeof req.body?.submittedId === 'string' ? req.body.submittedId.trim() : '';
    if (!screenshotBase64) return res.status(400).json({ error: 'The captured UEZ application page was empty.' });

    let imageBuffer;
    try { imageBuffer = Buffer.from(screenshotBase64, 'base64'); } catch (_) { imageBuffer = null; }
    if (!imageBuffer || imageBuffer.length < 100 || imageBuffer.subarray(1, 4).toString('ascii') !== 'PNG') {
      return res.status(400).json({ error: 'The captured UEZ application page was not a valid PNG.' });
    }

    browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--no-sandbox'] });
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(`<!doctype html><html><head><style>@page{size:Letter;margin:.35in}html,body{margin:0;padding:0;background:#fff}body{display:flex;align-items:flex-start;justify-content:center}img{display:block;max-width:100%;height:auto}</style></head><body><img src="data:image/png;base64,${screenshotBase64}"></body></html>`, { waitUntil: 'load', timeout: 15000 });
    const pdf = await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '0.35in', right: '0.35in', bottom: '0.35in', left: '0.35in' } });
    if (!pdf || pdf.length < 100 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('COR could not render the UEZ application page as a valid PDF.');
    }

    const filename = submittedId
      ? `NJ-UEZ-Certification-Application-${submittedId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)}.pdf`
      : 'NJ-UEZ-Certification-Application.pdf';
    const storagePath = `${application.applicant_user_id}/${application.id}/${Date.now()}-${crypto.randomUUID()}-${filename}`;
    const { error: storageError } = await supabase.storage.from(DOCUMENT_BUCKET).upload(storagePath, pdf, { contentType: 'application/pdf', upsert: false });
    if (storageError) throw storageError;

    const { data: document, error: documentError } = await supabase.from('uez_documents').insert({
      application_id: application.id,
      document_type: 'uez_pending_certification',
      storage_path: storagePath,
      filename,
      source: 'admin_upload',
      status: 'received',
      metadata: { mimeType: 'application/pdf', size: pdf.length, capturedBy: 'chrome_extension', submittedId: submittedId || null },
      created_by: req.user.id
    }).select('id, document_type, filename, source, status, metadata, created_at').single();
    if (documentError) throw documentError;

    // Same milestone the generic upload route already applies for this
    // document type - duplicated here (not called directly, since that logic
    // lives inline in the multipart route above) rather than left out, so
    // this capture path advances the step exactly like a manual upload would.
    if (application.uez_application_status !== 'approved') {
      const now = new Date().toISOString();
      const { error: appError } = await supabase.from('uez_applications').update({
        uez_application_status: 'applied',
        uez_application_submitted: true,
        updated_at: now
      }).eq('id', application.id);
      if (appError) throw appError;

      await clearExplicitProcessStep(application.id, 'uez_enrollment');
      await addStatusEvent(
        application.id,
        'uez_application_submitted',
        'UEZ application submitted',
        submittedId
          ? `Your UEZ Pending Certification application was submitted (confirmation ${submittedId}) and is awaiting New Jersey state approval.`
          : 'Your UEZ Pending Certification application was submitted and is awaiting New Jersey state approval.',
        req.user.id,
        true
      );
    }

    res.status(201).json({ application, document });
  } catch (err) {
    res.status(400).json({ error: err.message });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
});

router.post('/admin/applications/:id/status', requireUezAdmin, async (req, res) => {
  try {
    const status = String(req.body?.status || '').trim();
    if (!status) return res.status(400).json({ error: 'Status is required.' });

    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const data = await setApplicationStatus(application, status, {
      label: req.body?.label,
      message: req.body?.message,
      visibleToApplicant: req.body?.visibleToApplicant !== false,
      userId: req.user.id
    });
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// The admin's overall-status change (the status dropdown on a case). Shared
// with the /api/v1 key-based API (routes/apiV1.js) so a change from Muse
// behaves exactly like one made in the admin.
async function setApplicationStatus(application, status, { label, message, visibleToApplicant = true, userId = null } = {}) {
  const overallStatus = status === 'cancelled'
    ? 'cancelled'
    : status === 'call_state'
      ? 'call_state'
      : status === 'ready_for_submission'
        ? 'ready_for_submission'
        : ['grant_submitted', 'applied', 'submitted'].includes(status)
          ? 'applied'
          : status === 'not_started'
            ? 'not_started'
            : application.status === 'applied' ? 'applied' : 'in_progress';

  const { data, error } = await supabase.from('uez_applications').update({
    status: overallStatus,
    updated_at: new Date().toISOString()
  }).eq('id', application.id).select('*').single();
  if (error) throw error;
  // grant_submission's derived state reads application.status directly
  // (deriveDefaultProcessStep, caseLogic) - only clear when this write
  // actually changes what that step sees.
  if (overallStatus === 'applied') await clearExplicitProcessStep(application.id, 'grant_submission');

  await addStatusEvent(
    application.id,
    status,
    label || 'Application updated',
    message || 'COR updated your application.',
    userId,
    visibleToApplicant
  );
  // No auto-email - the admin sends the "Grant submitted" confirmation via
  // the "Send email" button, which opens the composer to preview/edit first.
  return data;
}

// --- Case notes: a fast, journal-style, admin-only notes area -----------------
// Deliberately separate from uez_status_events/Activity — notes are things Chaim
// wrote on purpose, Activity is what the system/platform did. Notes are never
// cross-logged into Activity, to keep the Activity trail from getting noisy.

// Generalized from the original notes-only "attachAuthorNames" so
// uez_process_steps rows can resolve `updated_by` -> `updated_by_name` the
// same way notes resolve `author_id` -> `author_name`, without a near-duplicate.
async function attachUserNames(rows, idKey, nameKey) {
  const list = rows || [];
  const userIds = [...new Set(list.map((row) => row[idKey]).filter(Boolean))];
  if (!userIds.length) return list.map((row) => ({ ...row, [nameKey]: null }));
  const { data: profiles } = await supabase.from('profiles')
    .select('id, first_name, last_name, email')
    .in('id', userIds);
  const byId = new Map((profiles || []).map((profile) => [profile.id, profile]));
  return list.map((row) => {
    const profile = byId.get(row[idKey]);
    const name = profile ? [profile.first_name, profile.last_name].filter(Boolean).join(' ').trim() : '';
    return { ...row, [nameKey]: name || profile?.email || null };
  });
}

async function attachAuthorNames(notes) {
  return attachUserNames(notes, 'author_id', 'author_name');
}

router.get('/admin/applications/:id/notes', requireUezAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('uez_case_notes')
      .select('*')
      .eq('application_id', req.params.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(await attachAuthorNames(data));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/applications/:id/notes', requireUezAdmin, async (req, res) => {
  try {
    const body = String(req.body?.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Note cannot be empty.' });

    const { data, error } = await supabase.from('uez_case_notes').insert({
      application_id: req.params.id,
      author_id: req.user.id,
      body
    }).select('*').single();
    if (error) {
      if (/foreign key|violates/i.test(error.message || '')) return res.status(404).json({ error: 'Application not found' });
      throw error;
    }
    const [withAuthor] = await attachAuthorNames([data]);
    res.status(201).json(withAuthor);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/admin/applications/:id/notes/:noteId', requireUezAdmin, async (req, res) => {
  try {
    const body = String(req.body?.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Note cannot be empty.' });

    const { data, error } = await supabase.from('uez_case_notes')
      .update({ body, updated_at: new Date().toISOString() })
      .eq('id', req.params.noteId)
      .eq('application_id', req.params.id)
      .select('*')
      .single();
    if (error || !data) return res.status(404).json({ error: 'Note not found' });
    const [withAuthor] = await attachAuthorNames([data]);
    res.json(withAuthor);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/admin/applications/:id/notes/:noteId', requireUezAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('uez_case_notes')
      .delete()
      .eq('id', req.params.noteId)
      .eq('application_id', req.params.id)
      .select('id')
      .single();
    if (error || !data) return res.status(404).json({ error: 'Note not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Process steps: Chaim's own operational verdict per workflow step ---------
// Purely an overlay on top of the existing factual columns (brc_status,
// tax_clearance_status, etc.) — never a replacement for them. No row here
// means "derive a display default from the facts" (see caseLogic.js
// deriveDefaultProcessStep on the frontend); this table only exists for the
// cases where Chaim's own read of the case differs from what the facts alone
// would suggest, or where he wants to record a reason/manual note.
// Order mirrors the canonical PROCESS_STEP_KEYS in src/admin/caseLogic.js (not
// shared/imported across the frontend/backend boundary — keep in sync by hand).
const PROCESS_STEP_KEYS = ['formation', 'brc', 'pbs_mynj', 'tax_clearance', 'uez_enrollment', 'ldc_application', 'payment', 'grant_submission'];
const PROCESS_STEP_STATES = ['not_started', 'in_progress', 'waiting', 'complete', 'not_applicable', 'manual'];
const WAITING_ON_VALUES = ['applicant', 'accountant', 'nj_state', 'document', 'cor_follow_up'];
const PROCESS_STEP_LABELS = {
  formation: 'Formation', brc: 'BRC', pbs_mynj: 'PBS / MyNJ', tax_clearance: 'Tax clearance',
  uez_enrollment: 'UEZ enrollment', ldc_application: 'LDC application', grant_submission: 'Grant submission', payment: 'Payment'
};

// Saves one step's status chip and logs it. Shared with the /api/v1 key-based
// API (routes/apiV1.js) so a change from Muse behaves exactly like the admin's.
async function setProcessStep(applicationId, stepKey, { state, waitingOn, waitingSince, waitingReason, manualNote }, userId = null) {
  const isWaiting = state === 'waiting';
  const row = {
    application_id: applicationId,
    step_key: stepKey,
    state,
    waiting_on: isWaiting ? (waitingOn || null) : null,
    waiting_since: isWaiting ? (waitingSince || null) : null,
    waiting_reason: isWaiting ? (waitingReason || null) : null,
    manual_note: typeof manualNote === 'string' ? manualNote : null,
    updated_by: userId,
    updated_at: new Date().toISOString()
  };

  const { data, error } = await supabase.from('uez_process_steps')
    .upsert(row, { onConflict: 'application_id,step_key' })
    .select('*')
    .single();
  if (error) throw error;

  await addStatusEvent(
    applicationId,
    'process_step_updated',
    `${PROCESS_STEP_LABELS[stepKey] || stepKey} marked ${state.replace('_', ' ')}`,
    manualNote || waitingReason || null,
    userId,
    false
  );
  return data;
}

router.put('/admin/applications/:id/process-steps/:stepKey', requireUezAdmin, async (req, res) => {
  try {
    const stepKey = req.params.stepKey;
    if (!PROCESS_STEP_KEYS.includes(stepKey)) return res.status(404).json({ error: 'Unknown process step.' });

    const body = req.body || {};
    const state = String(body.state || '').trim();
    if (!PROCESS_STEP_STATES.includes(state)) {
      return res.status(400).json({ error: `State must be one of: ${PROCESS_STEP_STATES.join(', ')}.` });
    }
    if (body.waitingOn && !WAITING_ON_VALUES.includes(body.waitingOn)) {
      return res.status(400).json({ error: `waitingOn must be one of: ${WAITING_ON_VALUES.join(', ')}.` });
    }
    if (body.waitingOn && state !== 'waiting') {
      return res.status(400).json({ error: 'waitingOn can only be set when state is "waiting".' });
    }

    const { data: application, error: appError } = await supabase.from('uez_applications')
      .select('id').eq('id', req.params.id).single();
    if (appError || !application) return res.status(404).json({ error: 'Application not found' });

    const data = await setProcessStep(application.id, stepKey, { ...body, state }, req.user.id);
    const [withName] = await attachUserNames([data], 'updated_by', 'updated_by_name');
    res.json(withName);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Clears an explicit verdict, reverting the card to the calculated default
// (deriveDefaultProcessStep) - the status pill saves instantly with no
// confirm step, so a stray click can otherwise leave a wrong value stuck
// with no way back to "let the facts decide" short of guessing the right
// state by hand.
router.delete('/admin/applications/:id/process-steps/:stepKey', requireUezAdmin, async (req, res) => {
  try {
    const stepKey = req.params.stepKey;
    if (!PROCESS_STEP_KEYS.includes(stepKey)) return res.status(404).json({ error: 'Unknown process step.' });

    const { error } = await supabase.from('uez_process_steps')
      .delete()
      .eq('application_id', req.params.id)
      .eq('step_key', stepKey);
    if (error) throw error;

    await addStatusEvent(
      req.params.id,
      'process_step_reset',
      `${PROCESS_STEP_LABELS[stepKey] || stepKey} reset to auto`,
      null,
      req.user.id,
      false
    );

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
// For the /api/v1 key-based API (routes/apiV1.js): same loaders and upload
// path the admin uses, so Muse sees and does exactly what the admin does.
module.exports.loadAdminApplicationRows = loadAdminApplicationRows;
module.exports.loadAdminApplicationDetail = loadAdminApplicationDetail;
module.exports.saveUploadedDocument = saveUploadedDocument;
module.exports.setApplicationStatus = setApplicationStatus;
module.exports.recordPayment = recordPayment;
module.exports.setProcessStep = setProcessStep;
module.exports.DOCUMENT_BUCKET = DOCUMENT_BUCKET;
module.exports.ALLOWED_MIME_TYPES = ALLOWED_MIME_TYPES;
