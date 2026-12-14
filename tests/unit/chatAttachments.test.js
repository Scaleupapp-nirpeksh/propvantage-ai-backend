// tests/unit/chatAttachments.test.js
// Chat photos and files, through the real chat routes against an in-memory
// database with storage faked: the chat upload route keeps a file with the
// conversation, sent and listed attachments carry a link that opens a private
// file (also for older messages that kept only the storage address), and a
// fresh link can be asked for. Every name here is made up.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

let counter = 0;
jest.unstable_mockModule('../../services/s3Service.js', () => ({
  uploadFileToS3: jest.fn(async (file, folder) => {
    const s3Key = `${folder}/${++counter}-${file.originalname}`;
    return { url: `https://bucket.s3.us-east-1.amazonaws.com/${s3Key}`, s3Key };
  }),
  deleteFileFromS3: jest.fn(async () => true),
  getPresignedDownloadUrl: jest.fn(async (s3Key) => `https://signed.example/${s3Key}?X-Amz-Signature=test`),
}));
// No real notifications or sockets.
jest.unstable_mockModule('../../services/chatService.js', () => ({
  getEntityParticipants: jest.fn(async () => []),
  getEntityDisplayLabel: jest.fn(async () => ''),
  notifyChatMessage: jest.fn(async () => {}),
  notifyChatMention: jest.fn(async () => {}),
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

const { default: File } = await import('../../models/fileModel.js');
const { default: Conversation } = await import('../../models/conversationModel.js');
const { default: Message } = await import('../../models/messageModel.js');
const { default: chatRoutes } = await import('../../routes/chatRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');

jest.setTimeout(120000);

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();
const A = { _id: oid(), organization: ORG, firstName: 'Asha', lastName: 'Test' };
const B = { _id: oid(), organization: ORG, firstName: 'Ravi', lastName: 'Test' };
const OUTSIDER = { _id: oid(), organization: ORG, firstName: 'Neha', lastName: 'Test' };
people.set('a', A);
people.set('b', B);
people.set('outsider', OUTSIDER);

const app = express();
app.use(express.json());
app.use('/api/chat', chatRoutes);
app.use(errorHandler);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let mongod;
let convo;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  convo = await Conversation.create({
    organization: ORG, type: 'direct', createdBy: A._id,
    participants: [{ user: A._id, role: 'member', isActive: true }, { user: B._id, role: 'member', isActive: true }],
  });
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const signed = (url) => /^https:\/\/signed\.example\/.+X-Amz-Signature=/.test(url);

test('a participant can upload a chat file; it is kept with the conversation', async () => {
  const res = await request(app).post(`/api/chat/conversations/${convo._id}/attachments`).set('x-test-user', 'a')
    .attach('file', PNG, { filename: 'site.png', contentType: 'image/png' });
  expect(res.status).toBe(201);
  const { attachment } = res.body.data;
  expect(attachment).toMatchObject({ fileName: 'site.png', mimeType: 'image/png', fileSize: PNG.length });
  expect(signed(attachment.url)).toBe(true);
  const kept = await File.findById(attachment.file).populate('category', 'name').lean();
  expect(kept.resourceType).toBe('Conversation');
  expect(String(kept.associatedResource)).toBe(String(convo._id));
  expect(kept.category.name).toBe('Chat files');
});

test('someone outside the conversation cannot upload to it', async () => {
  const res = await request(app).post(`/api/chat/conversations/${convo._id}/attachments`).set('x-test-user', 'outsider')
    .attach('file', PNG, { filename: 'x.png', contentType: 'image/png' });
  expect(res.status).toBe(403);
});

test('a sent attachment, and the message list, carry a link that opens it', async () => {
  const up = await request(app).post(`/api/chat/conversations/${convo._id}/attachments`).set('x-test-user', 'a')
    .attach('file', PNG, { filename: 'plan.png', contentType: 'image/png' });
  const sent = await request(app).post(`/api/chat/conversations/${convo._id}/messages`).set('x-test-user', 'a')
    .send({ attachments: [up.body.data.attachment] });
  expect(sent.status).toBe(201);
  expect(signed(sent.body.data.message.attachments[0].url)).toBe(true);

  // Stored with the plain storage address, never a signed link.
  const saved = await Message.findById(sent.body.data.message._id).lean();
  expect(saved.attachments[0].url).toMatch(/^https:\/\/bucket\.s3\./);

  const list = await request(app).get(`/api/chat/conversations/${convo._id}/messages`).set('x-test-user', 'b');
  expect(list.status).toBe(200);
  const withFile = list.body.data.messages.find((m) => m._id === sent.body.data.message._id);
  expect(signed(withFile.attachments[0].url)).toBe(true);
});

test('an older message that kept only the storage address still opens', async () => {
  const kept = await File.create({
    organization: ORG, uploadedBy: A._id, category: oid(), associatedResource: A._id, resourceType: 'User',
    originalName: 'old.pdf', mimeType: 'application/pdf', size: 10,
    url: 'https://bucket.s3.us-east-1.amazonaws.com/users/old.pdf', s3Key: 'users/old.pdf',
  });
  const old = await Message.create({
    organization: ORG, conversation: convo._id, sender: A._id, type: 'file', content: {},
    attachments: [{ fileName: 'old.pdf', url: kept.url }],
  });
  const list = await request(app).get(`/api/chat/conversations/${convo._id}/messages`).set('x-test-user', 'b');
  const msg = list.body.data.messages.find((m) => m._id === String(old._id));
  expect(msg.attachments[0].url).toBe('https://signed.example/users/old.pdf?X-Amz-Signature=test');

  const link = await request(app).get(`/api/chat/messages/${old._id}/attachments/0`).set('x-test-user', 'b');
  expect(link.status).toBe(200);
  expect(link.body).toMatchObject({ url: 'https://signed.example/users/old.pdf?X-Amz-Signature=test', fileName: 'old.pdf' });

  const outsider = await request(app).get(`/api/chat/messages/${old._id}/attachments/0`).set('x-test-user', 'outsider');
  expect(outsider.status).toBe(404);
});

test('an attachment naming a file from another company is refused', async () => {
  const foreign = await File.create({
    organization: oid(), uploadedBy: oid(), category: oid(), associatedResource: oid(), resourceType: 'User',
    originalName: 'secret.pdf', mimeType: 'application/pdf', size: 10, url: 'https://bucket/x', s3Key: 'x',
  });
  const res = await request(app).post(`/api/chat/conversations/${convo._id}/messages`).set('x-test-user', 'a')
    .send({ attachments: [{ file: String(foreign._id), fileName: 'secret.pdf' }] });
  expect(res.status).toBe(400);
});
