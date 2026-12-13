// File: controllers/bankStatementController.js
// "Match a bank statement" — thin handlers; the rules live in
// services/bankStatement/bankStatementService.js.

import asyncHandler from 'express-async-handler';
import * as service from '../services/bankStatement/bankStatementService.js';

const access = (req) => (req.isOwner ? null : (req.accessibleProjectIds ?? null));
const org = (req) => req.user.organization;

export const getBanks = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.banksAndLayouts({ organization: org(req) }) });
});

export const deleteLayout = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.forgetLayout({ organization: org(req), id: req.params.id }) });
});

export const uploadStatement = asyncHandler(async (req, res) => {
  const data = await service.uploadStatement({
    organization: org(req),
    user: req.user,
    file: req.file,
    bankCode: req.body?.bank ? String(req.body.bank) : undefined,
    mapping: req.body?.mapping,
    remember: req.body?.remember === undefined ? true : String(req.body.remember) !== 'false',
    access: access(req),
  });
  res.status(data.needsMapping || data.alreadyUploaded ? 200 : 201).json({ success: true, data });
});

export const listStatements = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.listStatements({ organization: org(req), page: req.query.page, limit: req.query.limit }) });
});

export const getStatement = asyncHandler(async (req, res) => {
  const show = ['all', 'to_review', 'sure', 'recorded', 'left_over'].includes(req.query.show) ? req.query.show : 'all';
  res.json({ success: true, data: await service.getStatement({ organization: org(req), id: req.params.id, show, access: access(req) }) });
});

export const confirmLine = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await service.confirmLine({
    organization: org(req),
    statementId: req.params.id,
    lineId: req.params.lineId,
    user: req.user,
    access: access(req),
    body: {
      paymentPlanId: body.paymentPlanId ? String(body.paymentPlanId) : undefined,
      saleId: body.saleId ? String(body.saleId) : undefined,
      allocation: body.allocation,
    },
  });
  res.json({ success: true, data });
});

export const confirmSure = asyncHandler(async (req, res) => {
  const data = await service.confirmAllSure({
    organization: org(req), statementId: req.params.id, user: req.user, access: access(req),
    count: req.body?.count, total: req.body?.total,
  });
  res.json({ success: true, data });
});

export const changeMatch = asyncHandler(async (req, res) => {
  const data = await service.changeMatch({
    organization: org(req), statementId: req.params.id, lineId: req.params.lineId, user: req.user, access: access(req),
    saleId: req.body?.saleId ? String(req.body.saleId) : undefined,
    paymentPlanId: req.body?.paymentPlanId ? String(req.body.paymentPlanId) : undefined,
  });
  res.json({ success: true, data });
});

export const notBuyer = asyncHandler(async (req, res) => {
  const data = await service.markNotBuyer({
    organization: org(req), statementId: req.params.id, lineId: req.params.lineId, user: req.user, access: access(req), note: req.body?.note,
  });
  res.json({ success: true, data });
});

export const reopenLine = asyncHandler(async (req, res) => {
  const data = await service.reopenLine({ organization: org(req), statementId: req.params.id, lineId: req.params.lineId, access: access(req) });
  res.json({ success: true, data });
});

export const searchBookings = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.searchBookings({ organization: org(req), access: access(req), q: req.query.q }) });
});
