// File: routes/mobileRoutes.js
// Description: Routes made for the phone apps. Sign-in for the apps lives with
//   the other sign-in routes (routes/authRoutes.js, /api/auth/mobile/*).
import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { getMobileHome } from '../controllers/mobileHomeController.js';

const router = express.Router();

router.use(protect);

// No permission gate on the route itself: the home is built from whatever the
// person's role allows, and a role that allows nothing gets an empty home.
router.get('/home', getMobileHome);

export default router;
