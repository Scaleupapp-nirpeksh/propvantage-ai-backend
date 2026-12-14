// File: controllers/cpCopilotController.js
// Description: SP5 — POST /api/cp/copilot/message handler.

import asyncHandler from 'express-async-handler';
import { processCpCopilotMessage } from '../services/cpCopilotService.js';
import { incrementMeter } from '../services/ai/aiUsageMeterService.js';
import { sendServiceError } from '../utils/serviceErrors.js';

export const cpCopilotMessage = asyncHandler(async (req, res) => {
  const { message, conversationId } = req.body || {};
  if (!message || typeof message !== 'string' || !message.trim()) {
    res.status(400);
    throw new Error('Type a message for the assistant.');
  }
  let out;
  try {
    out = await processCpCopilotMessage(message, req.user, conversationId);
  } catch (err) {
    // The AI provider failing (or not set up) answers 503 in plain words;
    // anything else a plain 500. Never the vendor's message or a stack.
    return sendServiceError(res, err, {}, 'cpCopilot');
  }
  // Always increment the copilot counter — every message costs LLM time.
  await incrementMeter(req.user.organization, 'copilot', out.tokenUsage);
  res.json({ success: true, data: out });
});
