// File: services/commissionService.js
// Description: Channel-partner commission engine. syncCommissionForSale()
//   (re)generates CommissionRecords for a sale from its channelPartnerAttribution
//   and the applicable CommissionRule. Records with a paid payout are immutable.
//
// SUPERSEDES the legacy commission helpers below (kept for reference during
// migration — they are no longer called by any active route).

import CommissionStructure from '../models/commissionStructureModel.js';
import PartnerCommission from '../models/partnerCommissionModel.js';
import Sale from '../models/salesModel.js';
import User from '../models/userModel.js';
import Project from '../models/projectModel.js';
import mongoose from 'mongoose';
import { computeCommission, partnershipTermsFor, recordPaymentFigures } from '../utils/commissionMoney.js';

// Money has gone out on this record (in full or in part) — its figures are fixed.
const hasAnyPayment = (rec) =>
  (rec.payouts || []).some((p) => p.status === 'paid') || recordPaymentFigures(rec).paid > 0;

// ─── NEW: Channel Partner Commission Engine ────────────────────────────────

// Resolve the commission rule that applies to a sale's project:
// a project-specific active rule wins; otherwise the org-wide (appliesToProject
// null) active rule; most recently created if several match.
const resolveRule = async (CommissionRule, organizationId, projectId) => {
  const projectRule = await CommissionRule.findOne({
    organization: organizationId,
    status: 'active',
    appliesToProject: projectId,
  }).sort({ createdAt: -1 });
  if (projectRule) return projectRule;
  return CommissionRule.findOne({
    organization: organizationId,
    status: 'active',
    appliesToProject: null,
  }).sort({ createdAt: -1 });
};

// The agreed terms for each channel partner on a booking, keyed by the
// developer's ChannelPartner record id. Terms come from the Partnership between
// this developer and that CP's organisation, when set and valid. A firm that is
// not on the platform has no partnership, so it has no entry.
const resolvePartnershipTerms = async (developerOrgId, channelPartnerIds) => {
  const byPartner = new Map();
  if (!channelPartnerIds.length) return byPartner;
  const { default: ChannelPartner } = await import('../models/channelPartnerModel.js');
  const { default: Partnership } = await import('../models/partnershipModel.js');
  const shadows = await ChannelPartner.find({
    _id: { $in: channelPartnerIds },
    organization: developerOrgId,
    channelPartnerOrg: { $ne: null },
  }).select('_id channelPartnerOrg').lean();
  if (!shadows.length) return byPartner;
  const partnerships = await Partnership.find({
    developerOrg: developerOrgId,
    channelPartnerOrg: { $in: shadows.map((s) => s.channelPartnerOrg) },
  }).select('_id channelPartnerOrg status commissionTerms').lean();
  for (const shadow of shadows) {
    const partnership = partnerships.find(
      (p) => String(p.channelPartnerOrg) === String(shadow.channelPartnerOrg)
    );
    const terms = partnershipTermsFor(partnership);
    if (terms) byPartner.set(String(shadow._id), { terms, partnershipId: partnership._id });
  }
  return byPartner;
};

// The history line that says where the figure came from.
const describeRateSource = ({ rateSource, rateUsed }, rule) => {
  if (rateSource === 'partnership_terms') {
    return `Calculated from the terms agreed with this channel partner (${rateUsed.label})` +
      (rule ? `; TDS and payment parts from rule "${rule.name}".` : '.');
  }
  if (rateSource === 'commission_rule') return `Recalculated from rule "${rule.name}".`;
  if (rateSource === 'prospect_agreement') {
    return `No CommissionRule matched — derived from prospect commission agreement (${rateUsed.method} ${rateUsed.value}).`;
  }
  return 'No applicable commission rule and no fallback agreement.';
};

/**
 * (Re)generate CommissionRecords for a sale.
 * Safe to call repeatedly. Never throws into the caller's critical path —
 * callers should still await it but a failure only logs.
 *
 * @param {ObjectId|string} saleId
 * @param {ObjectId|string} [userId] - who triggered the sync (for history)
 */
const syncCommissionForSale = async (saleId, userId = null) => {
  try {
    const { default: SaleModel } = await import('../models/salesModel.js');
    const { default: CommissionRule } = await import('../models/commissionRuleModel.js');
    const { default: CommissionRecord } = await import('../models/commissionRecordModel.js');

    const sale = await SaleModel.findById(saleId);
    if (!sale) return;

    const attribution = sale.channelPartnerAttribution || {};
    const partners =
      attribution.viaChannelPartner && Array.isArray(attribution.partners)
        ? attribution.partners.filter((p) => p.channelPartner)
        : [];

    const existing = await CommissionRecord.find({ sale: sale._id });
    const keepPartnerIds = new Set(partners.map((p) => String(p.channelPartner)));

    // Cancel records for CPs no longer attributed. What is unpaid is cancelled.
    // Commission already paid to a removed CP is listed "to recover" — the
    // same entry a cancelled booking creates — so it is not left as a history
    // note nobody sees.
    for (const rec of existing) {
      if (!keepPartnerIds.has(String(rec.channelPartner))) {
        const hasPaid = hasAnyPayment(rec);
        const { applyAttributionRemovalToCommissionRecord, listPaidCommissionToRecover } =
          await import('./saleCancellationService.js');
        const result = applyAttributionRemovalToCommissionRecord(rec, { actorId: userId });
        if (result !== 'unchanged') await rec.save();
        // Asked every time for a paid record, not only on the first removal:
        // there is one entry per commission record, so a second ask creates
        // nothing, and an entry that could not be made earlier is made now.
        if (hasPaid) {
          await listPaidCommissionToRecover({
            record: rec,
            sale,
            cause: 'attribution_removed',
            actorId: userId,
            actorOrgId: sale.organization,
            logTag: '[Commission]',
          });
        }
      }
    }

    const rule = await resolveRule(CommissionRule, sale.organization, sale.project);

    // Terms agreed on the partnership with each CP come before the rule.
    let partnershipTermsByPartner = new Map();
    try {
      partnershipTermsByPartner = await resolvePartnershipTerms(
        sale.organization,
        partners.map((p) => p.channelPartner)
      );
    } catch (termsErr) {
      console.warn('[Commission] partnership terms lookup failed (falling back to the rule):', termsErr.message);
    }

    // 2026-05-24 lifecycle-repair (B4): when no rule matches, pull the
    // Prospect.commissionAgreement (from the upstream sourceProspect) as a
    // fallback so the CommissionRecord isn't silently created at ₹0. This
    // bridges the CP-side intent (commission agreed at prospect creation)
    // to the dev-side accrual ledger in the absence of a formal rule.
    let fallbackAgreement = null;
    if (!rule) {
      try {
        const { default: Lead } = await import('../models/leadModel.js');
        const { default: Prospect } = await import('../models/prospectModel.js');
        const lead = sale.lead
          ? await Lead.findById(sale.lead).select('sourceProspect').lean()
          : null;
        if (lead?.sourceProspect) {
          const prospect = await Prospect.findById(lead.sourceProspect)
            .select('commissionAgreement')
            .lean();
          if (prospect?.commissionAgreement?.type && prospect.commissionAgreement.value != null) {
            fallbackAgreement = prospect.commissionAgreement;
          }
        }
      } catch (lookupErr) {
        // Non-fatal — proceed with rule=null and no fallback (legacy behaviour).
        console.warn(`[Commission] fallback agreement lookup failed:`, lookupErr.message);
      }
    }

    for (const partner of partners) {
      const rec = existing.find(
        (r) => String(r.channelPartner) === String(partner.channelPartner)
      );
      const hasPaid = rec && hasAnyPayment(rec);

      if (hasPaid) {
        // Immutable — leave amounts/payouts; just note if the share drifted.
        if (rec.sharePct !== partner.sharePct) {
          rec.history.push({ by: userId, action: 'share_changed_after_payout',
            note: `Attribution share changed to ${partner.sharePct}% but a payout is already paid — record left unchanged.` });
          await rec.save();
        }
        continue;
      }

      // A record made before partnership terms were used keeps the precedence
      // it was made with, so existing figures do not move.
      const legacyPrecedence = Boolean(rec) && (rec.legacyPrecedence === true || !rec.rateSource);
      const agreed = partnershipTermsByPartner.get(String(partner.channelPartner)) || null;
      const computed = computeCommission({
        rule,
        partnershipTerms: agreed?.terms || null,
        prospectAgreement: rule ? null : fallbackAgreement,
        sale,
        sharePct: partner.sharePct,
        legacyPrecedence,
      });
      const { grossAmount, tdsAmount, netAmount, payouts, rateSource, rateUsed } = computed;
      const partnershipId = rateSource === 'partnership_terms' ? agreed.partnershipId : null;
      const historyNote = describeRateSource(computed, rule);

      if (rec) {
        rec.agent = partner.agent || null;
        rec.commissionRule = rule?._id || null;
        rec.sharePct = partner.sharePct;
        rec.grossAmount = grossAmount;
        rec.tdsAmount = tdsAmount;
        rec.netAmount = netAmount;
        rec.payouts = payouts;
        rec.rateSource = rateSource;
        rec.rateUsed = rateUsed;
        rec.partnership = partnershipId;
        rec.legacyPrecedence = legacyPrecedence;
        rec.status = 'cancelled' === rec.status ? 'accrued' : rec.status;
        rec.recomputeStatus();
        rec.history.push({ by: userId, action: 'recalculated', note: historyNote });
        await rec.save();
      } else {
        try {
          await CommissionRecord.create({
            organization: sale.organization,
            sale: sale._id,
            channelPartner: partner.channelPartner,
            agent: partner.agent || null,
            commissionRule: rule?._id || null,
            sharePct: partner.sharePct,
            grossAmount,
            tdsAmount,
            netAmount,
            payouts,
            rateSource,
            rateUsed,
            partnership: partnershipId,
            legacyPrecedence: false,
            status: 'accrued',
            history: [{ by: userId, action: 'created', note: historyNote }],
          });

          // Phase 5.7: if we had to create the record without either a rule
          // OR a fallback agreement (grossAmount=0), notify the dev so they
          // can configure a CommissionRule. The CP will keep waiting for the
          // 20% trigger that, when it fires, will draft an invoice with
          // baseAmount=0 — useless. Better to flag now.
          if (rateSource === 'none') {
            try {
              const { notifyUsersWithPermission } = await import('./notificationService.js');
              await notifyUsersWithPermission({
                organizationId: sale.organization,
                permission: 'channel_partners:manage_commission_rules',
                type: 'commission_rule_missing',
                title: 'Commission rule missing for CP-attributed sale',
                message:
                  `A CP-attributed sale was booked but no CommissionRule matches this project and the ` +
                  `prospect has no commission agreement. Configure a rule to enable commission tracking.`,
                actionUrl: `/sales/${sale._id}`,
                relatedEntity: { type: 'Sale', id: sale._id },
                priority: 'high',
                actor: userId,
              });
            } catch (notifyErr) {
              console.warn('[Commission] commission_rule_missing notify failed (non-fatal):', notifyErr.message);
            }
          }
        } catch (createErr) {
          // A concurrent sync inserted this (sale, channelPartner) first —
          // the unique index rejects the duplicate; update that record instead.
          if (createErr.code !== 11000) throw createErr;
          const dupe = await CommissionRecord.findOne({
            sale: sale._id,
            channelPartner: partner.channelPartner,
          });
          if (dupe && !hasAnyPayment(dupe)) {
            dupe.agent = partner.agent || null;
            dupe.commissionRule = rule?._id || null;
            dupe.sharePct = partner.sharePct;
            dupe.grossAmount = grossAmount;
            dupe.tdsAmount = tdsAmount;
            dupe.netAmount = netAmount;
            dupe.payouts = payouts;
            dupe.rateSource = rateSource;
            dupe.rateUsed = rateUsed;
            dupe.partnership = partnershipId;
            dupe.recomputeStatus();
            await dupe.save();
          }
        }
      }
    }
    // 2026-05-24 lifecycle-repair: bidirectional sync — mirror the dev-side
    // CommissionRecord state back to the CP-side Prospect.commission ledger
    // so the SP5 reconciliation page shows 'matched' without requiring the CP
    // to manually update their own ledger. This is the "no hiccups, no manual
    // re-tagging" requirement applied to the CP-side view of the deal.
    //
    // Best-effort: a failure here doesn't block the dev-side accrual.
    if (sale.lead) {
      try {
        const { default: Lead } = await import('../models/leadModel.js');
        const { default: Prospect } = await import('../models/prospectModel.js');
        const lead = await Lead.findById(sale.lead).select('sourceProspect').lean();
        if (lead?.sourceProspect) {
          const prospect = await Prospect.findById(lead.sourceProspect);
          if (prospect) {
            // Re-aggregate THIS CP's records (after the loop above ran). On a
            // booking shared between CPs the others' shares are not this
            // CP's commission.
            const { default: ChannelPartner } = await import('../models/channelPartnerModel.js');
            const ownShadows = await ChannelPartner.find({
              organization: sale.organization,
              channelPartnerOrg: prospect.organization,
            }).select('_id').lean();
            const cpRecords = await CommissionRecord.find({
              sale: sale._id,
              channelPartner: { $in: ownShadows.map((c) => c._id) },
              status: { $ne: 'cancelled' },
            });
            const totalGross = cpRecords.reduce((s, r) => s + (r.grossAmount || 0), 0);

            // Mirror expected amount to the prospect.
            prospect.commission = prospect.commission || {};
            prospect.commission.expectedAmount = totalGross;

            // Mirror booking snapshot only if the CP hasn't recorded one yet
            // (don't stomp CP-side edits — they're the source of truth for
            // their own working notes).
            if (!prospect.booking?.bookedAt) {
              prospect.booking = {
                bookedAt: sale.bookingDate || new Date(),
                unitInfo: prospect.booking?.unitInfo || '',
                salePrice: sale.salePrice || 0,
                currency: prospect.booking?.currency || 'INR',
                notes: prospect.booking?.notes || '',
              };
            }

            await prospect.save();
          }
        }
      } catch (mirrorErr) {
        console.warn(`[Commission] CP-side ledger mirror failed (non-fatal):`, mirrorErr.message);
      }
    }
  } catch (err) {
    console.error(`[Commission] syncCommissionForSale failed for ${saleId}:`, err.message);
  }
};

// ─── LEGACY (deprecated — no longer called by active routes) ──────────────

/**
 * Creates a commission record for a sale
 * @param {Object} saleData - Sale information
 * @param {string} partnerId - Partner user ID
 * @param {string} commissionStructureId - Commission structure to use
 * @param {string} userId - User creating the commission
 * @returns {Object} Created commission record
 */
const createCommissionForSale = async (saleData, partnerId, commissionStructureId, userId) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    // Validate inputs
    const [sale, partner, commissionStructure] = await Promise.all([
      Sale.findById(saleData.saleId).session(session),
      User.findById(partnerId).session(session),
      CommissionStructure.findById(commissionStructureId).session(session)
    ]);
    
    if (!sale) throw new Error('Sale not found');
    if (!partner) throw new Error('Partner not found');
    if (!commissionStructure) throw new Error('Commission structure not found');
    
    // Check if commission already exists for this sale
    const existingCommission = await PartnerCommission.findOne({
      sale: saleData.saleId,
      partner: partnerId
    }).session(session);
    
    if (existingCommission) {
      throw new Error('Commission already exists for this sale and partner');
    }
    
    // Get partner performance data
    const partnerPerformance = await getPartnerPerformanceData(partnerId, sale.organization);
    
    // Prepare sale details for commission calculation
    const saleDetails = {
      salePrice: sale.salePrice,
      basePrice: sale.basePrice || sale.salePrice,
      unitType: saleData.unitType,
      saleDate: sale.bookingDate,
      partnerSalesVolume: partnerPerformance.totalSalesVolume
    };
    
    // Calculate commission using the structure
    const commissionCalculation = commissionStructure.calculateCommission(saleDetails, partnerPerformance);
    
    // Determine payment schedule
    const paymentSchedule = calculatePaymentSchedule(
      commissionCalculation.netCommission,
      commissionStructure.paymentTerms,
      sale.bookingDate
    );
    
    // Create commission record
    const commission = new PartnerCommission({
      organization: sale.organization,
      project: sale.project,
      sale: sale._id,
      partner: partnerId,
      commissionStructure: commissionStructureId,
      saleDetails: {
        salePrice: sale.salePrice,
        basePrice: sale.basePrice || sale.salePrice,
        unitType: saleData.unitType,
        saleDate: sale.bookingDate,
        bookingDate: sale.bookingDate,
        customer: sale.lead
      },
      partnerPerformance: partnerPerformance,
      commissionCalculation: {
        calculationMethod: commissionStructure.calculationMethod,
        breakdown: commissionCalculation.calculationDetails,
        grossCommission: commissionCalculation.grossCommission,
        bonuses: commissionCalculation.bonusBreakdown || [],
        totalBonuses: commissionCalculation.bonusAmount,
        deductions: commissionCalculation.deductions?.breakdown || [],
        totalDeductions: commissionCalculation.deductions?.totalDeductions || 0,
        netCommission: commissionCalculation.netCommission,
        calculationDate: new Date()
      },
      paymentSchedule: paymentSchedule,
      paymentDetails: {
        totalPaid: 0,
        totalPending: commissionCalculation.netCommission
      },
      taxDetails: {
        tdsDeducted: commissionCalculation.deductions?.tds || 0,
        tdsRate: commissionStructure.taxSettings.tdsRate,
        gstAmount: commissionCalculation.deductions?.gst || 0,
        gstRate: commissionStructure.taxSettings.gstRate,
        financialYear: getCurrentFinancialYear()
      },
      clawbackDetails: {
        isClawbackEligible: true,
        clawbackPeriod: commissionStructure.specialConditions.clawbackPeriod
      },
      createdBy: userId
    });
    
    // Set approval workflow if required
    if (commissionStructure.approvalWorkflow.requiresApproval) {
      commission.approvalWorkflow = {
        requiresApproval: true,
        approvalStatus: 'pending',
        approvers: commissionStructure.approvalWorkflow.approvers
      };
      commission.status = 'pending_approval';
    } else {
      commission.status = 'approved';
    }
    
    await commission.save({ session });
    
    // Update commission structure usage stats
    await updateCommissionStructureUsage(commissionStructureId, commissionCalculation.netCommission, session);
    
    await session.commitTransaction();
    session.endSession();
    
    return commission;
    
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw new Error(`Failed to create commission: ${error.message}`);
  }
};

/**
 * Processes commission payments for approved commissions
 * @param {Array} commissionIds - Array of commission IDs to process
 * @param {Object} paymentData - Payment details
 * @param {string} userId - User processing the payment
 * @returns {Object} Payment processing results
 */
const processCommissionPayments = async (commissionIds, paymentData, userId) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const results = {
      successful: [],
      failed: [],
      totalAmount: 0
    };
    
    for (const commissionId of commissionIds) {
      try {
        const commission = await PartnerCommission.findById(commissionId).session(session);
        
        if (!commission) {
          results.failed.push({
            commissionId,
            error: 'Commission not found'
          });
          continue;
        }
        
        if (commission.status !== 'approved') {
          results.failed.push({
            commissionId,
            error: 'Commission not approved for payment'
          });
          continue;
        }
        
        const paymentAmount = paymentData.amounts?.[commissionId] || commission.pendingAmount;
        
        await commission.recordPayment({
          amount: paymentAmount,
          paymentMethod: paymentData.paymentMethod,
          paymentReference: paymentData.paymentReference,
          paymentDate: paymentData.paymentDate || new Date()
        }, userId);
        
        results.successful.push({
          commissionId,
          amount: paymentAmount,
          partnerId: commission.partner,
          status: commission.status
        });
        
        results.totalAmount += paymentAmount;
        
      } catch (error) {
        results.failed.push({
          commissionId,
          error: error.message
        });
      }
    }
    
    await session.commitTransaction();
    session.endSession();
    
    return results;
    
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw new Error(`Failed to process commission payments: ${error.message}`);
  }
};

/**
 * Calculates commission adjustments for sale modifications
 * @param {string} saleId - Sale ID
 * @param {Object} saleChanges - Changes to the sale
 * @param {string} userId - User making the adjustment
 * @returns {Object} Adjustment results
 */
const adjustCommissionForSaleChange = async (saleId, saleChanges, userId) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    // Get all commissions for this sale
    const commissions = await PartnerCommission.find({ sale: saleId }).session(session);
    
    if (commissions.length === 0) {
      throw new Error('No commissions found for this sale');
    }
    
    const adjustmentResults = [];
    
    for (const commission of commissions) {
      const commissionStructure = await CommissionStructure.findById(commission.commissionStructure).session(session);
      
      if (!commissionStructure) {
        continue;
      }
      
      // Recalculate commission with new sale data
      const newSaleDetails = {
        salePrice: saleChanges.salePrice || commission.saleDetails.salePrice,
        basePrice: saleChanges.basePrice || commission.saleDetails.basePrice,
        unitType: saleChanges.unitType || commission.saleDetails.unitType,
        saleDate: commission.saleDetails.saleDate,
        partnerSalesVolume: commission.partnerPerformance.totalSalesVolume
      };
      
      const newCommissionCalculation = commissionStructure.calculateCommission(newSaleDetails, commission.partnerPerformance);
      
      const oldAmount = commission.commissionCalculation.netCommission;
      const newAmount = newCommissionCalculation.netCommission;
      
      if (Math.abs(oldAmount - newAmount) > 0.01) {
        // Adjust commission amount
        await commission.adjustCommissionAmount(
          newAmount,
          `Sale modification: ${JSON.stringify(saleChanges)}`,
          userId
        );
        
        adjustmentResults.push({
          commissionId: commission._id,
          partnerId: commission.partner,
          oldAmount,
          newAmount,
          adjustment: newAmount - oldAmount
        });
      }
    }
    
    await session.commitTransaction();
    session.endSession();
    
    return adjustmentResults;
    
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw new Error(`Failed to adjust commission: ${error.message}`);
  }
};

/**
 * Generates commission report for a period
 * @param {string} organizationId - Organization ID
 * @param {Object} filters - Report filters
 * @returns {Object} Commission report
 */
const generateCommissionReport = async (organizationId, filters = {}) => {
  try {
    const { startDate, endDate, partnerId, projectId, status } = filters;
    
    // Build query
    const query = { organization: organizationId };
    
    if (startDate && endDate) {
      query['saleDetails.saleDate'] = {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      };
    }
    
    if (partnerId) {
      query.partner = partnerId;
    }
    
    if (projectId) {
      query.project = projectId;
    }
    
    if (status) {
      query.status = status;
    }
    
    // Get commission data
    const commissions = await PartnerCommission.find(query)
      .populate('partner', 'firstName lastName email')
      .populate('project', 'name')
      .populate('sale', 'salePrice bookingDate')
      .sort({ 'saleDetails.saleDate': -1 });
    
    // Calculate summary statistics
    const summary = await PartnerCommission.aggregate([
      { $match: query },
      {
        $group: {
          _id: null,
          totalCommissions: { $sum: '$commissionCalculation.netCommission' },
          totalPaid: { $sum: '$paymentDetails.totalPaid' },
          totalPending: { $sum: '$paymentDetails.totalPending' },
          totalSales: { $sum: '$saleDetails.salePrice' },
          commissionsCount: { $sum: 1 },
          averageCommission: { $avg: '$commissionCalculation.netCommission' },
          averageCommissionRate: { $avg: '$commissionCalculation.breakdown.commissionRate' }
        }
      }
    ]);
    
    // Partner-wise breakdown
    const partnerBreakdown = await PartnerCommission.aggregate([
      { $match: query },
      {
        $group: {
          _id: '$partner',
          totalCommissions: { $sum: '$commissionCalculation.netCommission' },
          totalPaid: { $sum: '$paymentDetails.totalPaid' },
          totalPending: { $sum: '$paymentDetails.totalPending' },
          commissionsCount: { $sum: 1 },
          averageCommission: { $avg: '$commissionCalculation.netCommission' }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'partnerInfo'
        }
      },
      { $unwind: '$partnerInfo' },
      {
        $project: {
          partnerId: '$_id',
          partnerName: { $concat: ['$partnerInfo.firstName', ' ', '$partnerInfo.lastName'] },
          totalCommissions: 1,
          totalPaid: 1,
          totalPending: 1,
          commissionsCount: 1,
          averageCommission: 1
        }
      },
      { $sort: { totalCommissions: -1 } }
    ]);
    
    // Status-wise breakdown
    const statusBreakdown = await PartnerCommission.aggregate([
      { $match: query },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmount: { $sum: '$commissionCalculation.netCommission' }
        }
      },
      { $sort: { totalAmount: -1 } }
    ]);
    
    return {
      summary: summary[0] || {
        totalCommissions: 0,
        totalPaid: 0,
        totalPending: 0,
        totalSales: 0,
        commissionsCount: 0,
        averageCommission: 0,
        averageCommissionRate: 0
      },
      partnerBreakdown,
      statusBreakdown,
      commissions,
      filters,
      generatedAt: new Date()
    };
    
  } catch (error) {
    throw new Error(`Failed to generate commission report: ${error.message}`);
  }
};

/**
 * Gets partner performance data for commission calculation
 * @param {string} partnerId - Partner ID
 * @param {string} organizationId - Organization ID
 * @returns {Object} Partner performance data
 */
const getPartnerPerformanceData = async (partnerId, organizationId) => {
  try {
    // Get partner's sales history
    const salesHistory = await Sale.find({
      salesPerson: partnerId,
      organization: organizationId
    }).sort({ bookingDate: -1 });
    
    // Get partner's commission history
    const commissionHistory = await PartnerCommission.find({
      partner: partnerId,
      organization: organizationId
    }).sort({ createdAt: -1 });
    
    // Calculate performance metrics
    const totalSalesVolume = salesHistory.reduce((sum, sale) => sum + sale.salePrice, 0);
    const totalUnitsSold = salesHistory.length;
    const lastSaleDate = salesHistory[0]?.bookingDate;
    
    // Get partner info
    const partner = await User.findById(partnerId);
    const monthsWithCompany = partner?.createdAt ? 
      Math.floor((new Date() - partner.createdAt) / (1000 * 60 * 60 * 24 * 30)) : 0;
    
    // Calculate average rating (placeholder - would come from reviews system)
    const averageRating = 4.0; // Default rating
    
    return {
      totalSalesVolume,
      totalUnitsSold,
      averageRating,
      monthsWithCompany,
      lastSaleDate,
      totalCommissions: commissionHistory.length,
      totalCommissionEarned: commissionHistory.reduce((sum, comm) => sum + comm.commissionCalculation.netCommission, 0)
    };
    
  } catch (error) {
    throw new Error(`Failed to get partner performance data: ${error.message}`);
  }
};

/**
 * Calculates payment schedule for commission
 * @param {number} commissionAmount - Total commission amount
 * @param {Object} paymentTerms - Payment terms from commission structure
 * @param {Date} saleDate - Sale date
 * @returns {Object} Payment schedule
 */
const calculatePaymentSchedule = (commissionAmount, paymentTerms, saleDate) => {
  const schedule = {
    paymentMethod: paymentTerms.paymentSchedule,
    scheduledDate: new Date(saleDate),
    holdPeriod: paymentTerms.holdPeriod,
    installments: [],
    totalInstallments: 1
  };
  
  // Add payment delay
  schedule.scheduledDate.setDate(schedule.scheduledDate.getDate() + paymentTerms.paymentDelay);
  
  // Add hold period
  if (paymentTerms.holdPeriod > 0) {
    schedule.holdUntil = new Date(schedule.scheduledDate);
    schedule.holdUntil.setDate(schedule.holdUntil.getDate() + paymentTerms.holdPeriod);
  }
  
  // Create installments based on payment schedule
  switch (paymentTerms.paymentSchedule) {
    case 'immediate':
      schedule.installments.push({
        installmentNumber: 1,
        amount: commissionAmount,
        dueDate: schedule.scheduledDate,
        status: 'pending'
      });
      break;
      
    case 'monthly':
      // Split into monthly installments if amount is large
      if (commissionAmount > paymentTerms.minimumPayoutAmount * 3) {
        schedule.totalInstallments = 3;
        const monthlyAmount = commissionAmount / 3;
        
        for (let i = 0; i < 3; i++) {
          const installmentDate = new Date(schedule.scheduledDate);
          installmentDate.setMonth(installmentDate.getMonth() + i);
          
          schedule.installments.push({
            installmentNumber: i + 1,
            amount: monthlyAmount,
            dueDate: installmentDate,
            status: 'pending'
          });
        }
      } else {
        schedule.installments.push({
          installmentNumber: 1,
          amount: commissionAmount,
          dueDate: schedule.scheduledDate,
          status: 'pending'
        });
      }
      break;
      
    default:
      schedule.installments.push({
        installmentNumber: 1,
        amount: commissionAmount,
        dueDate: schedule.scheduledDate,
        status: 'pending'
      });
  }
  
  return schedule;
};

/**
 * Updates commission structure usage statistics
 * @param {string} structureId - Commission structure ID
 * @param {number} commissionAmount - Commission amount
 * @param {Object} session - Database session
 */
const updateCommissionStructureUsage = async (structureId, commissionAmount, session) => {
  try {
    await CommissionStructure.findByIdAndUpdate(
      structureId,
      {
        $inc: {
          'usageStats.totalPartnersUsing': 1,
          'usageStats.totalCommissionPaid': commissionAmount
        },
        $set: {
          'usageStats.lastUsedDate': new Date()
        }
      },
      { session }
    );
  } catch (error) {
    console.error('Failed to update commission structure usage:', error);
  }
};

/**
 * Gets current financial year
 * @returns {string} Financial year (e.g., "2024-25")
 */
const getCurrentFinancialYear = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  
  // Financial year starts from April
  if (month >= 4) {
    return `${year}-${(year + 1).toString().slice(-2)}`;
  } else {
    return `${year - 1}-${year.toString().slice(-2)}`;
  }
};

/**
 * Bulk approve commissions
 * @param {Array} commissionIds - Array of commission IDs to approve
 * @param {string} userId - User approving the commissions
 * @param {string} notes - Approval notes
 * @returns {Object} Approval results
 */
const bulkApproveCommissions = async (commissionIds, userId, notes) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const results = {
      approved: [],
      failed: [],
      totalAmount: 0
    };
    
    for (const commissionId of commissionIds) {
      try {
        const commission = await PartnerCommission.findById(commissionId).session(session);
        
        if (!commission) {
          results.failed.push({
            commissionId,
            error: 'Commission not found'
          });
          continue;
        }
        
        if (commission.status !== 'pending_approval') {
          results.failed.push({
            commissionId,
            error: 'Commission not pending approval'
          });
          continue;
        }
        
        await commission.approveCommission(userId, notes);
        
        results.approved.push({
          commissionId,
          amount: commission.commissionCalculation.netCommission,
          partnerId: commission.partner
        });
        
        results.totalAmount += commission.commissionCalculation.netCommission;
        
      } catch (error) {
        results.failed.push({
          commissionId,
          error: error.message
        });
      }
    }
    
    await session.commitTransaction();
    session.endSession();
    
    return results;
    
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw new Error(`Failed to bulk approve commissions: ${error.message}`);
  }
};

/**
 * Recalculates commission for existing record
 * @param {string} commissionId - Commission ID
 * @param {string} userId - User triggering recalculation
 * @returns {Object} Recalculation results
 */
const recalculateCommission = async (commissionId, userId) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const commission = await PartnerCommission.findById(commissionId).session(session);
    
    if (!commission) {
      throw new Error('Commission not found');
    }
    
    const commissionStructure = await CommissionStructure.findById(commission.commissionStructure).session(session);
    
    if (!commissionStructure) {
      throw new Error('Commission structure not found');
    }
    
    // Get updated partner performance data
    const partnerPerformance = await getPartnerPerformanceData(commission.partner, commission.organization);
    
    // Recalculate commission
    const saleDetails = {
      salePrice: commission.saleDetails.salePrice,
      basePrice: commission.saleDetails.basePrice,
      unitType: commission.saleDetails.unitType,
      saleDate: commission.saleDetails.saleDate,
      partnerSalesVolume: partnerPerformance.totalSalesVolume
    };
    
    const newCommissionCalculation = commissionStructure.calculateCommission(saleDetails, partnerPerformance);
    
    const oldAmount = commission.commissionCalculation.netCommission;
    const newAmount = newCommissionCalculation.netCommission;
    
    if (Math.abs(oldAmount - newAmount) > 0.01) {
      // Update commission calculation
      commission.commissionCalculation = {
        calculationMethod: commissionStructure.calculationMethod,
        breakdown: newCommissionCalculation.calculationDetails,
        grossCommission: newCommissionCalculation.grossCommission,
        bonuses: newCommissionCalculation.bonusBreakdown || [],
        totalBonuses: newCommissionCalculation.bonusAmount,
        deductions: newCommissionCalculation.deductions?.breakdown || [],
        totalDeductions: newCommissionCalculation.deductions?.totalDeductions || 0,
        netCommission: newCommissionCalculation.netCommission,
        calculationDate: new Date()
      };
      
      // Update payment details
      commission.paymentDetails.totalPending = newCommissionCalculation.netCommission - commission.paymentDetails.totalPaid;
      
      // Update partner performance
      commission.partnerPerformance = partnerPerformance;
      
      // Add adjustment record
      commission.adjustments.push({
        adjustmentType: newAmount > oldAmount ? 'amount_increase' : 'amount_decrease',
        adjustmentAmount: Math.abs(newAmount - oldAmount),
        previousAmount: oldAmount,
        newAmount: newAmount,
        reason: 'Commission recalculated based on updated partner performance',
        adjustedBy: userId
      });
      
      commission.lastModifiedBy = userId;
      
      await commission.save({ session });
    }
    
    await session.commitTransaction();
    session.endSession();
    
    return {
      commissionId,
      oldAmount,
      newAmount,
      adjustment: newAmount - oldAmount,
      recalculated: Math.abs(oldAmount - newAmount) > 0.01
    };
    
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw new Error(`Failed to recalculate commission: ${error.message}`);
  }
};

/**
 * Gets commission analytics for dashboard
 * @param {string} organizationId - Organization ID
 * @param {Object} filters - Analytics filters
 * @returns {Object} Commission analytics
 */
const getCommissionAnalytics = async (organizationId, filters = {}) => {
  try {
    const { period = 30, partnerId, projectId } = filters;
    
    // Calculate date range
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - parseInt(period));
    
    const matchConditions = {
      organization: organizationId,
      createdAt: { $gte: startDate }
    };
    
    if (partnerId) {
      matchConditions.partner = partnerId;
    }
    
    if (projectId) {
      matchConditions.project = projectId;
    }
    
    // Overall commission metrics
    const overallMetrics = await PartnerCommission.aggregate([
      { $match: matchConditions },
      {
        $group: {
          _id: null,
          totalCommissions: { $sum: '$commissionCalculation.netCommission' },
          totalPaid: { $sum: '$paymentDetails.totalPaid' },
          totalPending: { $sum: '$paymentDetails.totalPending' },
          totalSales: { $sum: '$saleDetails.salePrice' },
          commissionsCount: { $sum: 1 },
          averageCommission: { $avg: '$commissionCalculation.netCommission' },
          averageCommissionRate: { $avg: '$commissionCalculation.breakdown.commissionRate' }
        }
      }
    ]);
    
    // Commission status breakdown
    const statusBreakdown = await PartnerCommission.aggregate([
      { $match: matchConditions },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmount: { $sum: '$commissionCalculation.netCommission' }
        }
      }
    ]);
    
    // Monthly commission trends
    const monthlyTrends = await PartnerCommission.aggregate([
      { $match: matchConditions },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' }
          },
          totalCommissions: { $sum: '$commissionCalculation.netCommission' },
          totalPaid: { $sum: '$paymentDetails.totalPaid' },
          commissionsCount: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);
    
    // Top performing partners
    const topPartners = await PartnerCommission.aggregate([
      { $match: matchConditions },
      {
        $group: {
          _id: '$partner',
          totalCommissions: { $sum: '$commissionCalculation.netCommission' },
          totalPaid: { $sum: '$paymentDetails.totalPaid' },
          commissionsCount: { $sum: 1 },
          averageCommission: { $avg: '$commissionCalculation.netCommission' }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'partnerInfo'
        }
      },
      { $unwind: '$partnerInfo' },
      {
        $project: {
          partnerId: '$_id',
          partnerName: { $concat: ['$partnerInfo.firstName', ' ', '$partnerInfo.lastName'] },
          totalCommissions: 1,
          totalPaid: 1,
          commissionsCount: 1,
          averageCommission: 1
        }
      },
      { $sort: { totalCommissions: -1 } },
      { $limit: 10 }
    ]);
    
    // Commission method breakdown
    const methodBreakdown = await PartnerCommission.aggregate([
      { $match: matchConditions },
      {
        $group: {
          _id: '$commissionCalculation.calculationMethod',
          count: { $sum: 1 },
          totalAmount: { $sum: '$commissionCalculation.netCommission' },
          averageAmount: { $avg: '$commissionCalculation.netCommission' }
        }
      }
    ]);
    
    return {
      period: `${period} days`,
      overallMetrics: overallMetrics[0] || {
        totalCommissions: 0,
        totalPaid: 0,
        totalPending: 0,
        totalSales: 0,
        commissionsCount: 0,
        averageCommission: 0,
        averageCommissionRate: 0
      },
      statusBreakdown,
      monthlyTrends,
      topPartners,
      methodBreakdown,
      generatedAt: new Date()
    };
    
  } catch (error) {
    throw new Error(`Failed to get commission analytics: ${error.message}`);
  }
};

/**
 * Validates commission structure configuration
 * @param {Object} structureData - Commission structure data
 * @returns {Object} Validation results
 */
const validateCommissionStructure = (structureData) => {
  const errors = [];
  const warnings = [];
  
  // Validate basic fields
  if (!structureData.structureName || structureData.structureName.trim() === '') {
    errors.push('Structure name is required');
  }
  
  if (!structureData.calculationMethod) {
    errors.push('Calculation method is required');
  }
  
  if (!structureData.validityPeriod?.startDate || !structureData.validityPeriod?.endDate) {
    errors.push('Validity period start and end dates are required');
  }
  
  if (structureData.validityPeriod?.startDate && structureData.validityPeriod?.endDate) {
    if (new Date(structureData.validityPeriod.startDate) >= new Date(structureData.validityPeriod.endDate)) {
      errors.push('Start date must be before end date');
    }
  }
  
  // Validate tiered structure
  if (structureData.calculationMethod === 'tiered' && structureData.commissionTiers) {
    if (structureData.commissionTiers.length === 0) {
      errors.push('At least one commission tier is required for tiered calculation');
    }
    
    // Check for overlapping tiers
    for (let i = 0; i < structureData.commissionTiers.length; i++) {
      const tier = structureData.commissionTiers[i];
      if (tier.minSales >= tier.maxSales && tier.maxSales !== null) {
        errors.push(`Tier ${i + 1}: Maximum sales must be greater than minimum sales`);
      }
    }
  }
  
  // Validate percentage rates
  if (structureData.baseCommissionRate && (structureData.baseCommissionRate < 0 || structureData.baseCommissionRate > 100)) {
    errors.push('Base commission rate must be between 0 and 100');
  }
  
  // Validate unit type rates
  if (structureData.unitTypeRates) {
    structureData.unitTypeRates.forEach((rate, index) => {
      if (rate.commissionRate < 0 || rate.commissionRate > 100) {
        errors.push(`Unit type rate ${index + 1}: Commission rate must be between 0 and 100`);
      }
    });
  }
  
  // Validate TDS rate
  if (structureData.taxSettings?.tdsRate && (structureData.taxSettings.tdsRate < 0 || structureData.taxSettings.tdsRate > 30)) {
    warnings.push('TDS rate seems unusually high or low');
  }
  
  // Validate performance bonuses
  if (structureData.performanceBonuses) {
    structureData.performanceBonuses.forEach((bonus, index) => {
      if (!bonus.bonusName || bonus.bonusName.trim() === '') {
        errors.push(`Performance bonus ${index + 1}: Bonus name is required`);
      }
      
      if (!bonus.validFrom || !bonus.validUntil) {
        errors.push(`Performance bonus ${index + 1}: Valid from and until dates are required`);
      }
      
      if (bonus.validFrom && bonus.validUntil && new Date(bonus.validFrom) >= new Date(bonus.validUntil)) {
        errors.push(`Performance bonus ${index + 1}: Valid from date must be before valid until date`);
      }
    });
  }
  
  return {
    isValid: errors.length === 0,
    errors,
    warnings
  };
};

export {
  syncCommissionForSale,
  createCommissionForSale,
  processCommissionPayments,
  adjustCommissionForSaleChange,
  generateCommissionReport,
  getPartnerPerformanceData,
  bulkApproveCommissions,
  recalculateCommission,
  getCommissionAnalytics,
  validateCommissionStructure
};