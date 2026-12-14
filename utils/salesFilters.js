// File: utils/salesFilters.js
// Description: The filters a sales list / total / pipeline request asks for.
//
// Aggregate pipelines are not cast by Mongoose: an id sent as text never
// matches an ObjectId field, so the totals came out for everything (or for
// nothing). castSaleFilter casts a filter the same way Sale.find would.

import mongoose from 'mongoose';

const DAY_MS = 24 * 60 * 60 * 1000;
const given = (v) => typeof v === 'string' && v.trim() !== '' && v !== 'all';

/**
 * Narrow `filters` to one project, never widening what the person may see:
 * when `filters.project` already limits them to some projects ({ $in: [...] })
 * and the asked-for project is not one of them, nothing matches. Pure.
 */
export const withProject = (filters, project) => {
  if (!given(project)) return filters;
  const access = filters.project;
  if (access && Array.isArray(access.$in) && !access.$in.some((id) => String(id) === String(project))) {
    return { ...filters, project: { $in: [] } };
  }
  return { ...filters, project };
};

/**
 * Filters for GET /api/sales/pipeline (and the same words as GET /api/sales):
 * project / projectId, salesperson / salespersonId, period (last N days),
 * dateFrom / dateTo. `base` is { organization, ...projectAccessFilter }. Pure.
 */
export const buildSalesQueryFilters = (query = {}, base = {}, now = new Date()) => {
  let filters = withProject({ ...base }, query.project || query.projectId);
  const salesperson = query.salesperson || query.salespersonId;
  if (given(salesperson)) filters.salesPerson = salesperson;
  if (given(query.channelPartner) && mongoose.isValidObjectId(query.channelPartner)) {
    filters['channelPartnerAttribution.partners.channelPartner'] = query.channelPartner;
  }
  const days = Number.parseInt(query.period, 10);
  const range = {};
  if (Number.isFinite(days) && days > 0) range.$gte = new Date(now.getTime() - days * DAY_MS);
  if (given(query.dateFrom)) {
    const from = new Date(query.dateFrom);
    if (!Number.isNaN(from.getTime()) && (!range.$gte || from > range.$gte)) range.$gte = from;
  }
  if (given(query.dateTo)) {
    const to = new Date(query.dateTo);
    if (!Number.isNaN(to.getTime())) range.$lte = to;
  }
  if (Object.keys(range).length) filters = { ...filters, bookingDate: range };
  return filters;
};

/** The filter cast to the Sale schema (ids → ObjectIds, dates → Dates), for aggregate $match. */
export const castSaleFilter = (Sale, filters) => Sale.find({ ...filters }).cast(Sale);
