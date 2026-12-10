// File: models/accountingConnectionModel.js
// One accounting-system connection per organization (NetSuite first; the same
// record shape serves any provider registered in services/accounting/providers).
//
// Secrets are stored AES-256-GCM encrypted (utils/encryption.js) and are
// excluded from queries by default; they are never returned by the API.

import mongoose from 'mongoose';

export const SYNC_FLOWS = ['customers', 'invoices', 'payments'];

/** Midnight at the start of today, India time, as a Date. */
export const startOfTodayIndia = (now = new Date()) => {
  const day = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  return new Date(`${day}T00:00:00+05:30`);
};

const flowSchema = new mongoose.Schema(
  { enabled: { type: Boolean, default: false } },
  { _id: false }
);

const accountingConnectionSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true, // one accounting system per organization
    },
    provider: { type: String, enum: ['netsuite'], required: true },

    // 'live' talks to the customer's real account. 'demo' talks to the built-in
    // practice system so the whole setup can be tried without a real account.
    mode: { type: String, enum: ['live', 'demo'], default: 'live' },

    // pending: certificate issued, waiting for the customer's admin to finish
    //          their side and paste the two ids back
    // setup:   connected, books not matched yet
    // paused:  ready, syncing switched off · active: syncing allowed
    // error:   the last connection test failed
    status: { type: String, enum: ['pending', 'setup', 'active', 'paused', 'error'], default: 'pending' },

    accountId: { type: String, required: true, trim: true },

    // Encrypted secrets. select:false so they only load when asked for.
    credentials: {
      type: new mongoose.Schema(
        {
          clientId: String,
          certificateId: String,
          privateKey: String, // generated here; never leaves PropVantage
        },
        { _id: false }
      ),
      select: false,
    },
    // Last 4 characters of the client id, so the screen can show which key is in use.
    credentialHint: { type: String, default: '' },

    // The public half of the key pair. Not a secret: the customer's admin
    // uploads it to their accounting system so it can recognise PropVantage.
    publicCertificate: { type: String, default: '' },
    certificateExpiresAt: { type: Date, default: null },

    // Answers from the "match your books" step. Shape is defined by the provider.
    mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    mappingCompletedAt: { type: Date, default: null },

    flows: {
      customers: { type: flowSchema, default: () => ({}) },
      invoices: { type: flowSchema, default: () => ({}) },
      payments: { type: flowSchema, default: () => ({}) },
    },

    // Records dated before this are never sent. Stops a first sync from pushing
    // years of history into the customer's books by accident.
    // Defaults to the start of today in India, so records made earlier on the
    // day of connecting are included.
    syncFrom: { type: Date, default: () => startOfTodayIndia() },
    autoSync: { type: Boolean, default: false },

    // ── From the accounting system into PropVantage ──
    inbound: {
      payments: { type: flowSchema, default: () => ({}) },
      // false: every payment found waits for a person to add it.
      // true: a payment is added by itself ONLY when the buyer and the payment
      //       plan are certain and nothing about it looks unusual.
      autoPost: { type: Boolean, default: false },
      // Time of the last complete look. The next look starts a day before it,
      // so a clock or time-zone difference can never make us miss a record.
      cursor: { type: Date, default: null },
      lastPullAt: Date,
      lastPullOk: Boolean,
      lastPullMessage: String,
    },

    // ── Health ──
    health: {
      lastSuccessAt: Date,          // last run in which every part worked
      consecutiveFailures: { type: Number, default: 0 },
      brokenNoticeSentAt: Date,     // so the owner is emailed once per breakage, not every run
    },
    lastReconciledAt: { type: Date, default: null },

    lastTestedAt: Date,
    lastTestOk: Boolean,
    lastTestMessage: String,

    // Simple lock so two sync runs never overlap for one organization.
    syncLockUntil: { type: Date, default: null },
    lastSync: {
      startedAt: Date,
      finishedAt: Date,
      trigger: { type: String, enum: ['manual', 'schedule', 'retry'] },
      sent: Number,
      failed: Number,
      skipped: Number,
      message: String,
    },

    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

const AccountingConnection = mongoose.model('AccountingConnection', accountingConnectionSchema);
export default AccountingConnection;
