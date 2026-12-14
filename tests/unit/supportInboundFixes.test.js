// tests/unit/supportInboundFixes.test.js
// Support inbound email, through the same body parsers and XSS filter as
// server.js and the real support routes, against an in-memory database with
// storage, email and notifications faked:
//  - a portal email with only an HTML body keeps its line breaks, so the
//    buyer's name and message are read (the XSS filter escapes every "<")
//  - an email's attachments are kept with its ticket and open through a link
// Every name, number and address here is made up.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { createRequire } from 'module';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const require = createRequire(import.meta.url);
const xss = require('xss-clean');

let counter = 0;
jest.unstable_mockModule('../../services/s3Service.js', () => ({
  uploadFileToS3: jest.fn(async (file, folder) => {
    const s3Key = `${folder}/${++counter}-${file.originalname}`;
    return { url: `https://bucket.s3.us-east-1.amazonaws.com/${s3Key}`, s3Key };
  }),
  deleteFileFromS3: jest.fn(async () => true),
  getPresignedDownloadUrl: jest.fn(async (s3Key) => `https://signed.example/${s3Key}?X-Amz-Signature=test`),
}));
const sendEmail = jest.fn(async () => ({ messageId: 'test' }));
jest.unstable_mockModule('../../utils/emailService.js', () => ({ sendEmail, default: { sendEmail } }));
jest.unstable_mockModule('../../services/notificationService.js', () => ({ createNotification: jest.fn(async () => ({})) }));
const leadEmails = [];
jest.unstable_mockModule('../../services/leadcapture/emailIntake.js', () => ({
  handleLeadCaptureEmail: jest.fn(async (msg) => { leadEmails.push(msg); return { status: 'added' }; }),
}));

const people = new Map();
const actualAuth = await import('../../middleware/authMiddleware.js');
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => ({
  ...actualAuth,
  protect: (req, res, next) => {
    const u = people.get(req.headers['x-test-user']);
    if (!u) { res.status(401); return next(new Error('Please sign in to continue.')); }
    req.user = u;
    req.isOwner = true;
    req.userPermissions = [];
    return next();
  },
}));

const { default: SupportInbox } = await import('../../models/supportInboxModel.js');
const { default: SupportTicket } = await import('../../models/supportTicketModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: File } = await import('../../models/fileModel.js');
const { default: supportRoutes } = await import('../../routes/supportRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');
const { parsePortalEmail } = await import('../../services/leadcapture/parsers/portalEmail.js');
const { emailAddressFor, newToken } = await import('../../services/leadcapture/tokens.js');
const { restoreEscapedHtml, readableInbound } = await import('../../services/support/inboundContent.js');

jest.setTimeout(120000);

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();
const STAFF = { _id: oid(), organization: ORG, firstName: 'Asha', lastName: 'Test' };
people.set('staff', STAFF);

// The same order as server.js: body parsers, then the XSS filter, then routes.
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(xss());
app.use('/api/support', supportRoutes);
app.use(errorHandler);

const PORTAL_HTML = '<html><body><table>'
  + '<tr><td>Name</td><td>Asha Rao</td></tr>'
  + '<tr><td>Mobile</td><td>9876543210</td></tr>'
  + '<tr><td>Email</td><td>asha.rao@example.com</td></tr>'
  + '<tr><td>Message</td><td>Looking for a 2 BHK near the station</td></tr>'
  + '</table><p>Regards,<br>Team</p></body></html>';

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await SupportInbox.create({ organization: ORG, address: 'help@helpdesk.example.com', active: true });
  await User.collection.insertOne({ _id: STAFF._id, organization: ORG, firstName: 'Asha', lastName: 'Test', email: 'staff@example.com', isActive: true });
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

describe('HTML-only portal emails', () => {
  test('restoring the filtered markup only happens when it was escaped', () => {
    expect(restoreEscapedHtml('&lt;p>Hi&lt;/p>')).toBe('<p>Hi</p>');
    expect(restoreEscapedHtml('<p>1 &lt; 2</p>')).toBe('<p>1 &lt; 2</p>');
    expect(readableInbound({ text: 'kept', html: '&lt;p>x&lt;/p>' }).text).toBe('kept');
  });

  test('the buyer name and message survive the XSS filter', async () => {
    const token = newToken();
    const res = await request(app).post('/api/support/inbound/test').send({
      to: emailAddressFor(token), from: 'alerts@99acres.com', subject: 'New enquiry', html: PORTAL_HTML,
    });
    expect(res.status).toBe(200);
    expect(res.body.leadSource).toBe('added');
    const msg = leadEmails.at(-1);
    expect(msg.text.split('\n').length).toBeGreaterThan(3);
    const parsed = parsePortalEmail(msg);
    expect(parsed.fields).toMatchObject({
      name: 'Asha Rao',
      phone: '9876543210',
      email: 'asha.rao@example.com',
      message: 'Looking for a 2 BHK near the station',
    });
  });

  test('a support ticket from an HTML-only email has a readable body with lines', async () => {
    const res = await request(app).post('/api/support/inbound/test').send({
      to: 'help@helpdesk.example.com', from: 'buyer@example.com', subject: 'Possession date', messageId: 'html-only-1@example.com',
      html: '<div>Hello,</div><div>When is possession?</div><p>Thanks<br>Ravi</p>',
    });
    expect(res.body.created).toBe(true);
    const ticket = await SupportTicket.findOne({ originalMessageId: 'html-only-1@example.com' }).lean();
    expect(ticket.messages[0].body).toBe('Hello,\nWhen is possession?\nThanks\nRavi');
    // The stored HTML stays as the filter left it (it is never shown as markup).
    expect(ticket.messages[0].html).not.toMatch(/<div>/);
  });
});

describe('ticket attachments', () => {
  test('files that came with an email are kept with its ticket and open through a link', async () => {
    const res = await request(app).post('/api/support/inbound/test').send({
      to: 'help@helpdesk.example.com', from: 'buyer@example.com', subject: 'Payment receipt', text: 'Receipt attached.',
      messageId: 'with-file-1@example.com',
      attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 test').toString('base64') }],
    });
    expect(res.body.created).toBe(true);
    const ticket = await SupportTicket.findOne({ originalMessageId: 'with-file-1@example.com' }).lean();
    const [att] = ticket.messages[0].attachments;
    expect(att).toMatchObject({ fileName: 'receipt.pdf', mimeType: 'application/pdf' });
    const kept = await File.findById(att.file).populate('category', 'name').lean();
    expect(kept.resourceType).toBe('SupportTicket');
    expect(String(kept.associatedResource)).toBe(String(ticket._id));
    expect(kept.category.name).toBe('Support attachments');

    const detail = await request(app).get(`/api/support/${ticket._id}`).set('x-test-user', 'staff');
    expect(detail.status).toBe(200);
    expect(detail.body.data.messages[0].attachments[0].url).toMatch(/^https:\/\/signed\.example\/support\/.+receipt\.pdf\?X-Amz-Signature=/);

    const link = await request(app).get(`/api/support/${ticket._id}/attachments/${att.file}`).set('x-test-user', 'staff');
    expect(link.status).toBe(200);
    expect(link.body).toMatchObject({ fileName: 'receipt.pdf' });
    expect(link.body.url).toMatch(/^https:\/\/signed\.example\//);

    const missing = await request(app).get(`/api/support/${ticket._id}/attachments/${oid()}`).set('x-test-user', 'staff');
    expect(missing.status).toBe(404);
  });

  test('a reply on a ticket keeps its attachments too', async () => {
    const ticket = await SupportTicket.findOne({ originalMessageId: 'with-file-1@example.com' }).lean();
    const res = await request(app).post('/api/support/inbound/test').send({
      to: 'help@helpdesk.example.com', from: 'buyer@example.com', subject: `Re: [${ticket.displayId}] Payment receipt`,
      text: 'Second copy.', messageId: 'with-file-2@example.com',
      attachments: [{ filename: 'receipt-2.png', contentType: 'image/png', content: Buffer.from([1, 2, 3]).toString('base64') }],
    });
    expect(res.body.threaded).toBe(true);
    const after = await SupportTicket.findById(ticket._id).lean();
    expect(after.messages.at(-1).attachments).toEqual([expect.objectContaining({ fileName: 'receipt-2.png' })]);
  });
});
