// Pure, side-effect-free logic for deriving an applicant's case state, stage,
// and "what needs to happen next" — extracted out of AdminPage.jsx so it can
// be unit tested directly (see src/admin/caseLogic.test.js), and shared with the
// backend API (backend/routes/apiV1.js) so both compute the same answers, instead of only
// being exercised indirectly by clicking through the admin UI.
//
// Nothing in this file touches React, the DOM, or the network — it only
// transforms plain data (an application row, a document list, etc.) into
// plain output (a label, a boolean, a sorted bucket). That's what makes it
// testable without mocking anything.

export const REQUIRED_GRANT_DOCUMENTS = [
  ['formation', 'Certificate of Formation'],
  ['brc', 'Business Registration Certificate'],
  ['tax_clearance', 'Tax Clearance Letter'],
  ['uez_pending_certification', 'UEZ Pending Certification'],
  ['uez_approval_email', 'UEZ Approval Email'],
  ['ldc_application', 'Signed LDC Application']
];

export function statusLabel(status) {
  return status === 'applied' || status === 'grant_submitted' ? 'Applied' : 'In Progress';
}

// Once New Jersey's own BRC lookup confirms a business's registered name,
// that's the name COR should show as *the* business name everywhere it's
// used as this case's identity (sidebar, case header) - it's the state's
// record of truth, and can legitimately differ from what the applicant
// typed at signup (a DBA, a typo, a shortened name). The self-reported
// business_name_input is still shown separately, alongside the registered
// name, on the Business details card for comparison.
export function displayBusinessName(app) {
  return app?.registered_business_name || app?.brc_registered_name || app?.business_name_input || '';
}

export function programLabel(code) {
  return code === 'lakewood_technology_grant' ? 'Lakewood LDC Technology Grant' : (code || 'UEZ enrollment');
}

export function documentLabel(type) {
  if (type === 'formation') return 'Formation document';
  if (type === 'brc') return 'BRC';
  if (type === 'uez_approval_email') return 'UEZ approval email';
  if (type === 'tax_clearance') return 'Tax-clearance letter';
  if (type === 'ldc_application') return 'LDC incentive application';
  if (type === 'supporting') return 'Supporting';
  if (type === 'sole_prop_declaration') return 'Sole proprietorship declaration';
  return type;
}


export function formatSsn(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 9) return value || '—';
  return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
}

export function formatPhoneInput(value) {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 10);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

export function formatSsnInput(value) {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 9);
  if (digits.length <= 3) return digits;
  if (digits.length <= 5) return `${digits.slice(0, 3)}-${digits.slice(3)}`;
  return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
}

export function formatDob(value) {
  const text = String(value || '').trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[2]}/${iso[3]}/${iso[1]}`;
  return text;
}

export function formatTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} · ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
}

export function formatDobInput(value) {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

export function uezStatusLabel(value) {
  if (value === 'approved') return 'Approved';
  if (value === 'applied') return 'Applied';
  return 'Not Started';
}

export function paymentStatusLabel(value) {
  if (value === 'paid') return 'Paid';
  if (value === 'client_reported') return 'Client says paid';
  return 'Not recorded';
}

export function adminStageLabel(app) {
  const types = new Set(app.document_types || []);
  if (app.status === 'applied' || app.status === 'grant_submitted') return 'SUBMITTED';
  if ((app.required_document_ready_count || 0) >= 5) return 'READY TO SUBMIT';
  if (app.uez_application_status === 'approved') return 'GRANT DOCS';
  if (app.uez_application_status === 'applied') return 'UEZ PENDING';
  if (app.pbs_account_created) return 'PBS READY';
  if (types.has('brc')) return 'PBS SETUP';
  if (app.submitted_at) return 'BRC';
  return 'APPLICANT SIGNUP';
}

// Shared by adminQueueInfo's urgent-review tier (first match wins, feeds the
// Recommended-action banner) and attentionItems (every match, feeds the
// "Needs attention" strip) — one definition instead of two hand-maintained
// lists that used to drift: same five conditions, sometimes different
// wording, no guarantee they'd ever agree on what's actually urgent.
const URGENT_REVIEW_ITEMS = [
  {
    test: (app) => Boolean(app.tax_clearance_recheck_requested_at),
    action: 'Recheck Tax Clearance',
    attention: 'Client says the tax-clearance issue is resolved — recheck Tax Clearance',
    rank: 0, stepKey: 'tax_clearance'
  },
  {
    test: (app) => app.payment_status === 'client_reported',
    action: 'Confirm payment',
    attention: 'Client says payment was sent',
    rank: 1, stepKey: 'payment'
  },
  {
    test: (app) => app.brc_status === 'client_created',
    action: 'Recheck BRC',
    attention: 'Client says BRC was created — recheck BRC',
    rank: 2, stepKey: 'brc'
  },
  {
    test: (app) => app.brc_status === 'uploaded',
    action: 'Review BRC',
    attention: 'Client uploaded a Business Registration Certificate — review it',
    rank: 3, stepKey: 'brc'
  },
  {
    test: (app, types, formationReview) => types.has('formation') && formationReview === 'not_reviewed',
    action: 'Review Formation',
    attention: 'Review Certificate of Formation',
    rank: 4, stepKey: 'formation'
  },
  {
    test: (app, types, _formationReview, approvalReview) => types.has('uez_approval_email') && approvalReview === 'not_reviewed',
    action: 'Review UEZ approval',
    attention: 'Review UEZ approval email',
    rank: 5, stepKey: 'uez_enrollment'
  }
];

// True when any URGENT_REVIEW_ITEMS check fires - the client did something
// (paid, uploaded, says it's resolved) that needs a human look right now,
// whatever the step chips currently say.
export function hasUrgentReview(app) {
  const types = new Set(app.document_types || []);
  const formationReview = app.formation_review_status || 'not_reviewed';
  const approvalReview = app.uez_approval_review_status || 'not_reviewed';
  return URGENT_REVIEW_ITEMS.some((item) => item.test(app, types, formationReview, approvalReview));
}

// Tax Clearance and UEZ Enrollment are worked in parallel in real life — an
// issue on one doesn't mean COR waits before pushing on the other. So each is
// evaluated independently here instead of one hiding the other behind an
// early return; adminQueueInfo below combines them into a primary + optional
// secondaryAction instead of picking just one and going silent on the rest.
function uezEnrollmentStepEntry(app, types, approvalReview) {
  const status = app.uez_application_status;
  if (!status || status === 'not_started') {
    return { bucket: 'needs', action: 'UEZ application next', tone: 'danger', rank: 7, stepKey: 'uez_enrollment' };
  }
  if (status === 'applied') {
    if (types.has('uez_approval_email') && approvalReview === 'rejected') {
      return { bucket: 'waiting', action: 'Waiting for UEZ email replacement', tone: 'warn', rank: 52, stepKey: 'uez_enrollment' };
    }
    if (!types.has('uez_approval_email') || approvalReview !== 'approved') {
      return { bucket: 'waiting', action: 'Waiting for UEZ approval', tone: 'quiet', rank: 55, stepKey: 'uez_enrollment' };
    }
  }
  return null; // approved — satisfied, nothing to surface
}

function taxClearanceStepEntry(app, types) {
  const status = app.tax_clearance_status || (app.tax_clearance_good ? 'good' : 'no');
  if (status !== 'good' || !types.has('tax_clearance')) {
    if (status === 'issue' || types.has('tax_clearance_issue')) {
      return { bucket: 'waiting', action: 'Tax clearance issue — waiting on client', tone: 'warn', rank: 51, stepKey: 'tax_clearance' };
    }
    return { bucket: 'needs', action: 'Fetch tax clearance', tone: 'danger', rank: 8, stepKey: 'tax_clearance' };
  }
  return null; // good — satisfied, nothing to surface
}

// needs beats waiting; within the same bucket, lower rank wins — the same
// bucket-then-rank precedence filterAndSortApplications already uses below.
function pickPrimaryAndSecondary(uezEntry, taxEntry) {
  if (!uezEntry) return [taxEntry, null];
  if (!taxEntry) return [uezEntry, null];
  const weight = { needs: 0, waiting: 1 };
  const uezWeight = weight[uezEntry.bucket] ?? 9;
  const taxWeight = weight[taxEntry.bucket] ?? 9;
  if (uezWeight !== taxWeight) return uezWeight < taxWeight ? [uezEntry, taxEntry] : [taxEntry, uezEntry];
  return uezEntry.rank <= taxEntry.rank ? [uezEntry, taxEntry] : [taxEntry, uezEntry];
}

// The single most important derivation in the admin app: given one applicant
// row, decide what bucket they're in (needs my action / waiting / ready /
// submitted) and what the one recommended next action is. This is what
// sorts and labels every row in the admin sidebar — if this logic is wrong,
// an applicant can silently sit unattended, so it gets real test coverage.
export function adminQueueInfo(app) {
  const types = new Set(app.document_types || []);
  const formationReview = app.formation_review_status || 'not_reviewed';
  const approvalReview = app.uez_approval_review_status || 'not_reviewed';
  const submittedGrant = app.status === 'applied' || app.status === 'grant_submitted';
  const stage = adminStageLabel(app);

  // Immediate human-review items always win.
  for (const item of URGENT_REVIEW_ITEMS) {
    if (item.test(app, types, formationReview, approvalReview)) {
      return { bucket: 'needs', action: item.action, tone: 'danger', stage, rank: item.rank, stepKey: item.stepKey };
    }
  }

  if (submittedGrant) return { bucket: 'submitted', action: 'Grant submitted', tone: 'submitted', stage, rank: 0, stepKey: 'grant_submission' };
  if (!app.submitted_at) return { bucket: 'waiting', action: 'Applicant still completing signup', tone: 'quiet', stage, rank: 80, stepKey: null };

  // Process sequence after the applicant submits.
  if (!types.has('brc')) {
    if (app.brc_status === 'not_found') return { bucket: 'waiting', action: 'Waiting on BRC follow-up', tone: 'warn', stage, rank: 50, stepKey: 'brc' };
    return { bucket: 'needs', action: 'Fetch BRC', tone: 'danger', stage, rank: 5, stepKey: 'brc' };
  }

  if (app.has_existing_pbs_account == null) return { bucket: 'needs', action: 'Confirm PBS account answer', tone: 'danger', stage, rank: 6, stepKey: 'pbs_mynj' };
  if (!app.pbs_account_created) return { bucket: 'needs', action: 'Set up PBS', tone: 'danger', stage, rank: 6, stepKey: 'pbs_mynj' };

  const uezEntry = uezEnrollmentStepEntry(app, types, approvalReview);
  const taxEntry = taxClearanceStepEntry(app, types);
  if (uezEntry || taxEntry) {
    const [primary, secondary] = pickPrimaryAndSecondary(uezEntry, taxEntry);
    return {
      bucket: primary.bucket, action: primary.action, tone: primary.tone, stage,
      rank: primary.rank, stepKey: primary.stepKey,
      secondaryAction: secondary ? { action: secondary.action, stepKey: secondary.stepKey, tone: secondary.tone, bucket: secondary.bucket } : null
    };
  }

  if (!app.is_sole_proprietorship && !types.has('formation')) return { bucket: 'waiting', action: 'Waiting for Formation document', tone: 'warn', stage, rank: 53, stepKey: 'formation' };
  if (types.has('formation') && formationReview === 'rejected') return { bucket: 'waiting', action: 'Waiting for Formation replacement', tone: 'warn', stage, rank: 54, stepKey: 'formation' };

  if (app.payment_status !== 'paid') return { bucket: 'waiting', action: 'Waiting for payment', tone: 'quiet', stage, rank: 60, stepKey: 'payment' };

  if (!types.has('ldc_application')) return { bucket: 'needs', action: 'Fill out LDC application', tone: 'danger', stage, rank: 9, stepKey: 'ldc_application' };

  if ((app.required_document_ready_count || 0) >= 5) return { bucket: 'ready', action: 'Ready for grant submission', tone: 'ready', stage, rank: 0, stepKey: 'grant_submission' };

  return { bucket: 'waiting', action: 'Waiting for next document', tone: 'quiet', stage, rank: 70, stepKey: null };
}

export function docFor(detail, type) {
  return [...(detail?.documents || [])].reverse().find((doc) => doc.document_type === type) || null;
}

// Every document of a type, oldest first - docFor() above only ever surfaces
// the newest one, which is right for "what's the current formation doc" but
// hides older uploads of the same type instead of letting an admin browse or
// delete them.
export function docsFor(detail, type) {
  return (detail?.documents || []).filter((doc) => doc.document_type === type);
}

export function formationSatisfied(detail) {
  const formation = docFor(detail, 'formation');
  if (!formation) return Boolean(detail?.application?.is_sole_proprietorship);
  return detail?.application?.formation_review_status === 'approved';
}

export function packetReady(detail) {
  return formationSatisfied(detail)
    && Boolean(docFor(detail, 'brc'))
    && Boolean(docFor(detail, 'uez_approval_email'))
    && detail?.application?.uez_approval_review_status === 'approved'
    && Boolean(docFor(detail, 'tax_clearance'))
    && Boolean(docFor(detail, 'ldc_application'));
}

export function readyDocumentCount(detail) {
  return (formationSatisfied(detail) ? 1 : 0)
    + (docFor(detail, 'brc') ? 1 : 0)
    + (docFor(detail, 'uez_approval_email') && detail?.application?.uez_approval_review_status === 'approved' ? 1 : 0)
    + (docFor(detail, 'tax_clearance') ? 1 : 0)
    + (docFor(detail, 'ldc_application') ? 1 : 0);
}

export function attentionItems(detail) {
  if (!detail) return [];
  const app = detail.application;
  const types = new Set(app.document_types || []);
  const formationReview = app.formation_review_status || 'not_reviewed';
  const approvalReview = app.uez_approval_review_status || 'not_reviewed';
  const items = URGENT_REVIEW_ITEMS
    .filter((item) => item.test(app, types, formationReview, approvalReview))
    .map((item) => item.attention);
  // Formation-rejected isn't in the urgent-review picker above (it already
  // surfaces as its own 'waiting' state further down adminQueueInfo's
  // waterfall, and on the Formation process card itself) but it's still
  // worth flagging here alongside the others.
  if (types.has('formation') && formationReview === 'rejected') items.push('Certificate of Formation marked wrong');
  return items;
}

// Lakewood grant submission is the one step in the whole app where "did this
// succeed" is genuinely ambiguous (see backend/routes/uez.js and
// brc-helper-extension/grant-jotform.js for why) — this decides whether the
// "Confirm grant submitted" banner should show, by comparing the most recent
// detection event against the most recent confirmation event.
export function grantSubmissionLikelyDetected(detail) {
  if (!detail) return false;
  if (detail.application.status === 'applied' || detail.application.status === 'grant_submitted') return false;
  const events = detail.statusEvents || [];
  const lastDetected = [...events].reverse().find((e) => e.status === 'grant_submission_detected');
  if (!lastDetected) return false;
  const lastConfirmed = [...events].reverse().find((e) => e.status === 'grant_submitted');
  return !lastConfirmed || new Date(lastDetected.created_at) > new Date(lastConfirmed.created_at);
}

// Sourced from uez_status_events rows already on `detail` (addEmailActivity
// in backend/routes/uezEmail.js writes `Email sent: ${templateKey}` on a
// successful manual send, `Email not sent: ${templateKey}` on failure/skip,
// and stamps the Resend message id into the event's metadata so the case
// page can link straight to it). Exact match on both status and the full
// label - never substring-matched - so a failed send can never be mistaken
// for a successful one.
export function lastEmailSent(detail, templateKey) {
  const events = detail?.statusEvents || [];
  const match = [...events].reverse().find(
    (e) => e.status === 'admin_email_sent' && e.label === `Email sent: ${templateKey}`
  );
  if (!match) return null;
  return { createdAt: match.created_at, providerMessageId: match.metadata?.providerMessageId || null, link: emailLink(detail, match.metadata) };
}

// Where "View email" goes for a logged send: the Gmail message (sends since
// the Gmail switch) or the Resend dashboard (older sends).
export function emailLink(detail, metadata) {
  if (metadata?.gmailMessageId) {
    const message = (detail?.messages || []).find((m) => m.gmailMessageId === metadata.gmailMessageId);
    return message?.gmailLink || `https://mail.google.com/mail/u/0/#all/${metadata.gmailMessageId}`;
  }
  if (metadata?.providerMessageId) return `https://resend.com/emails/${metadata.providerMessageId}`;
  return null;
}

// Long client replies quote the whole thread underneath; show only what's new.
export function stripQuotedReply(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const cut = lines.findIndex((line, i) => (
    /^On .+wrote:\s*$/.test(line.trim())
    || (/^On .+/.test(line.trim()) && /wrote:\s*$/.test((lines[i + 1] || '').trim()))
    || /^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())
    || /^-{5,}\s*Forwarded message/i.test(line.trim())
    || (/^From: /.test(line) && /^(Sent|Date): /.test(lines[i + 1] || ''))
  ));
  const kept = (cut >= 0 ? lines.slice(0, cut) : lines).filter((line) => !/^>/.test(line));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function businessAddressLine(app) {
  return [app?.address_line1, app?.address_line2, app?.city, [app?.state, app?.zip].filter(Boolean).join(' ')]
    .map((v) => String(v || '').trim()).filter(Boolean).join(', ');
}

// The BRC card's editable fields, always seeded from the case's current
// identity - re-run after every refresh so a finished Fetch BRC shows up
// (and "Save" never pushes stale values back).
export function brcFormFrom(app) {
  const brc = app?.brc_data || {};
  return {
    registeredBusinessName: displayBusinessName(app),
    tradeName: brc.tradeName || '',
    address: businessAddressLine(app) || brc.address || ''
  };
}

// Result of checking the business address against the UEZ map (set when the
// BRC or a manual edit changed it). null = never checked / in the zone.
export function addressZoneWarning(app) {
  const check = app?.brc_data?.zoneCheck;
  if (!check || check.inUez !== false) return null;
  if (check.status === 'po_box') return 'This is a PO Box, not a physical address in the UEZ.';
  if (check.status === 'address_not_found') return 'This address could not be found on the UEZ map.';
  if (check.status === 'inactive_uez') return 'This address is in an inactive UEZ.';
  return 'This address is NOT in the UEZ.';
}

export function applicationDraftFrom(app) {
  return {
    contactEmail: app.contact_email || '',
    contactPhone: formatPhoneInput(app.contact_phone),
    // One name: the case's business name (BRC name once found). Saving it
    // writes every name column, so there's no separate "registered" field.
    businessName: displayBusinessName(app),
    ein: app.ein || '',
    businessDescription: app.business_description || '',
    yearFounded: app.year_founded ?? '',
    isSoleProprietorship: app.is_sole_proprietorship === true,
    fullTimeEmployees: app.full_time_employees ?? '',
    partTimeEmployees: app.part_time_employees ?? '',
    hasDba: app.has_dba == null ? '' : (app.has_dba ? 'yes' : 'no'),
    dbaName: app.dba_name || '',
    grantAmountRequested: app.grant_amount_requested ?? (app.program_code === 'lakewood_technology_grant' ? 5000 : ''),
    addressLine1: app.address_line1 || '',
    addressLine2: app.address_line2 || '',
    city: app.city || '',
    state: app.state || 'NJ',
    zip: app.zip || ''
  };
}

export function ownerDraftFrom(owner = {}) {
  return {
    title: owner.title || '',
    firstName: owner.firstName || '',
    lastName: owner.lastName || '',
    email: owner.email || '',
    phone: formatPhoneInput(owner.phone),
    dob: formatDob(owner.dob),
    ssn: formatSsnInput(owner.ssn),
    ownershipPercent: owner.ownershipPercent ?? '',
    positionTitle: owner.positionTitle || '',
    addressLine1: owner.addressLine1 || '',
    addressLine2: owner.addressLine2 || '',
    city: owner.city || '',
    state: owner.state || 'NJ',
    zip: owner.zip || ''
  };
}

// Sidebar search + filter + sort, extracted from AdminPage.jsx's useMemo so
// the ordering rules (which bucket wins, then which rank within a bucket,
// then oldest-first) are unit tested directly rather than only visible by
// eyeballing the sidebar.
// Shared by the sidebar and filterAndSortApplications: business name, email,
// EIN, owner names, and phone numbers (contact + owners). Phones are compared
// digits-only, so "732-555" finds "(732) 555-1234".
export function applicationMatchesSearch(app, search) {
  const q = String(search || '').trim().toLowerCase();
  if (!q) return true;
  const owners = app.owners_search || [];
  const textValues = [
    app.business_name_input, app.registered_business_name, app.contact_email, app.ein,
    ...owners.flatMap((o) => [o.first_name, o.last_name, `${o.first_name || ''} ${o.last_name || ''}`.trim()])
  ];
  if (textValues.some((value) => String(value || '').toLowerCase().includes(q))) return true;
  const qDigits = q.replace(/\D/g, '');
  if (qDigits.length < 3 || !/^[\d\s()+.-]+$/.test(q)) return false;
  return [app.contact_phone, ...owners.map((o) => o.phone)]
    .some((phone) => String(phone || '').replace(/\D/g, '').includes(qDigits));
}

export function filterAndSortApplications(applications, filter, search) {
  return (applications || [])
    .filter((app) => {
      if (!applicationMatchesSearch(app, search)) return false;
      if (filter === 'all') return true;
      return adminQueueInfo(app).bucket === filter;
    })
    .sort((a, b) => {
      const qa = adminQueueInfo(a);
      const qb = adminQueueInfo(b);
      const bucketPriority = { needs: 0, ready: 1, waiting: 2, submitted: 3 };
      const bucketDelta = (bucketPriority[qa.bucket] ?? 9) - (bucketPriority[qb.bucket] ?? 9);
      if (bucketDelta) return bucketDelta;
      if (qa.rank !== qb.rank) return qa.rank - qb.rank;
      // created_at, not updated_at: nearly every admin action on a case
      // bumps updated_at, and this tiebreaker used to run on that value —
      // so touching a case (a status click, an email send, anything)
      // reshuffled its position in the list on the very next refetch.
      // created_at never changes after signup, so ties now stay put.
      const aTime = new Date(a.created_at || 0).getTime();
      const bTime = new Date(b.created_at || 0).getTime();
      return aTime - bTime;
    });
}

export function queueCounts(applications) {
  const list = applications || [];
  return {
    needs: list.filter((app) => adminQueueInfo(app).bucket === 'needs').length,
    waiting: list.filter((app) => adminQueueInfo(app).bucket === 'waiting').length,
    ready: list.filter((app) => adminQueueInfo(app).bucket === 'ready').length,
    submitted: list.filter((app) => adminQueueInfo(app).bucket === 'submitted').length,
    all: list.length
  };
}

// --- Process model (the 8-card case-page redesign) ----------------------------
// uez_process_steps is a purely additive operational overlay: an admin's own
// verdict on where a step stands, layered on top of (never replacing) the
// factual columns below. When no explicit row exists yet for a step, the UI
// falls back to a *display-only* derived default computed here — never
// written back to the DB, recomputed fresh on every read, so there's no
// backfill and no risk of a derived guess masquerading as a real decision.

// Canonical order the case actually gets worked in: confirm Formation, fetch
// BRC (or tell the client to register one), set up PBS/MyNJ, then work Tax
// Clearance and UEZ Enrollment in parallel, fill out the LDC application once
// both are good, collect Payment, and submit the Grant last. AdminPage.jsx's
// `.process-step-grid` card order is meant to mirror this exactly — there's
// no programmatic link between the two, so keep them in sync by hand.
export const PROCESS_STEP_KEYS = [
  'formation', 'brc', 'pbs_mynj', 'tax_clearance',
  'uez_enrollment', 'ldc_application', 'payment', 'grant_submission'
];

export const PROCESS_STEP_STATES = ['not_started', 'in_progress', 'waiting', 'complete', 'not_applicable', 'manual', 'cancelled'];
export const WAITING_ON_VALUES = ['applicant', 'accountant', 'nj_state', 'document', 'cor_follow_up'];

// The exact title each step's ProcessStepCard renders — single source of
// truth so the card and the at-a-glance status overview never drift.
export const PROCESS_STEP_TITLES = {
  formation: 'Certificate of Formation',
  brc: 'BRC',
  pbs_mynj: 'PBS / MyNJ',
  tax_clearance: 'Tax Clearance',
  uez_enrollment: 'UEZ Enrollment',
  ldc_application: 'LDC Application',
  payment: 'Payment',
  grant_submission: 'Grant Submission'
};

export const PROCESS_STEP_STATE_LABELS = {
  not_started: 'Not started', in_progress: 'In progress', waiting: 'Waiting',
  complete: 'Complete', not_applicable: 'Not applicable', manual: 'Handled manually', cancelled: 'Cancelled'
};

// Derives a sensible display default for one step from the existing Facts
// columns/documents — used only when uez_process_steps has no explicit row
// for (application, stepKey) yet. `detail` is the same {application, documents,
// statusEvents, payments} shape used throughout this file.
export function deriveDefaultProcessStep(stepKey, detail) {
  const app = detail?.application || {};

  switch (stepKey) {
    case 'formation': {
      const formation = docFor(detail, 'formation');
      if (!formation) return app.is_sole_proprietorship ? { state: 'not_applicable', waitingOn: null } : { state: 'not_started', waitingOn: null };
      const review = app.formation_review_status || 'not_reviewed';
      if (review === 'approved') return { state: 'complete', waitingOn: null };
      if (review === 'rejected') return { state: 'cancelled', waitingOn: null };
      // doc uploaded, not yet reviewed — stay not_started; alert fires "Needs review"
      return { state: 'not_started', waitingOn: null };
    }

    case 'brc': {
      if (app.brc_status === 'found') return { state: 'complete', waitingOn: null };
      if (app.brc_status === 'client_created') return { state: 'manual', waitingOn: null };
      if (app.brc_status === 'not_found') return { state: 'waiting', waitingOn: null };
      // pending / null / checking / recheck_requested / lookup_error / uploaded / manual_verification_required
      return { state: 'not_started', waitingOn: null };
    }

    case 'pbs_mynj': {
      if (app.pbs_account_created) return { state: 'complete', waitingOn: null };
      // Admin advances chip manually after running PBS setup
      return { state: 'not_started', waitingOn: null };
    }

    case 'tax_clearance': {
      const status = app.tax_clearance_status || (app.tax_clearance_good ? 'good' : 'no');
      if (status === 'good') return { state: 'complete', waitingOn: null };
      if (status === 'issue') return app.tax_clearance_recheck_requested_at ? { state: 'in_progress', waitingOn: null } : { state: 'waiting', waitingOn: 'applicant' };
      return { state: 'not_started', waitingOn: null };
    }

    case 'uez_enrollment': {
      const status = app.uez_application_status;
      if (status === 'approved') return { state: 'complete', waitingOn: null };
      if (status === 'applied') {
        const review = app.uez_approval_review_status || 'not_reviewed';
        if (review === 'rejected') return { state: 'waiting', waitingOn: 'document' };
        return { state: 'in_progress', waitingOn: null };
      }
      return { state: 'not_started', waitingOn: null };
    }

    case 'ldc_application':
      return docFor(detail, 'ldc_application') ? { state: 'complete', waitingOn: null } : { state: 'not_started', waitingOn: null };

    case 'grant_submission': {
      if (app.ldc_board_approved_at) return { state: 'complete', waitingOn: null };
      if (app.status === 'applied' || app.status === 'grant_submitted') return { state: 'in_progress', waitingOn: null };
      if (grantSubmissionLikelyDetected(detail)) return { state: 'waiting', waitingOn: 'cor_follow_up' };
      if (packetReady(detail)) return { state: 'not_started', waitingOn: null };
      return { state: 'waiting', waitingOn: 'document' };
    }

    case 'payment': {
      const latest = detail?.payments?.[detail.payments.length - 1];
      if (latest?.status === 'paid') return { state: 'complete', waitingOn: null };
      if (latest?.status === 'client_reported') return { state: 'in_progress', waitingOn: null };
      if (app.payment_requested_at) return { state: 'waiting', waitingOn: 'applicant' };
      return { state: 'not_started', waitingOn: null };
    }

    default:
      return { state: 'not_started', waitingOn: null };
  }
}

// Pure guard-clause reasons for the two multi-condition actions, hoisted out
// of their try/catch blocks in AdminPage.jsx so a disabled button can show
// *why* before a click, not just as a post-click error message.
export function pbsAccountGateReason(detail, myNjCredentials) {
  const primary = detail?.owners?.[0];
  if (!primary) return 'Add a primary owner before opening PBS.';
  if (!primary.title) return "Add the primary owner's title before opening PBS.";
  if (!myNjCredentials) return 'Generate the MyNJ login first.';
  return null;
}

export function grantSubmitGateReason(detail) {
  if (detail?.application?.status === 'applied') return 'Already submitted.';
  if (!packetReady(detail)) return 'All 5 required documents must be ready first.';
  return null;
}

// The precedence rule for a ProcessStepCard: an explicit uez_process_steps
// row (Chaim's own verdict) always wins when one exists; otherwise fall back
// to the read-only derived default. The card always knows which one it's
// showing via `source`, so "set by Chaim on Aug 28" vs "(auto)" is never
// ambiguous to whoever's looking at it.
export function resolveProcessStep(stepKey, detail) {
  // An LDC board approval is a recorded fact from the LDC's own system - it
  // outranks any hand-set chip on the grant step.
  if (stepKey === 'grant_submission' && detail?.application?.ldc_board_approved_at) {
    return { state: 'complete', waitingOn: null, waitingSince: null, waitingReason: null, manualNote: null, source: 'ldc', updatedByName: 'LDC board', updatedAt: detail.application.ldc_board_approved_at };
  }
  const explicit = (detail?.processSteps || []).find((s) => s.step_key === stepKey);
  if (explicit) {
    return {
      state: explicit.state,
      waitingOn: explicit.waiting_on || null,
      waitingSince: explicit.waiting_since || null,
      waitingReason: explicit.waiting_reason || null,
      manualNote: explicit.manual_note || null,
      source: 'explicit',
      updatedByName: explicit.updated_by_name || null,
      updatedAt: explicit.updated_at || null
    };
  }
  const derived = deriveDefaultProcessStep(stepKey, detail);
  return { ...derived, waitingSince: null, waitingReason: null, manualNote: null, source: 'derived', updatedByName: null, updatedAt: null };
}

// Ordered waterfall for the sidebar's granular "what's actually next" badge —
// distinct from adminQueueInfo's urgent-review picker below. Walks the same
// 8 pipeline steps in a fixed order and reports the first one that isn't
// complete yet, so "Needs BRC" only ever shows once Formation is approved,
// "Needs PBS" only once BRC is done, and so on. A sidebar list row (from
// GET /admin/applications) isn't a full case `detail` object - it carries
// document_types/payment_status/process_steps instead of documents/payments
// arrays - so this builds a minimal stand-in detail good enough for
// resolveProcessStep's derived-state checks.
const NEXT_STEP_WATERFALL = ['formation', 'brc', 'pbs_mynj', 'tax_clearance', 'uez_enrollment', 'ldc_application', 'payment', 'grant_submission'];
const NEXT_STEP_LABELS = {
  formation: 'Not started',
  brc: 'Needs BRC',
  pbs_mynj: 'Needs PBS',
  tax_clearance: 'Needs TC',
  uez_enrollment: 'Needs UEZ',
  ldc_application: 'Needs LDC application',
  payment: 'Needs payment',
  grant_submission: 'Needs grant submission'
};

export function nextStepStatus(row) {
  const detail = rowDetail(row);
  for (const stepKey of NEXT_STEP_WATERFALL) {
    const { state } = resolveProcessStep(stepKey, detail);
    if (state === 'complete' || state === 'not_applicable') continue;
    // Submitted and with the LDC: nothing left to submit, it's their move.
    if (stepKey === 'grant_submission' && state === 'in_progress') return 'Awaiting LDC';
    return NEXT_STEP_LABELS[stepKey];
  }
  return 'Complete';
}

// The chip choices each step offers, in display order - the one source for
// the step panel's pill label, its state chips, and the sidebar's
// "My move / Waiting" split. `waiting: true` means the ball is in someone
// else's court (applicant, NJ, LDC). Note the per-step meanings differ:
// tax_clearance's in_progress is the passive wait and its `waiting` is the
// applicant saying it's fixed (your move), so never infer turn from the raw
// state name alone.
export const STEP_STATE_OPTIONS = {
  formation: [
    { state: 'not_started', label: 'Not started' },
    { state: 'cancelled',   label: 'Not approved' },
    { state: 'waiting',     label: 'Waiting on applicant', waiting: true },
    { state: 'manual',      label: 'Re-uploaded — needs review' },
    { state: 'complete',    label: 'Approved' },
  ],
  brc: [
    { state: 'not_started', label: 'Not started' },
    { state: 'waiting',     label: 'Issue — emailed applicant', waiting: true },
    { state: 'manual',      label: 'Client says resolved — check again' },
    { state: 'complete',    label: 'Complete' },
  ],
  pbs_mynj: [
    { state: 'not_started', label: 'Not started' },
    { state: 'waiting',     label: 'Waiting on creds', waiting: true },
    { state: 'manual',      label: 'Creds provided — confirm' },
    { state: 'complete',    label: 'Complete' },
  ],
  tax_clearance: [
    { state: 'not_started', label: 'Not started' },
    { state: 'in_progress', label: 'Issue - emailed applicant', waiting: true },
    { state: 'waiting',     label: 'Issue - applicant says resolved' },
    { state: 'complete',    label: 'Cleared' },
  ],
  uez_enrollment: [
    { state: 'not_started', label: 'Not started' },
    { state: 'in_progress', label: 'Applied - Waiting for state approval', waiting: true },
    { state: 'complete',    label: 'State approved' },
  ],
  ldc_application: [
    { state: 'not_started', label: 'Not started' },
    { state: 'complete',    label: 'Completed' },
  ],
  payment: [
    { state: 'not_started', label: 'Not started' },
    { state: 'waiting',     label: 'Payment requested', waiting: true },
    { state: 'in_progress', label: 'Client reported' },
    { state: 'complete',    label: 'Paid ✓' },
  ],
  grant_submission: [
    { state: 'not_started', label: 'Not started' },
    { state: 'in_progress', label: 'Submitted — awaiting LDC', waiting: true },
    { state: 'complete',    label: 'Approved ✓' },
  ],
};

// Folds a resolved step state onto one of that step's chip options. UEZ has
// only three chips, so anything between "not started" and "approved" -
// including a captured pending certificate with no explicit chip yet -
// reads as applied/waiting; LDC has two, so anything unfinished is
// not started. Every other step's states map 1:1 onto its chips.
export function stepDisplayState(stepKey, step, detail) {
  if (stepKey === 'uez_enrollment') {
    if (step.state === 'complete') return 'complete';
    if (step.state === 'not_started' && !docFor(detail, 'uez_pending_certification')) return 'not_started';
    return 'in_progress';
  }
  if (stepKey === 'ldc_application') return step.state === 'complete' ? 'complete' : 'not_started';
  return step.state;
}

export function stepStateOption(stepKey, step, detail) {
  const display = stepDisplayState(stepKey, step, detail);
  const option = (STEP_STATE_OPTIONS[stepKey] || []).find((o) => o.state === display);
  return option || { state: display, label: PROCESS_STEP_STATE_LABELS[display] || display };
}

function rowDetail(row) {
  return {
    application: row,
    documents: (row.document_types || []).map((type) => ({ document_type: type })),
    payments: row.payment_status ? [{ status: row.payment_status }] : [],
    statusEvents: [],
    processSteps: row.process_steps || []
  };
}

// Whose turn a sidebar row is: 'mine' (something COR can do now), 'waiting'
// (applicant / NJ / LDC has the ball) or 'done'. Urgent client actions and
// Call State are always 'mine'. Otherwise the first unfinished pipeline
// step decides - except Tax Clearance and UEZ Enrollment, which are worked
// in parallel, so a wait on one doesn't hide work on the other.
export function sidebarTurn(row) {
  if (row.status === 'call_state' || hasUrgentReview(row)) return 'mine';
  if (!row.submitted_at) return 'waiting';
  const detail = rowDetail(row);
  const pending = NEXT_STEP_WATERFALL.filter((stepKey) => {
    const { state } = resolveProcessStep(stepKey, detail);
    return state !== 'complete' && state !== 'not_applicable';
  });
  if (!pending.length) return 'done';
  const first = pending[0];
  const considered = (first === 'tax_clearance' || first === 'uez_enrollment')
    ? pending.filter((k) => k === 'tax_clearance' || k === 'uez_enrollment')
    : [first];
  const anyMine = considered.some((stepKey) => !stepStateOption(stepKey, resolveProcessStep(stepKey, detail), detail).waiting);
  return anyMine ? 'mine' : 'waiting';
}

// ---- Sidebar placement (moved from AdminSidebar.jsx so the API shares it) ----

// The waterfall labels nextStepStatus() returns, in pipeline order, plus two
// buckets pulled out separately and overriding the waterfall entirely:
// Call State sits at the very top (an admin flagged this case as needing a
// phone call to the state, regardless of where it sits in the pipeline), and
// Cancelled sits at the bottom - a cancelled application doesn't meaningfully
// "need" its next pipeline step anymore.
export const SECTION_ORDER = [
  'Call State',
  'Not started', 'Needs BRC', 'Needs PBS', 'Needs TC', 'Needs UEZ',
  'Needs LDC application', 'Needs payment', 'Needs grant submission',
  'Awaiting LDC', 'Complete', 'Cancelled',
];

export function sidebarSection(app) {
  if (app.status === 'call_state') return 'Call State';
  if (app.status === 'cancelled') return 'Cancelled';
  return nextStepStatus(app);
}

// Which top-level sidebar block a (submitted) row sits in: 'call_state',
// 'mine' (My move), 'waiting' (Waiting on applicant / state), 'done'
// (Complete) or 'cancelled'.
export function sidebarBlock(app) {
  const section = sidebarSection(app);
  return section === 'Call State' ? 'call_state'
    : section === 'Cancelled' ? 'cancelled'
    : section === 'Complete' ? 'done'
    : sidebarTurn(app) === 'waiting' ? 'waiting' : 'mine';
}

// Maps any DB status value → one of 6 canonical groups
export function toGroup(app) {
  const s = app.status;
  if (s === 'applied' || s === 'grant_submitted' || s === 'submitted') return 'submitted';
  if (s === 'ready_for_submission') return 'ready';
  if (s === 'cancelled') return 'cancelled';
  if (s === 'call_state') return 'call_state';
  if (!s || s === 'not_started') return 'not_started';
  return 'in_progress';
}

export const GROUP_ORDER = ['not_started', 'in_progress', 'ready', 'submitted', 'call_state', 'cancelled'];
// Compact form of the same statuses - shown as the small per-row status
// badge (the sidebar's own section headers are the granular next-step
// labels now, see SECTION_ORDER above).
export const ROW_STATUS_LABELS = {
  not_started: 'New',
  in_progress: 'In Progress',
  ready:       'Ready',
  submitted:   'Submitted',
  call_state:  'Call State',
  cancelled:   'Cancelled',
};

// Same 5-group breakdown the sidebar sections use, for the topbar counter
// cluster - so the counts stay visible even while the sidebar is collapsed.
export function groupCounts(applications) {
  const counts = { not_started: 0, in_progress: 0, ready: 0, submitted: 0, cancelled: 0 };
  (applications || []).filter((app) => !isIncompleteSignup(app)).forEach((app) => { counts[toGroup(app)] += 1; });
  return counts;
}

// The applicant started the online signup but never pressed Submit (which
// now requires the BRC). These are kept out of the work queue and parked in
// a collapsed "Not completed" section at the bottom of the sidebar.
export function isIncompleteSignup(app) {
  return !app.submitted_at && app.status !== 'cancelled';
}
