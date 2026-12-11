// File: controllers/leadershipDashboardController.js
// Description: Controller for the Leadership / Promoter / Board Meeting Dashboard

import asyncHandler from 'express-async-handler';
import {
  getLeadershipOverview,
  getLeadershipProjectComparison,
} from '../services/leadershipDashboardService.js';

/**
 * Which projects the comparison may show. Pure.
 *   - full access (org owner): the requested ids, or null (= all projects)
 *   - otherwise: only accessible ids (intersected with any requested ids).
 *     A user with access to no projects gets [] (= no projects), never "all".
 * @param {string[]|null} requestedIds
 * @param {boolean} hasFullProjectAccess
 * @param {string[]|null} accessibleProjectIds
 * @returns {string[]|null}
 */
export const resolveComparisonProjectIds = (requestedIds, hasFullProjectAccess, accessibleProjectIds) => {
  if (hasFullProjectAccess === true) return requestedIds || null;
  const accessible = (accessibleProjectIds || []).map(String);
  if (!requestedIds) return accessible;
  const accessibleSet = new Set(accessible);
  return requestedIds.filter((id) => accessibleSet.has(String(id)));
};

/**
 * @desc    Get organization-wide leadership overview KPIs
 * @route   GET /api/leadership/overview
 * @access  Private (dashboard:leadership)
 */
const getOverview = asyncHandler(async (req, res) => {
  const { period = '30', startDate, endDate } = req.query;
  const orgId = req.user.organization;

  // Validate date params
  if ((startDate && !endDate) || (!startDate && endDate)) {
    res.status(400);
    throw new Error('Both startDate and endDate must be provided together');
  }

  // null = full access (org owner). Anyone else is limited to their accessible
  // projects — an empty list means no projects, never "all".
  const overviewProjectIds = req.hasFullProjectAccess === true ? null : (req.accessibleProjectIds || []);
  const data = await getLeadershipOverview(orgId, period, startDate, endDate, overviewProjectIds);

  res.json({
    success: true,
    data,
    metadata: {
      period: parseInt(period),
      dateRange: data._dateRange,
      generatedAt: new Date(),
    },
  });
});

/**
 * @desc    Get side-by-side project comparison metrics
 * @route   GET /api/leadership/project-comparison
 * @access  Private (dashboard:leadership)
 */
const getProjectComparison = asyncHandler(async (req, res) => {
  const {
    period = '30',
    startDate,
    endDate,
    projectIds,
    sortBy = 'revenue',
  } = req.query;
  const orgId = req.user.organization;

  if ((startDate && !endDate) || (!startDate && endDate)) {
    res.status(400);
    throw new Error('Both startDate and endDate must be provided together');
  }

  const projectIdArray = projectIds
    ? projectIds.split(',').map((id) => id.trim())
    : null;

  // Intersect requested projectIds with accessible ones
  // Org Owner (hasFullProjectAccess) can see all — pass requested IDs as-is or null for all
  const filteredProjectIds = resolveComparisonProjectIds(
    projectIdArray,
    req.hasFullProjectAccess,
    req.accessibleProjectIds
  );

  const data = await getLeadershipProjectComparison(
    orgId,
    period,
    startDate,
    endDate,
    filteredProjectIds, // null = all projects (full access); [] = none
    sortBy
  );

  res.json({
    success: true,
    data,
    metadata: {
      period: parseInt(period),
      dateRange: data._dateRange,
      generatedAt: new Date(),
      projectCount: data.projects.length,
      sortedBy: sortBy,
    },
  });
});

export { getOverview, getProjectComparison };
