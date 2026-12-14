// "Days to booking" in the channel partner analytics (agent and developer performance)
// never goes negative. A client added after their booking (imported or back-dated later)
// has no meaningful figure, and neither does a booking with no booking date: both are
// left out of the average instead of pulling it below zero. In-memory database; made-up data.
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const { default: Prospect } = await import('../../models/prospectModel.js');
const { getAgentPerformance, getDeveloperPerformance } = await import('../../services/analytics/cpAnalyticsService.js');

jest.setTimeout(60000);

const oid = () => new mongoose.Types.ObjectId();
const day = (s) => new Date(`${s}T10:00:00Z`);

let mongod;
beforeAll(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

async function seed() {
  const org = oid(); const agent = oid(); const dev = oid();
  await mongoose.connection.collection('externaldevelopers').insertOne({ _id: dev, organization: org, name: 'Made-up Builders' });
  const base = { organization: org, assignedAgent: agent, firstName: 'Test', phone: '+919800000000', developerContext: { type: 'external', externalDeveloper: dev } };
  await Prospect.collection.insertMany([
    // Booked 10 days after being added.
    { ...base, status: 'Booked', createdAt: day('2026-01-01'), booking: { bookedAt: day('2026-01-11') } },
    // Booked 20 days after being added.
    { ...base, status: 'Booked', createdAt: day('2026-02-01'), booking: { bookedAt: day('2026-02-21') } },
    // Added to the system 30 days AFTER the booking (entered later) — no meaningful figure.
    { ...base, status: 'Booked', createdAt: day('2026-03-31'), booking: { bookedAt: day('2026-03-01') } },
    // Booked, but no booking date recorded.
    { ...base, status: 'Booked', createdAt: day('2026-04-01'), booking: {} },
    // Still open.
    { ...base, status: 'Qualified', createdAt: day('2026-04-02') },
  ]);
  return { org, agent };
}

describe('channel partner analytics · days to booking', () => {
  test('agent performance: the average uses only bookings with a real, forward time span', async () => {
    const { org, agent } = await seed();
    const { agents } = await getAgentPerformance(org, {}, { _id: oid() });
    const row = agents.find((a) => String(a.userId) === String(agent));
    expect(row.prospectsBooked).toBe(4); // every booking still counts as a booking
    expect(row.avgTimeToBookingDays).toBe(15); // (10 + 20) / 2 — never negative, never pulled down by blanks
  });

  test('developer performance: same rule', async () => {
    const { org } = await seed();
    const { developers } = await getDeveloperPerformance(org, {}, { _id: oid() });
    expect(developers).toHaveLength(1);
    expect(developers[0].avgTimeToBookingDays).toBe(15);
    expect(developers[0].avgTimeToBookingDays).toBeGreaterThanOrEqual(0);
  });

  test('when every booking was entered after the fact, the average is 0 — not negative', async () => {
    const org = oid(); const agent = oid();
    await Prospect.collection.insertOne({ organization: org, assignedAgent: agent, firstName: 'Test', phone: '+919800000001', status: 'Booked', createdAt: day('2026-05-20'), booking: { bookedAt: day('2026-05-01') }, developerContext: { type: 'external', externalDeveloper: oid() } });
    const { agents } = await getAgentPerformance(org, {}, { _id: oid() });
    expect(agents[0].avgTimeToBookingDays).toBe(0);
  });
});
