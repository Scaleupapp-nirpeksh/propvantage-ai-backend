// File: controllers/mobileHomeController.js
// Description: The phone app's home screen, for any role.

import asyncHandler from 'express-async-handler';
import Organization from '../models/organizationModel.js';
import { buildViewer } from '../services/mobileHome/access.js';
import { buildMobileHome } from '../services/mobileHome/index.js';

/**
 * @desc    Everything the phone's home shows: who the person is, what needs
 *          them now, up to three headline numbers, two tabs and the menu —
 *          all worked out from what their role is allowed to do.
 * @route   GET /api/mobile/home
 * @access  Private (any signed-in person; each part checks its own permission)
 */
export const getMobileHome = asyncHandler(async (req, res) => {
  const organization = await Organization.findById(req.user.organization).select('name type').lean();
  if (!organization) {
    res.status(404);
    throw new Error('We could not find your company. Please sign in again.');
  }

  const viewer = buildViewer({
    user: req.user,
    organization,
    accessibleProjectIds: req.accessibleProjectIds,
    hasFullProjectAccess: req.hasFullProjectAccess,
  });

  res.json({ success: true, data: await buildMobileHome(viewer) });
});
