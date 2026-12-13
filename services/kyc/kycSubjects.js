// File: services/kyc/kycSubjects.js
// Who can be checked, and what we hold about each of them. Pure: built from
// records already loaded (and already access-checked) by the controller.
//
// A subject is a lead (its buyer and each co-applicant), a developer's channel
// partner firm, or a channel partner's own firm.

import { decrypt } from '../../utils/encryption.js';
import { EXPECTED_HOLDER_TYPES } from './pan.js';

const clean = (v) => {
  const s = typeof v === 'string' ? decrypt(v) : v;
  return s ? String(s).trim() : '';
};

const CATEGORY_WORDS = {
  individual_agent: 'an individual agent',
  broker_firm: 'a broker firm',
  corporate: 'a company',
  digital_aggregator: 'an online firm',
};

/**
 * @typedef {object} KycPerson
 * @property {string} person   'buyer' | 'co:<n>' | 'firm'
 * @property {string} label    words for the screen
 * @property {string} name
 * @property {string[]} altNames other names the official record may carry
 * @property {Date|null} dob
 * @property {string} pan      plain PAN from the record ('' if none)
 * @property {string} gstin    plain GST number from the record ('' if none)
 * @property {string} aadhaarLast4
 * @property {string[]} expectedPanTypes
 * @property {string} expectedLabel
 * @property {boolean} business  names are firm names
 * @property {string[]} kinds  checks offered: pan, gstin, aadhaar, panAadhaarLink
 * @property {string|null} aadhaarLast4Path where to save the last 4 on the lead
 * @property {boolean} panTyped  the PAN is typed in the check (not taken from a record)
 * @property {boolean} gstinTyped the GST number is typed in the check
 */

/** A lead: the buyer, then each co-applicant. */
export const leadSubject = (lead) => {
  const buyerName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
  const people = [
    {
      person: 'buyer',
      label: 'Buyer',
      name: buyerName,
      altNames: [lead.profile?.company].filter(Boolean),
      dob: lead.profile?.dateOfBirth || null,
      pan: clean(lead.kyc?.pan).toUpperCase(),
      gstin: '',
      aadhaarLast4: clean(lead.kyc?.aadhaarLast4),
      expectedPanTypes: EXPECTED_HOLDER_TYPES.buyer,
      expectedLabel: 'a buyer',
      business: false,
      kinds: ['pan', 'gstin', 'aadhaar', 'panAadhaarLink'],
      aadhaarLast4Path: 'kyc.aadhaarLast4',
      panTyped: false,
      gstinTyped: true,
      panLabel: "the buyer's PAN",
    },
  ];
  (lead.coApplicants || []).forEach((c, i) => {
    people.push({
      person: `co:${i}`,
      label: `Co-applicant ${i + 1}`,
      name: clean(c?.name),
      altNames: [],
      dob: c?.dateOfBirth || null,
      pan: clean(c?.pan).toUpperCase(),
      gstin: '',
      aadhaarLast4: clean(c?.aadhaarLast4),
      expectedPanTypes: EXPECTED_HOLDER_TYPES.co_applicant,
      expectedLabel: 'a co-applicant',
      business: false,
      kinds: ['pan', 'aadhaar', 'panAadhaarLink'],
      aadhaarLast4Path: `coApplicants.${i}.aadhaarLast4`,
      panTyped: false,
      gstinTyped: false,
      panLabel: "the co-applicant's PAN",
    });
  });
  return {
    type: 'lead',
    id: lead._id,
    organization: lead.organization,
    title: buyerName,
    people,
  };
};

/** A developer's channel partner firm. */
export const channelPartnerSubject = (cp) => {
  const category = cp.category || 'broker_firm';
  return {
    type: 'channel_partner',
    id: cp._id,
    organization: cp.organization,
    title: cp.firmName,
    people: [
      {
        person: 'firm',
        label: 'Firm',
        name: clean(cp.firmName),
        altNames: [cp.primaryContact?.name].filter(Boolean),
        dob: null,
        pan: clean(cp.pan).toUpperCase(),
        gstin: clean(cp.gstin).toUpperCase(),
        aadhaarLast4: '',
        expectedPanTypes: EXPECTED_HOLDER_TYPES[category] || EXPECTED_HOLDER_TYPES.firm,
        expectedLabel: CATEGORY_WORDS[category] || 'a channel partner firm',
        business: category !== 'individual_agent',
        kinds: ['pan', 'gstin'],
        aadhaarLast4Path: null,
        panTyped: false,
        gstinTyped: false,
        panLabel: "the firm's PAN",
      },
    ],
  };
};

/**
 * A channel partner's own firm. PAN and GST number are typed by the partner
 * in the check and kept (encrypted) on the identity-check record.
 * @param {object} org       the partner's Organization
 * @param {object|null} record its KycRecord (person 'firm'), if any
 */
export const cpOrgSubject = (org, record) => {
  const category = org.category || 'broker_firm';
  return {
    type: 'cp_org',
    id: org._id,
    organization: org._id,
    title: org.name,
    people: [
      {
        person: 'firm',
        label: 'Your firm',
        name: clean(org.name),
        altNames: [],
        dob: null,
        pan: clean(record?.onFile?.pan).toUpperCase(),
        gstin: clean(record?.onFile?.gstin).toUpperCase(),
        aadhaarLast4: '',
        expectedPanTypes: EXPECTED_HOLDER_TYPES[category] || EXPECTED_HOLDER_TYPES.firm,
        expectedLabel: CATEGORY_WORDS[category] || 'a channel partner firm',
        business: category !== 'individual_agent',
        kinds: ['pan', 'gstin'],
        aadhaarLast4Path: null,
        panTyped: true,
        gstinTyped: true,
        panLabel: "your firm's PAN",
      },
    ],
  };
};

/** Find one person in a subject, or null. */
export const personOf = (subject, person) => subject.people.find((p) => p.person === String(person ?? 'buyer')) || null;
