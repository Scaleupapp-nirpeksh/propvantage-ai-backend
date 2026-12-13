// File: controllers/esignProviderController.js
// The company's own Aadhaar e-sign / e-stamp provider account (Leegality or
// Digio). Owner only (esign:manage_provider). Keys go in once and never come
// back out: the screen sees the last 4 characters and the private address
// the provider must call.

import asyncHandler from 'express-async-handler';
import { listProviders } from '../services/esign/providers/index.js';
import {
  connectProvider, testSavedConnection, regenerateCallback, saveProviderDefaults, disconnectProvider,
  listInbound, presentConnection, loadConnection, callbackUrlOf,
} from '../services/esign/esignProviderService.js';
import { replyError } from './esignController.js';

/** @route GET /api/esign/provider */
export const getProviderSetup = asyncHandler(async (req, res) => {
  const c = await loadConnection(req.user.organization, { secrets: true });
  res.json({
    success: true,
    data: {
      providers: listProviders(),
      connection: c ? presentConnection(c, { callbackUrl: callbackUrlOf(c) }) : null,
      notes: [
        'You bring your own Leegality or Digio account. PropVantage does not sell e-stamps or Aadhaar e-sign.',
        'Stamp duty is your decision: enter the state and value your legal team has worked out. PropVantage never works it out.',
        'These connections have not yet been tried with a real Leegality or Digio account. Try one document in the test system first.',
      ],
    },
  });
});

/** @route POST /api/esign/provider/connect   { provider, mode, credentials: { ... } } */
export const connect = asyncHandler(async (req, res) => {
  try {
    const { connection, callbackUrl, message } = await connectProvider({
      organization: req.user.organization,
      userId: req.user._id,
      providerId: req.body?.provider,
      mode: req.body?.mode,
      credentials: req.body?.credentials || {},
    });
    res.status(201).json({ success: true, message, data: presentConnection(connection, { callbackUrl }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/provider/test */
export const test = asyncHandler(async (req, res) => {
  try {
    const c = await testSavedConnection(req.user.organization);
    res.json({ success: true, message: c.lastTestMessage, data: presentConnection(c, { callbackUrl: callbackUrlOf(c) }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route PUT /api/esign/provider/settings   { signMethod, stampState, stampSeries, profileId } */
export const saveSettings = asyncHandler(async (req, res) => {
  try {
    await saveProviderDefaults(req.user.organization, req.body || {});
    const c = await loadConnection(req.user.organization, { secrets: true });
    res.json({ success: true, data: presentConnection(c, { callbackUrl: callbackUrlOf(c) }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/provider/new-address — the old address stops working */
export const newAddress = asyncHandler(async (req, res) => {
  try {
    const { connection, callbackUrl } = await regenerateCallback(req.user.organization);
    res.json({ success: true, message: 'New private address made. Paste it into your provider\'s dashboard; the old one no longer works.', data: presentConnection(connection, { callbackUrl }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route DELETE /api/esign/provider */
export const disconnect = asyncHandler(async (req, res) => {
  const removed = await disconnectProvider(req.user.organization);
  res.json({ success: true, message: removed ? 'Disconnected. Your keys were deleted from PropVantage.' : 'Nothing was connected.' });
});

/** @route GET /api/esign/provider/updates — every update the provider sent */
export const updates = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listInbound(req.user.organization, { limit: parseInt(req.query.limit, 10) || 50 }) });
});

export default { getProviderSetup, connect, test, saveSettings, newAddress, disconnect, updates };
