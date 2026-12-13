// File: services/kyc/kycService.js
// Runs identity checks and builds what the screens show.
//
//   PAN / GST:  a free check (shape, holder type, check character) always
//               runs first. If the company has connected its own provider
//               account and the free check passes, the paid check runs too;
//               a number that fails the free check is never sent (no charge).
//   Aadhaar:    Secure QR code text or the offline e-KYC ZIP is read in
//               memory, UIDAI's signature is checked against UIDAI's
//               certificate, the name and date of birth are compared — and
//               only the last 4 digits, the name as on Aadhaar, the match
//               results, the method, the time and who checked are kept.
//
// Every check is written to the check log (masked number only). Checks that
// went to the provider are marked billable for the monthly count.

import mongoose from 'mongoose';
import KycRecord from '../../models/kycRecordModel.js';
import KycCheckLog, { indiaMonth } from '../../models/kycCheckLogModel.js';
import KycProviderConnection from '../../models/kycProviderConnectionModel.js';
import { decrypt } from '../../utils/encryption.js';
import { KycError } from './kycError.js';
import { checkPan, maskPanValue, normalisePan } from './pan.js';
import { checkGstin, maskGstinValue, normaliseGstin } from './gstin.js';
import { bestNameMatch, matchNames, matchDob } from './nameMatch.js';
import { kycHash, nameKeyOf } from './kycHash.js';
import { readSecureQr } from './aadhaar/secureQr.js';
import { readOfflineEkyc } from './aadhaar/offlineXml.js';
import { aadhaarCheckingReady } from './aadhaar/certs.js';
import { getKycProvider } from './providers/index.js';
import { presentPan, presentGstin, presentAadhaar, presentLink } from './kycPresent.js';
import { personOf } from './kycSubjects.js';

// A second paid check of the same number within this time reuses the answer.
const REUSE_PAID_ANSWER_MS = 60 * 1000;

const NAME_STATUS = { match: 'verified', close: 'name_close', differs: 'name_differs' };

// ─── Provider connection ──────────────────────────────────────────────────────

/**
 * The organisation's provider, ready to call, or null.
 * @returns {Promise<null | { connection, provider, ctx }>}
 */
export const loadProvider = async (organization, { http } = {}) => {
  const connection = await KycProviderConnection.findOne({ organization }).select('+credentials');
  if (!connection) return null;
  const provider = getKycProvider(connection.provider);
  if (!provider) return null;
  const key = decrypt(connection.credentials?.key || '');
  if (!key) return null;
  return {
    connection,
    provider,
    ctx: { credentials: { key }, environment: connection.environment, providerName: provider.name, http },
  };
};

const markKeyRefused = async (live, err) => {
  if (!err?.auth || !live?.connection) return;
  await KycProviderConnection.updateOne(
    { _id: live.connection._id },
    { $set: { status: 'error', lastTestOk: false, lastTestedAt: new Date(), lastTestMessage: err.message } }
  );
};

// ─── Records and the log ──────────────────────────────────────────────────────

const recordFilter = (subject, person) => ({
  organization: subject.organization,
  subjectType: subject.type,
  subjectId: subject.id,
  person,
});

export const loadRecord = async (subject, person) =>
  (await KycRecord.findOne(recordFilter(subject, person))) || new KycRecord(recordFilter(subject, person));

/**
 * Co-applicants are kept by position, and the list can be reordered or
 * shortened: a co-applicant slot whose name has changed now holds someone
 * else, so its old results are ignored. The buyer and a firm are always the
 * same party (a corrected spelling keeps the results).
 */
const recordApplies = (record, p) =>
  !String(p.person).startsWith('co:') || !record?.nameKey || record.nameKey === nameKeyOf(p.name);

/** Start a record afresh if the slot now holds a different person. */
const prepareRecord = (record, p) => {
  if (!recordApplies(record, p)) {
    record.pan = undefined;
    record.gstin = undefined;
    record.aadhaar = undefined;
    record.panAadhaarLink = undefined;
    record.panHash = null;
  }
  record.nameKey = nameKeyOf(p.name);
  return record;
};

export const logCheck = (entry) =>
  KycCheckLog.create({ ...entry, month: indiaMonth(new Date()) }).catch(() => null);

// ─── PAN ──────────────────────────────────────────────────────────────────────

const panStatusProblem = (status) => (status && /DEACTIVATED|DELETED|FAKE|INVALID/i.test(status) ? status : null);

/**
 * Check a PAN. For the channel partner's own firm the PAN is typed in
 * (`value`) and kept, encrypted; everywhere else the PAN on file is checked.
 */
export const runPanCheck = async ({ subject, person, user, value, http }) => {
  const p = personOf(subject, person);
  if (!p || !p.kinds.includes('pan')) throw new KycError('There is no PAN to check here.', { status: 400 });

  const record = prepareRecord(await loadRecord(subject, p.person), p);
  let pan = p.pan;
  if (p.panTyped && value !== undefined && value !== null && String(value).trim()) {
    pan = normalisePan(value);
    record.set('onFile.pan', pan);
  }
  if (!pan) {
    throw new KycError(
      p.panTyped ? 'Type the PAN to check.' : `Add the PAN on the ${p.label.toLowerCase()}'s details first, then check it.`,
      { status: 400, code: 'no_pan' }
    );
  }

  const free = checkPan(pan, { name: p.name, expected: p.expectedPanTypes, expectedLabel: p.expectedLabel });
  const valueHash = kycHash('pan', free.pan);
  const now = new Date();
  const result = {
    status: free.valid ? 'looks_right' : 'not_valid',
    method: 'free',
    provider: null,
    valueHash,
    valueTail: maskPanValue(free.pan),
    holderType: free.holderType,
    problems: free.problems,
    warnings: free.warnings,
    official: {},
    checkedAt: now,
    checkedBy: user._id,
  };

  let billable = false;
  const live = free.valid && subject.type !== 'cp_org' ? await loadProvider(subject.organization, { http }) : null;
  const previous = record.pan;
  const recentPaid =
    previous?.method === 'provider' && previous.valueHash === valueHash && previous.checkedAt &&
    now - new Date(previous.checkedAt) < REUSE_PAID_ANSWER_MS;

  if (live && recentPaid) {
    return { record, reused: true };
  }

  if (live) {
    try {
      const answer = await live.provider.verifyPan(live.ctx, free.pan);
      billable = true;
      result.method = 'provider';
      result.provider = live.provider.id;
      if (!answer.found) {
        result.status = 'not_valid';
        result.problems = ['The Income Tax Department has no PAN with this number.'];
      } else {
        result.official = {
          name: answer.name || undefined,
          panStatus: answer.status || undefined,
          aadhaarLinked: typeof answer.aadhaarLinked === 'boolean' ? answer.aadhaarLinked : undefined,
        };
        const bad = panStatusProblem(answer.status);
        if (bad) {
          result.status = 'not_valid';
          result.problems = [`The Income Tax Department shows this PAN as "${bad}".`];
        } else if (answer.name) {
          const m = bestNameMatch(answer.name, [p.name, ...p.altNames], { business: p.business && free.holderType !== 'P' });
          result.nameMatch = m;
          result.status = NAME_STATUS[m.result];
        } else {
          result.status = 'looks_right';
        }
        if (/INOPERATIVE/i.test(answer.status || '')) {
          result.warnings = [...result.warnings, 'The Income Tax Department shows this PAN as inoperative (usually because it is not linked with Aadhaar).'];
        }
      }
    } catch (err) {
      if (!(err instanceof KycError)) throw err;
      await markKeyRefused(live, err);
      result.providerError = `${live.provider.name}: ${err.message} The free check is shown instead.`;
    }
  }

  record.pan = result;
  record.panHash = valueHash;
  await record.save();

  await logCheck({
    organization: subject.organization,
    kind: 'pan',
    method: result.method,
    provider: result.provider,
    billable,
    subjectType: subject.type,
    subjectId: subject.id,
    person: p.person,
    valueHint: result.valueTail,
    outcome: result.providerError ? 'error' : result.status,
    message: result.providerError || '',
    by: user._id,
  });
  return { record, reused: false };
};

// ─── GST number ───────────────────────────────────────────────────────────────

const GST_NOT_ACTIVE = /CANCEL|SUSPEND|INACTIVE|PROVISIONAL\s*CANCEL/i;

export const runGstinCheck = async ({ subject, person, user, value, http }) => {
  const p = personOf(subject, person);
  if (!p || !p.kinds.includes('gstin')) throw new KycError('There is no GST number to check here.', { status: 400 });

  const record = prepareRecord(await loadRecord(subject, p.person), p);
  let gstin = p.gstin || normaliseGstin(record.onFile?.gstin ? decrypt(record.onFile.gstin) : '');
  if (p.gstinTyped && value !== undefined && value !== null && String(value).trim()) {
    gstin = normaliseGstin(value);
    record.set('onFile.gstin', gstin);
  }
  if (!gstin) {
    throw new KycError(
      p.gstinTyped ? 'Type the GST number to check.' : `Add the GST number on the ${p.label.toLowerCase()}'s details first, then check it.`,
      { status: 400, code: 'no_gstin' }
    );
  }

  const panOnFile = p.panTyped ? normalisePan(record.onFile?.pan ? decrypt(record.onFile.pan) : '') : p.pan;
  const free = checkGstin(gstin, { panOnFile, panOnFileLabel: p.panLabel });
  const valueHash = kycHash('gstin', free.gstin);
  const now = new Date();
  const result = {
    status: free.valid ? 'looks_right' : 'not_valid',
    method: 'free',
    provider: null,
    valueHash,
    valueTail: maskGstinValue(free.gstin),
    holderType: free.holderType,
    stateCode: free.stateCode,
    problems: free.problems,
    warnings: free.warnings,
    official: {},
    checkedAt: now,
    checkedBy: user._id,
  };

  let billable = false;
  const live = free.valid && subject.type !== 'cp_org' ? await loadProvider(subject.organization, { http }) : null;
  const previous = record.gstin;
  if (
    live && previous?.method === 'provider' && previous.valueHash === valueHash && previous.checkedAt &&
    now - new Date(previous.checkedAt) < REUSE_PAID_ANSWER_MS
  ) {
    return { record, reused: true };
  }

  if (live) {
    try {
      const answer = await live.provider.verifyGstin(live.ctx, free.gstin);
      billable = true;
      result.method = 'provider';
      result.provider = live.provider.id;
      if (!answer.found) {
        result.status = 'not_valid';
        result.problems = ['No GST registration was found with this number.'];
      } else {
        result.official = {
          legalName: answer.legalName || undefined,
          tradeName: answer.tradeName || undefined,
          gstStatus: answer.status || undefined,
          address: answer.address || undefined,
          registeredOn: answer.registeredOn || undefined,
          constitution: answer.constitution || undefined,
        };
        if (answer.status && GST_NOT_ACTIVE.test(answer.status)) {
          result.status = 'not_valid';
          result.problems = [`This GST registration is ${String(answer.status).toLowerCase()}.`];
        } else {
          const names = [answer.legalName, answer.tradeName].filter(Boolean);
          if (names.length) {
            const order = { match: 0, close: 1, differs: 2 };
            const candidates = [p.name, ...p.altNames];
            const best = names
              .map((n) => bestNameMatch(n, candidates, { business: true }))
              .sort((a, b) => order[a.result] - order[b.result])[0];
            result.nameMatch = best;
            result.status = NAME_STATUS[best.result];
          }
        }
      }
    } catch (err) {
      if (!(err instanceof KycError)) throw err;
      await markKeyRefused(live, err);
      result.providerError = `${live.provider.name}: ${err.message} The free check is shown instead.`;
    }
  }

  record.gstin = result;
  await record.save();

  await logCheck({
    organization: subject.organization,
    kind: 'gstin',
    method: result.method,
    provider: result.provider,
    billable,
    subjectType: subject.type,
    subjectId: subject.id,
    person: p.person,
    valueHint: result.valueTail,
    outcome: result.providerError ? 'error' : result.status,
    message: result.providerError || '',
    by: user._id,
  });
  return { record, reused: false };
};

// ─── PAN–Aadhaar link (provider only) ─────────────────────────────────────────

export const runLinkCheck = async ({ subject, person, user, http }) => {
  const p = personOf(subject, person);
  if (!p || !p.kinds.includes('panAadhaarLink')) throw new KycError('This check is only for people, not firms.', { status: 400 });
  const live = await loadProvider(subject.organization, { http });
  if (!live || !live.provider.supports.panAadhaarLink) {
    throw new KycError('To check whether a PAN is linked with Aadhaar, connect a checking service that offers it in Settings → Identity checks.', { status: 400, code: 'no_provider' });
  }
  if (!p.pan) throw new KycError(`Add the PAN on the ${p.label.toLowerCase()}'s details first, then check it.`, { status: 400, code: 'no_pan' });
  const free = checkPan(p.pan);
  if (!free.valid) throw new KycError('This PAN is not valid, so it was not sent for checking. Please correct it first.', { status: 400 });

  const record = prepareRecord(await loadRecord(subject, p.person), p);
  const entry = { linked: null, provider: live.provider.id, valueHash: kycHash('pan', free.pan), checkedAt: new Date(), checkedBy: user._id };
  let billable = false;
  try {
    const answer = await live.provider.panAadhaarLink(live.ctx, free.pan);
    billable = true;
    entry.linked = answer.found ? answer.linked ?? null : null;
    if (!answer.found) entry.error = 'The Income Tax Department has no PAN with this number.';
  } catch (err) {
    if (!(err instanceof KycError)) throw err;
    await markKeyRefused(live, err);
    entry.error = `${live.provider.name}: ${err.message}`;
  }
  record.panAadhaarLink = entry;
  await record.save();
  await logCheck({
    organization: subject.organization,
    kind: 'pan_aadhaar_link',
    method: 'provider',
    provider: live.provider.id,
    billable,
    subjectType: subject.type,
    subjectId: subject.id,
    person: p.person,
    valueHint: maskPanValue(free.pan),
    outcome: entry.linked === true ? 'verified' : entry.linked === false ? 'details_differ' : 'error',
    message: entry.error || '',
    by: user._id,
  });
  return { record };
};

// ─── Aadhaar ──────────────────────────────────────────────────────────────────

export const AADHAAR_NOT_READY =
  'Aadhaar checking is not switched on yet: UIDAI\'s certificate has not been added to the server. Please ask PropVantage support.';

/**
 * Check an Aadhaar from its Secure QR code text or its offline e-KYC ZIP.
 * The QR text, ZIP, XML and photo are never stored. The caller must wipe the
 * uploaded buffer afterwards (the controller does).
 * @param {object} args
 * @param {'secure_qr'|'offline_xml'} args.method
 */
export const runAadhaarCheck = async ({ subject, person, user, method, qrText, zipBuffer, shareCode, onLast4 }) => {
  const p = personOf(subject, person);
  if (!p || !p.kinds.includes('aadhaar')) throw new KycError('Aadhaar can be checked only for buyers and co-applicants.', { status: 400 });

  const logBase = {
    organization: subject.organization,
    kind: 'aadhaar',
    method,
    provider: null,
    billable: false,
    subjectType: subject.type,
    subjectId: subject.id,
    person: p.person,
    by: user._id,
  };

  if (!aadhaarCheckingReady()) {
    await logCheck({ ...logBase, outcome: 'could_not_check', message: 'UIDAI certificate not installed' });
    throw new KycError(AADHAAR_NOT_READY, { status: 503, code: 'not_ready' });
  }

  let read;
  try {
    read = method === 'secure_qr' ? readSecureQr(qrText) : readOfflineEkyc(zipBuffer, shareCode);
  } catch (err) {
    if (err instanceof KycError) {
      await logCheck({ ...logBase, outcome: 'could_not_check', message: err.code || 'unreadable' });
    }
    throw err;
  }

  const record = prepareRecord(await loadRecord(subject, p.person), p);
  const now = new Date();
  let entry;
  if (read.signature !== 'verified') {
    // Not UIDAI's: nothing from it is kept, not even the last 4 digits.
    entry = { status: 'not_valid', method, checkedAt: now, checkedBy: user._id };
  } else {
    const nameMatch = matchNames(read.name, p.name);
    const dobMatch = matchDob(read.dob, p.dob);
    const last4Matches = p.aadhaarLast4 ? p.aadhaarLast4 === read.last4 : undefined;
    let status;
    if (nameMatch.result === 'differs') status = 'name_differs';
    else if (last4Matches === false || dobMatch === 'differs') status = 'details_differ';
    else if (nameMatch.result === 'close') status = 'name_close';
    else status = 'verified';
    entry = {
      status,
      method,
      last4: read.last4,
      nameOnAadhaar: read.name,
      nameMatch,
      dobMatch,
      last4Matches,
      checkedAt: now,
      checkedBy: user._id,
    };
    // Fill in the last 4 digits on the buyer's details when none are saved yet.
    if (!p.aadhaarLast4 && (status === 'verified' || status === 'name_close') && typeof onLast4 === 'function') {
      await onLast4(p, read.last4);
    }
  }
  // Drop everything read from the Aadhaar that is not kept.
  read = null;

  record.aadhaar = entry;
  await record.save();
  await logCheck({
    ...logBase,
    valueHint: entry.last4 ? `XXXX XXXX ${entry.last4}` : '',
    outcome: entry.status,
  });
  return { record };
};

// ─── What the screens show ────────────────────────────────────────────────────

const maskedAadhaar = (last4) => (last4 ? `XXXX XXXX ${last4}` : null);

/** People elsewhere in the organisation who have the same PAN (found by keyed hash). */
const findDuplicates = async (subject, p, panHash, lookups) => {
  if (!panHash) return [];
  const others = await KycRecord.find({ organization: subject.organization, panHash })
    .select('subjectType subjectId person nameKey')
    .lean();
  const out = [];
  for (const o of others) {
    if (o.subjectType === subject.type && String(o.subjectId) === String(subject.id) && o.person === p.person) continue;
    const name = await lookups.nameOf(o);
    if (name === null) continue; // record no longer exists or the slot moved
    out.push({ type: o.subjectType, id: String(o.subjectId), person: o.person, name });
  }
  return out;
};

/**
 * The full identity-check view of a subject.
 * @param {object} subject from kycSubjects
 * @param {object} opts
 * @param {boolean} opts.canCheck  may this person run checks
 * @param {(ids: string[]) => Promise<Record<string,string>>} opts.userNames
 * @param {{ nameOf: (rec) => Promise<string|null> }} opts.lookups
 */
export const buildSubjectView = async (subject, { canCheck, userNames, lookups, maskGstin = true }) => {
  const records = await KycRecord.find({ organization: subject.organization, subjectType: subject.type, subjectId: subject.id });
  const byPerson = new Map(records.map((r) => [r.person, r]));

  const live = subject.type === 'cp_org' ? null : await KycProviderConnection.findOne({ organization: subject.organization }).lean();
  const provider = live ? getKycProvider(live.provider) : null;
  const providerName = provider?.name || null;
  const aadhaarReady = aadhaarCheckingReady();

  const checkerIds = new Set();
  for (const r of records) {
    for (const k of ['pan', 'gstin', 'aadhaar', 'panAadhaarLink']) if (r[k]?.checkedBy) checkerIds.add(String(r[k].checkedBy));
  }
  const names = checkerIds.size ? await userNames([...checkerIds]) : {};
  const ctxFor = (stored) => ({ providerName: stored?.provider ? getKycProvider(stored.provider)?.name : providerName, checkedByName: names[String(stored?.checkedBy)] || null });

  const people = [];
  for (const p of subject.people) {
    const raw = byPerson.get(p.person);
    const rec = raw && recordApplies(raw, p) ? raw : null;
    const onFileGstin = p.gstin || (rec?.onFile?.gstin ? normaliseGstin(decrypt(rec.onFile.gstin)) : '');
    const onFilePan = p.pan || (p.panTyped && rec?.onFile?.pan ? normalisePan(decrypt(rec.onFile.pan)) : '');
    const panHash = kycHash('pan', onFilePan);
    const checks = {};

    if (p.kinds.includes('pan')) {
      const result = presentPan(rec?.pan, ctxFor(rec?.pan));
      if (result) {
        result.stale = Boolean(rec.pan.valueHash && rec.pan.valueHash !== panHash);
        const duplicates = await findDuplicates(subject, p, panHash, lookups);
        result.duplicates = duplicates;
        if (duplicates.length) {
          result.warnings = [
            ...result.warnings,
            `The same PAN is also on: ${duplicates.map((d) => d.name).join(', ')}. Please make sure this is not a mistake.`,
          ];
        }
      }
      checks.pan = {
        kind: 'pan',
        onFile: onFilePan ? maskPanValue(onFilePan) : null,
        canRun: canCheck && (Boolean(onFilePan) || p.panTyped),
        typed: p.panTyped,
        needs: !onFilePan && !p.panTyped ? `Add the PAN on the ${p.label.toLowerCase()}'s details first.` : null,
        result,
      };
    }

    if (p.kinds.includes('gstin')) {
      const result = presentGstin(rec?.gstin, ctxFor(rec?.gstin));
      if (result) result.stale = Boolean(rec.gstin.valueHash && onFileGstin && rec.gstin.valueHash !== kycHash('gstin', onFileGstin));
      checks.gstin = {
        kind: 'gstin',
        onFile: onFileGstin ? (maskGstin ? maskGstinValue(onFileGstin) : onFileGstin) : null,
        canRun: canCheck && (Boolean(onFileGstin) || p.gstinTyped),
        typed: p.gstinTyped,
        optional: subject.type === 'lead',
        needs: !onFileGstin && !p.gstinTyped ? `Add the GST number on the ${p.label.toLowerCase()}'s details first.` : null,
        result,
      };
    }

    if (p.kinds.includes('aadhaar')) {
      checks.aadhaar = {
        kind: 'aadhaar',
        onFile: maskedAadhaar(p.aadhaarLast4),
        canRun: canCheck && aadhaarReady,
        needs: aadhaarReady ? null : AADHAAR_NOT_READY,
        result: presentAadhaar(rec?.aadhaar, ctxFor(rec?.aadhaar)),
      };
    }

    if (p.kinds.includes('panAadhaarLink') && provider?.supports?.panAadhaarLink) {
      const stored = rec?.panAadhaarLink;
      const result = presentLink(stored, ctxFor(stored));
      if (result) result.stale = Boolean(stored.valueHash && stored.valueHash !== panHash);
      checks.panAadhaarLink = {
        kind: 'panAadhaarLink',
        onFile: onFilePan ? maskPanValue(onFilePan) : null,
        canRun: canCheck && Boolean(onFilePan),
        needs: onFilePan ? null : `Add the PAN on the ${p.label.toLowerCase()}'s details first.`,
        result,
      };
    }

    people.push({ person: p.person, label: p.label, name: p.name, checks });
  }

  return {
    subject: { type: subject.type, id: String(subject.id), name: subject.title },
    canCheck,
    aadhaarReady,
    liveChecks: provider
      ? { connected: true, providerName, tried: Boolean(provider.verified), status: live.status }
      : { connected: false },
    people,
  };
};

/** Small helper for tests and scripts. */
export const isObjectId = (v) => mongoose.isValidObjectId(v);
