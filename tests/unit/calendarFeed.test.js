// tests/unit/calendarFeed.test.js
// "Your PropVantage diary in your own calendar", end to end over HTTP with an
// in-memory database (never the live one):
//   make a link -> a calendar app reads it -> only this person's items, only
//   in projects they can open, no phone numbers or PAN -> settings switch kinds
//   off -> a new link stops the old one -> stopping the link -> a person who
//   left gets an empty calendar -> one-item "add to calendar" follows the same
//   access rules as the screens.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = 'calendar-test-secret';
process.env.FRONTEND_URL = 'https://app.example.test';
process.env.PUBLIC_API_BASE_URL = 'https://api.example.test';

const { default: calendarRoutes } = await import('../../routes/calendarRoutes.js');
const { errorHandler, notFound } = await import('../../middleware/errorMiddleware.js');
const { DEFAULT_ROLES } = await import('../../data/defaultRoles.js');
const { default: User } = await import('../../models/userModel.js');
const { default: Role } = await import('../../models/roleModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: ProjectAssignment } = await import('../../models/projectAssignmentModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Task } = await import('../../models/taskModel.js');
const { default: ConstructionMilestone } = await import('../../models/constructionMilestoneModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Unit } = await import('../../models/unitModel.js');
const { default: Installment } = await import('../../models/installmentModel.js');
const { default: CalendarFeed } = await import('../../models/calendarFeedModel.js');
const { forgetCached, hashToken } = await import('../../services/calendar/feedLinkService.js');

jest.setTimeout(120000);

const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;
const now = Date.now();
const at = (days, hourIst = 11) => {
  const d = new Date(now + days * DAY);
  const day = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return new Date(`${day}T${String(hourIst).padStart(2, '0')}:00:00+05:30`);
};

let mongod; let app;
const ids = {};
const tokenFor = (userId) => `Bearer ${jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET, { algorithm: 'HS256' })}`;
const feedPath = (httpsUrl) => new URL(httpsUrl).pathname;
const unfold = (t) => t.replace(/\r\n /g, '');

const rolePerms = (name) => DEFAULT_ROLES.find((r) => r.name === name).permissions;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await CalendarFeed.init();

  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/calendar', calendarRoutes);
  app.use(notFound);
  app.use(errorHandler);

  const org = oid();
  ids.org = org;
  const [p1, p2] = [oid(), oid()];
  Object.assign(ids, { p1, p2 });
  await Project.collection.insertMany([
    { _id: p1, organization: org, name: 'Skyline Towers' },
    { _id: p2, organization: org, name: 'Harbour View' },
  ]);

  const roles = {
    exec: { _id: oid(), organization: org, name: 'Sales Executive', slug: 'sales-executive', level: 5, permissions: rolePerms('Sales Executive') },
    finance: { _id: oid(), organization: org, name: 'Finance Manager', slug: 'finance-manager', level: 4, permissions: rolePerms('Finance Manager') },
    noCal: { _id: oid(), organization: org, name: 'Viewer', slug: 'viewer', level: 6, permissions: ['leads:view'] },
  };
  await Role.collection.insertMany(Object.values(roles));

  const mkUser = (firstName, role, extra = {}) => ({
    _id: oid(), organization: org, firstName, lastName: 'Test', email: `${firstName.toLowerCase()}@x.test`,
    role: role.name, roleRef: role._id, isActive: true, ...extra,
  });
  const asha = mkUser('Asha', roles.exec);
  const bala = mkUser('Bala', roles.exec);
  const fatima = mkUser('Fatima', roles.finance);
  const vik = mkUser('Vik', roles.noCal);
  Object.assign(ids, { asha: asha._id, bala: bala._id, fatima: fatima._id, vik: vik._id });
  await User.collection.insertMany([asha, bala, fatima, vik]);
  await ProjectAssignment.collection.insertMany([
    { organization: org, user: asha._id, project: p1 },
    { organization: org, user: bala._id, project: p1 },
    { organization: org, user: fatima._id, project: p1 },
  ]);

  const lead = (id, assignedTo, project, extra = {}) => ({
    _id: id, organization: org, project, assignedTo, firstName: 'Ravi', lastName: 'Kumar',
    phone: '9876543210', email: 'ravi@example.com', kyc: { pan: 'ABCDE1234F' }, status: 'Qualified',
    updatedAt: new Date(now - DAY), ...extra,
  });
  Object.assign(ids, { leadVisit: oid(), leadOtherProject: oid(), leadOfBala: oid(), leadBooked: oid(), leadCall: oid() });
  await Lead.collection.insertMany([
    lead(ids.leadVisit, asha._id, p1, { followUpSchedule: { nextFollowUpDate: at(1, 11), followUpType: 'site_visit', notes: 'Bring brochure; his number 98765 43210' } }),
    lead(ids.leadCall, asha._id, p1, { firstName: 'Meera', followUpSchedule: { nextFollowUpDate: at(2, 16), followUpType: 'call' } }),
    lead(ids.leadOtherProject, asha._id, p2, { firstName: 'Hidden', followUpSchedule: { nextFollowUpDate: at(1), followUpType: 'site_visit' } }),
    lead(ids.leadOfBala, bala._id, p1, { firstName: 'Other', followUpSchedule: { nextFollowUpDate: at(1), followUpType: 'site_visit' } }),
    lead(ids.leadBooked, asha._id, p1, { firstName: 'Done', status: 'Booked', followUpSchedule: { nextFollowUpDate: at(1), followUpType: 'call' } }),
  ]);

  Object.assign(ids, { taskOpen: oid(), taskDone: oid(), taskOfBala: oid() });
  await Task.collection.insertMany([
    { _id: ids.taskOpen, organization: org, title: 'Send cost sheet to Ravi', status: 'Open', priority: 'High', assignedTo: asha._id, createdBy: asha._id, dueDate: at(3, 17), updatedAt: new Date() },
    { _id: ids.taskDone, organization: org, title: 'Finished thing', status: 'Completed', assignedTo: asha._id, createdBy: asha._id, dueDate: at(3) },
    { _id: ids.taskOfBala, organization: org, title: 'Bala private task', status: 'Open', assignedTo: bala._id, createdBy: bala._id, dueDate: at(3) },
  ]);

  Object.assign(ids, { msMine: oid(), msOtherProject: oid() });
  await ConstructionMilestone.collection.insertMany([
    { _id: ids.msMine, organization: org, project: p1, name: 'Slab 5', status: 'In Progress', assignedTo: asha._id, plannedEndDate: at(5, 0), progress: { percentage: 40 } },
    { _id: ids.msOtherProject, organization: org, project: p2, name: 'Hidden slab', status: 'In Progress', assignedTo: asha._id, plannedEndDate: at(5, 0) },
  ]);

  const [u1, u2] = [oid(), oid()];
  await Unit.collection.insertMany([
    { _id: u1, organization: org, project: p1, unitNumber: 'A-1203' },
    { _id: u2, organization: org, project: p1, unitNumber: 'B-0402' },
  ]);
  Object.assign(ids, { saleAsha: oid(), saleBala: oid(), instMine: oid(), instPaid: oid(), instBala: oid() });
  await Sale.collection.insertMany([
    { _id: ids.saleAsha, organization: org, project: p1, unit: u1, lead: ids.leadVisit, salesPerson: asha._id, status: 'Booked' },
    { _id: ids.saleBala, organization: org, project: p1, unit: u2, lead: ids.leadOfBala, salesPerson: bala._id, status: 'Booked' },
  ]);
  await Installment.collection.insertMany([
    { _id: ids.instMine, organization: org, project: p1, sale: ids.saleAsha, customer: ids.leadVisit, installmentNumber: 3, description: 'On slab 5', currentDueDate: at(10, 0), status: 'pending', currentAmount: 2500000 },
    { _id: ids.instPaid, organization: org, project: p1, sale: ids.saleAsha, customer: ids.leadVisit, installmentNumber: 2, description: 'Paid one', currentDueDate: at(4, 0), status: 'paid' },
    { _id: ids.instBala, organization: org, project: p1, sale: ids.saleBala, customer: ids.leadOfBala, installmentNumber: 1, description: 'Bala buyer', currentDueDate: at(12, 0), status: 'due' },
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(() => forgetCached());

describe('private calendar link', () => {
  let link;

  it('starts with no link, and shows only the kinds the person may have', async () => {
    const res = await request(app).get('/api/calendar/settings').set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(200);
    expect(res.body.data.hasLink).toBe(false);
    const kinds = Object.fromEntries(res.body.data.kinds.map((k) => [k.key, k.available]));
    expect(kinds).toEqual({ siteVisits: true, followUps: true, tasks: true, milestones: true, payments: true });
    expect(res.body.data.canChoosePaymentScope).toBe(false);
  });

  it('refuses people without calendar:feed', async () => {
    const res = await request(app).get('/api/calendar/settings').set('Authorization', tokenFor(ids.vik));
    expect(res.status).toBe(403);
    const res2 = await request(app).post('/api/calendar/link').set('Authorization', tokenFor(ids.vik));
    expect(res2.status).toBe(403);
  });

  it('needs sign-in for everything except the link itself', async () => {
    expect((await request(app).get('/api/calendar/settings')).status).toBe(401);
    expect((await request(app).get('/api/calendar/items')).status).toBe(401);
  });

  it('makes a link with a long random secret, kept only as a hash and encrypted', async () => {
    const res = await request(app).post('/api/calendar/link').set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(201);
    link = res.body.data.link;
    expect(link.https).toMatch(/^https:\/\/api\.example\.test\/api\/calendar\/feed\/[A-Za-z0-9_-]{43}\.ics$/);
    expect(link.webcal.startsWith('webcal://api.example.test/')).toBe(true);
    const token = link.https.split('/').pop().replace('.ics', '');
    const raw = await CalendarFeed.collection.findOne({ user: ids.asha });
    expect(raw.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(raw)).not.toContain(token);
  });

  it('a calendar app gets only this person\'s items, in projects they can open', async () => {
    const res = await request(app).get(feedPath(link.https)).set('User-Agent', 'Google-Calendar-Importer');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/calendar/);
    const body = unfold(res.text);
    expect(body).toContain(`UID:lead-${ids.leadVisit}-next@prop-vantage.com`);
    expect(body).toContain(`UID:lead-${ids.leadCall}-next@prop-vantage.com`);
    expect(body).toContain(`UID:task-${ids.taskOpen}@prop-vantage.com`);
    expect(body).toContain(`UID:milestone-${ids.msMine}@prop-vantage.com`);
    expect(body).toContain(`UID:instalment-${ids.instMine}@prop-vantage.com`);
    // not mine / not my project / finished
    for (const id of [ids.leadOtherProject, ids.leadOfBala, ids.leadBooked, ids.taskDone, ids.taskOfBala, ids.msOtherProject, ids.instPaid, ids.instBala]) {
      expect(body).not.toContain(String(id));
    }
    expect(body).toContain('SUMMARY:Site visit: Ravi Kumar (Skyline Towers)');
    expect(body).toContain('SUMMARY:Follow-up call: Meera Kumar (Skyline Towers)');
    expect(body).toContain('DTSTART;TZID=Asia/Kolkata:');
    expect(body).toContain('T110000');
    expect(body).toContain('BEGIN:VTIMEZONE');
    expect(body).toContain(`https://app.example.test/leads/${ids.leadVisit}`);
    expect(body).toContain(`https://app.example.test/payments/plans/${ids.saleAsha}`);
    expect(body).toContain('Unit A-1203');
  });

  it('never carries phone numbers, email, PAN or amounts', async () => {
    const res = await request(app).get(feedPath(link.https));
    const body = unfold(res.text);
    expect(body).not.toMatch(/98765\s?43210/);
    expect(body).not.toContain('ravi@example.com');
    expect(body).not.toContain('ABCDE1234F');
    expect(body).not.toContain('2500000');
    expect(body).toContain('[number hidden]');
  });

  it('records each read, with the calendar app but no personal detail', async () => {
    await request(app).get(feedPath(link.https)).set('User-Agent', 'Google-Calendar-Importer');
    const s = await request(app).get('/api/calendar/settings').set('Authorization', tokenFor(ids.asha));
    expect(s.body.data.fetchCount).toBeGreaterThanOrEqual(1);
    expect(s.body.data.lastClient).toBe('Google Calendar');
    expect(s.body.data.recentFetches[0]).toMatchObject({ result: 'served', client: 'Google Calendar' });
  });

  it('settings switch kinds off, and the calendar follows', async () => {
    const put = await request(app).put('/api/calendar/settings').set('Authorization', tokenFor(ids.asha))
      .send({ include: { tasks: false, payments: false }, reminderMinutes: 60 });
    expect(put.status).toBe(200);
    const body = unfold((await request(app).get(feedPath(link.https))).text);
    expect(body).not.toContain(`task-${ids.taskOpen}`);
    expect(body).not.toContain(`instalment-${ids.instMine}`);
    expect(body).toContain(`lead-${ids.leadVisit}`);
    expect(body).toContain('TRIGGER:-PT60M');
    await request(app).put('/api/calendar/settings').set('Authorization', tokenFor(ids.asha))
      .send({ include: { tasks: true, payments: true }, reminderMinutes: 30 });
  });

  it('turns away settings it does not know', async () => {
    const bad = [
      { include: { secrets: true } },
      { include: { tasks: 'yes' } },
      { reminderMinutes: 7 },
      { paymentScope: 'everyone' },
      { user: 'someone-else' },
    ];
    for (const body of bad) {
      const res = await request(app).put('/api/calendar/settings').set('Authorization', tokenFor(ids.asha)).send(body);
      expect(res.status).toBe(400);
    }
  });

  it('only people who check payments may choose every booking in their projects', async () => {
    await request(app).put('/api/calendar/settings').set('Authorization', tokenFor(ids.asha)).send({ paymentScope: 'projects' });
    const mine = await request(app).get('/api/calendar/settings').set('Authorization', tokenFor(ids.asha));
    expect(mine.body.data.paymentScope).toBe('mine');

    await request(app).put('/api/calendar/settings').set('Authorization', tokenFor(ids.fatima)).send({ paymentScope: 'projects' });
    const items = await request(app).get('/api/calendar/items?days=30&kinds=payments').set('Authorization', tokenFor(ids.fatima));
    expect(items.status).toBe(200);
    const keys = items.body.data.items.map((i) => i.key);
    expect(keys).toEqual(expect.arrayContaining([`payment:${ids.instMine}`, `payment:${ids.instBala}`]));
    expect(keys).not.toContain(`payment:${ids.instPaid}`);
  });

  it('"Make a new link" stops the old one: the old link gets an empty calendar', async () => {
    const res = await request(app).post('/api/calendar/link').set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(201);
    const fresh = res.body.data.link;
    expect(fresh.https).not.toBe(link.https);

    const old = await request(app).get(feedPath(link.https));
    expect(old.status).toBe(200);
    expect(old.text).toContain('link no longer in use');
    expect(old.text).not.toContain('BEGIN:VEVENT');

    const now2 = await request(app).get(feedPath(fresh.https));
    expect(unfold(now2.text)).toContain(`lead-${ids.leadVisit}`);

    const s = await request(app).get('/api/calendar/settings').set('Authorization', tokenFor(ids.asha));
    expect(s.body.data.recentFetches.map((f) => f.result)).toContain('old_link');
    expect(s.body.data.retiredLinks[0].reason).toBe('replaced');
    link = fresh;
  });

  it('a made-up or badly formed link is not found', async () => {
    const made = crypto.randomBytes(32).toString('base64url');
    expect((await request(app).get(`/api/calendar/feed/${made}.ics`)).status).toBe(404);
    expect((await request(app).get('/api/calendar/feed/short.ics')).status).toBe(404);
    expect((await request(app).post(feedPath(link.https))).status).toBe(405);
  });

  it('someone who leaves gets an empty calendar, clearing their old events', async () => {
    await User.collection.updateOne({ _id: ids.asha }, { $set: { isActive: false } });
    const res = await request(app).get(feedPath(link.https));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('BEGIN:VEVENT');
    await User.collection.updateOne({ _id: ids.asha }, { $set: { isActive: true } });
  });

  it('stopping the link empties it too, and the screen shows no link', async () => {
    const del = await request(app).delete('/api/calendar/link').set('Authorization', tokenFor(ids.asha));
    expect(del.status).toBe(200);
    expect(del.body.data.hasLink).toBe(false);
    const res = await request(app).get(feedPath(link.https));
    expect(res.text).not.toContain('BEGIN:VEVENT');
  });
});

describe('my items as JSON (preview and the phone)', () => {
  it('can be limited to site visits and follow-ups', async () => {
    const res = await request(app).get('/api/calendar/items?kinds=siteVisits,followUps&days=30').set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(200);
    const items = res.body.data.items;
    expect(items.map((i) => i.key).sort()).toEqual([`lead:${ids.leadCall}`, `lead:${ids.leadVisit}`].sort());
    const visit = items.find((i) => i.key === `lead:${ids.leadVisit}`);
    expect(visit).toMatchObject({ kind: 'siteVisits', allDay: false, uid: `lead-${ids.leadVisit}-next@prop-vantage.com` });
    expect(visit.notes).toContain('Open in PropVantage:');
    expect(visit.notes).not.toMatch(/98765/);
  });

  it('refuses unknown kinds and silly windows', async () => {
    expect((await request(app).get('/api/calendar/items?kinds=secrets').set('Authorization', tokenFor(ids.asha))).status).toBe(400);
    expect((await request(app).get('/api/calendar/items?days=999').set('Authorization', tokenFor(ids.asha))).status).toBe(400);
  });
});

describe('add one item to a calendar', () => {
  it('a lead\'s site visit: Google and Outlook links in India time', async () => {
    const res = await request(app).get(`/api/calendar/event/lead/${ids.leadVisit}`).set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(200);
    expect(res.body.data.event.title).toBe('Site visit: Ravi Kumar (Skyline Towers)');
    const g = new URL(res.body.data.links.google);
    expect(g.searchParams.get('ctz')).toBe('Asia/Kolkata');
    expect(g.searchParams.get('dates')).toMatch(/T110000\/\d{8}T120000$/);
    expect(new URL(res.body.data.links.outlook).searchParams.get('startdt')).toMatch(/T11:00:00\+05:30$/);
  });

  it('as a file for any calendar', async () => {
    const res = await request(app).get(`/api/calendar/event/payment/${ids.instMine}/ics`).set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/calendar/);
    expect(res.headers['content-disposition']).toContain('attachment;');
    expect(unfold(res.text)).toContain(`UID:instalment-${ids.instMine}@prop-vantage.com`);
    expect(res.text).not.toContain('2500000');
  });

  it('a Sales Executive cannot add someone else\'s lead (same as opening it)', async () => {
    const res = await request(app).get(`/api/calendar/event/lead/${ids.leadOfBala}`).set('Authorization', tokenFor(ids.asha));
    expect(res.status).toBe(403);
  });

  it('nobody can add an item from a project they cannot open', async () => {
    expect((await request(app).get(`/api/calendar/event/lead/${ids.leadOtherProject}`).set('Authorization', tokenFor(ids.asha))).status).toBe(403);
    expect((await request(app).get(`/api/calendar/event/milestone/${ids.msOtherProject}`).set('Authorization', tokenFor(ids.asha))).status).toBe(403);
  });

  it('someone else\'s private task is not found', async () => {
    expect((await request(app).get(`/api/calendar/event/task/${ids.taskOfBala}`).set('Authorization', tokenFor(ids.asha))).status).toBe(404);
  });

  it('finished items have nothing to add', async () => {
    expect((await request(app).get(`/api/calendar/event/task/${ids.taskDone}`).set('Authorization', tokenFor(ids.asha))).status).toBe(409);
    expect((await request(app).get(`/api/calendar/event/payment/${ids.instPaid}`).set('Authorization', tokenFor(ids.asha))).status).toBe(409);
  });

  it('checks the item\'s own permission', async () => {
    // Vik may view leads but not tasks
    expect((await request(app).get(`/api/calendar/event/task/${ids.taskOpen}`).set('Authorization', tokenFor(ids.vik))).status).toBe(403);
  });

  it('unknown kinds and bad ids are not found', async () => {
    expect((await request(app).get(`/api/calendar/event/user/${ids.asha}`).set('Authorization', tokenFor(ids.asha))).status).toBe(404);
    expect((await request(app).get('/api/calendar/event/lead/not-an-id').set('Authorization', tokenFor(ids.asha))).status).toBe(404);
  });
});
