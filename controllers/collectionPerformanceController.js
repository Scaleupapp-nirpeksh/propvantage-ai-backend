// File: controllers/collectionPerformanceController.js
// Description: GET /api/payments/reports/collection-performance
// Collection efficiency for the organisation: headline metrics for the chosen
// period (and the period before it), a per-salesperson breakdown, a per-project
// position, and rule-based observations. All figures are computed from
// instalments and sales; nothing is estimated.

import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';
import Installment from '../models/installmentModel.js';
import Sale from '../models/salesModel.js';
import User from '../models/userModel.js';
import Project from '../models/projectModel.js';
import Unit from '../models/unitModel.js';
import { projectAccessFilter } from '../utils/projectAccessHelper.js';
import {
  computeCollectionMetrics,
  computeCollectionMetricsBy,
  buildCollectionInsights,
} from '../services/payments/collectionMetrics.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_PERIODS = [7, 30, 60, 90, 180, 365];
const EXCLUDED_STATUSES = ['waived', 'cancelled'];

const publicMetrics = (m) => ({
  collection_rate: m.collection_rate,
  avg_collection_time: m.avg_collection_time,
  overdue_ratio: m.overdue_ratio,
});

export const getCollectionPerformance = asyncHandler(async (req, res) => {
  const requested = parseInt(req.query.period, 10);
  const periodDays = ALLOWED_PERIODS.includes(requested) ? requested : 30;

  const orgId = new mongoose.Types.ObjectId(String(req.user.organization));
  const access = projectAccessFilter(req);
  const now = new Date();
  const start = new Date(now.getTime() - periodDays * DAY_MS);
  const previousStart = new Date(start.getTime() - periodDays * DAY_MS);

  // ── Instalments that fell due in the current and the previous window ──────
  const windowRows = await Installment.find({
    organization: orgId,
    ...access,
    status: { $nin: EXCLUDED_STATUSES },
    currentDueDate: { $gte: previousStart, $lte: now },
  })
    .select('project sale currentAmount paidAmount currentDueDate lastPaymentDate status')
    .lean();

  const current = windowRows.filter((r) => new Date(r.currentDueDate) >= start);
  const previous = windowRows.filter((r) => new Date(r.currentDueDate) < start);

  const metrics = computeCollectionMetrics(current);
  const previousMetrics = computeCollectionMetrics(previous);

  // ── Team: attribute each instalment to the sale's salesperson ─────────────
  const saleIds = [...new Set(current.map((r) => String(r.sale)).filter(Boolean))];
  const sales = saleIds.length
    ? await Sale.find({ _id: { $in: saleIds }, organization: orgId }).select('salesPerson').lean()
    : [];
  const salesPersonBySale = new Map(sales.map((s) => [String(s._id), s.salesPerson ? String(s.salesPerson) : null]));
  const byPerson = computeCollectionMetricsBy(current, (r) => salesPersonBySale.get(String(r.sale)) || null);

  const users = byPerson.size
    ? await User.find({ _id: { $in: [...byPerson.keys()] }, organization: orgId })
        .select('firstName lastName role roleRef')
        .populate('roleRef', 'name')
        .lean()
    : [];
  const team = users
    .map((u) => {
      const m = byPerson.get(String(u._id));
      return {
        id: String(u._id),
        name: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || 'Unnamed user',
        role: u.roleRef?.name || u.role || '',
        collectedAmount: m.collectedAmount,
        dueAmount: m.dueAmount,
        installmentsDue: m.installmentsDue,
        collectionRate: m.collection_rate,
        avgCollectionTime: m.avg_collection_time,
        overdueRatio: m.overdue_ratio,
      };
    })
    .sort((a, b) => (b.collectionRate ?? -1) - (a.collectionRate ?? -1));

  // ── Projects: all-time position (booked value, collected, pending, overdue) ─
  const projectAgg = await Installment.aggregate([
    { $match: { organization: orgId, ...access, status: { $nin: EXCLUDED_STATUSES } } },
    {
      $project: {
        project: 1,
        currentAmount: { $ifNull: ['$currentAmount', 0] },
        paidAmount: { $ifNull: ['$paidAmount', 0] },
        isDue: { $lte: ['$currentDueDate', now] },
      },
    },
    {
      $addFields: {
        outstanding: { $max: [0, { $subtract: ['$currentAmount', '$paidAmount'] }] },
      },
    },
    {
      $group: {
        _id: '$project',
        totalCollected: { $sum: '$paidAmount' },
        pendingAmount: { $sum: '$outstanding' },
        dueToDate: { $sum: { $cond: ['$isDue', '$currentAmount', 0] } },
        collectedOfDue: { $sum: { $cond: ['$isDue', { $min: ['$paidAmount', '$currentAmount'] }, 0] } },
        overdueAmount: { $sum: { $cond: ['$isDue', '$outstanding', 0] } },
      },
    },
  ]);

  const projectIds = projectAgg.map((p) => p._id).filter(Boolean);
  const [projectDocs, saleAgg, unitAgg] = projectIds.length
    ? await Promise.all([
        Project.find({ _id: { $in: projectIds }, organization: orgId }).select('name').lean(),
        Sale.aggregate([
          { $match: { organization: orgId, project: { $in: projectIds }, status: { $ne: 'Cancelled' } } },
          { $group: { _id: '$project', totalSales: { $sum: '$salePrice' } } },
        ]),
        Unit.aggregate([
          { $match: { project: { $in: projectIds } } },
          {
            $group: {
              _id: '$project',
              totalUnits: { $sum: 1 },
              soldUnits: { $sum: { $cond: [{ $in: ['$status', ['booked', 'sold']] }, 1, 0] } },
            },
          },
        ]),
      ])
    : [[], [], []];

  const nameById = new Map(projectDocs.map((p) => [String(p._id), p.name]));
  const salesById = new Map(saleAgg.map((s) => [String(s._id), s.totalSales]));
  const unitsById = new Map(unitAgg.map((u) => [String(u._id), u]));

  const projects = projectAgg
    .filter((p) => p._id && nameById.has(String(p._id)))
    .map((p) => {
      const id = String(p._id);
      return {
        id,
        name: nameById.get(id),
        soldUnits: unitsById.get(id)?.soldUnits || 0,
        totalUnits: unitsById.get(id)?.totalUnits || 0,
        totalSales: salesById.get(id) || 0,
        totalCollected: p.totalCollected,
        pendingAmount: p.pendingAmount,
        overdueAmount: p.overdueAmount,
        collectionRate:
          p.dueToDate > 0 ? Math.round((p.collectedOfDue / p.dueToDate) * 1000) / 10 : null,
      };
    })
    .sort((a, b) => b.overdueAmount - a.overdueAmount);

  res.json({
    success: true,
    data: {
      periodDays,
      range: { start, end: now },
      metrics: publicMetrics(metrics),
      previousMetrics: publicMetrics(previousMetrics),
      totals: {
        installmentsDue: metrics.installmentsDue,
        installmentsLateOrUnpaid: metrics.installmentsLateOrUnpaid,
        dueAmount: metrics.dueAmount,
        collectedAmount: metrics.collectedAmount,
        outstandingAmount: metrics.outstandingAmount,
      },
      team,
      projects,
      insights: buildCollectionInsights({ metrics, previousMetrics, projects, periodDays }),
      generatedAt: now,
    },
  });
});

export default { getCollectionPerformance };
