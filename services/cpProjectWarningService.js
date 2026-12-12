// File: services/cpProjectWarningService.js
// Description: Loads what utils/cpProjectAccess.js needs to tell a developer
//   user that a channel partner is being tagged to a lead or booking for a
//   project outside its approved projects. It only ever returns warnings — it
//   never stops the save, and a failed lookup here returns no warnings rather
//   than failing a lead or booking that is already saved.

import mongoose from 'mongoose';
import ChannelPartner from '../models/channelPartnerModel.js';
import Partnership from '../models/partnershipModel.js';
import { cpProjectApprovalWarnings } from '../utils/cpProjectAccess.js';

const idOf = (v) => String(v?._id ?? v ?? '');

/**
 * @param {object} args
 * @param {*}      args.organizationId the developer organisation
 * @param {*}      args.projectId      the project of the lead or booking
 * @param {Array}  args.partners       attribution partners: [{ channelPartner }]
 * @param {'lead'|'booking'} [args.subject]
 * @returns {Promise<Array>} warnings; empty when there is nothing to say
 */
export async function cpProjectWarnings({ organizationId, projectId, partners, subject = 'lead' }) {
  try {
    const firmIds = [...new Set(
      (Array.isArray(partners) ? partners : [])
        .map((p) => idOf(p?.channelPartner))
        .filter((id) => mongoose.isValidObjectId(id))
    )];
    if (!projectId || firmIds.length === 0) return [];

    const firms = await ChannelPartner.find({ _id: { $in: firmIds }, organization: organizationId })
      .select('firmName approvedProjects channelPartnerOrg')
      .lean();
    if (firms.length === 0) return [];

    const cpOrgIds = firms.map((f) => f.channelPartnerOrg).filter(Boolean);
    const partnerships = cpOrgIds.length > 0
      ? await Partnership.find({
          developerOrg: organizationId,
          channelPartnerOrg: { $in: cpOrgIds },
          status: 'active',
        }).select('channelPartnerOrg status projects').lean()
      : [];
    const partnershipByCpOrg = new Map(partnerships.map((p) => [idOf(p.channelPartnerOrg), p]));

    return cpProjectApprovalWarnings({
      projectId,
      subject,
      partners: firms.map((firm) => ({
        firm,
        partnership: firm.channelPartnerOrg ? partnershipByCpOrg.get(idOf(firm.channelPartnerOrg)) || null : null,
      })),
    });
  } catch (err) {
    console.error('[cpProjectWarnings] could not check approved projects:', err?.message);
    return [];
  }
}

export default { cpProjectWarnings };
