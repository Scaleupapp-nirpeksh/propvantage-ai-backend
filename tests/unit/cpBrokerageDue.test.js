// "Due to you" on a channel partner's home = brokerage earned on bookings that still
// stand and not yet paid. A booking that fell through is not due: the client is no longer
// at Booked, the developer cancelled the booking, or the brokerage is being taken back
// (a "to return" entry). The home's list of clients with brokerage due follows the same
// rule, so the number and the list agree. In-memory database; made-up data.
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const { default: Prospect } = await import('../../models/prospectModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: CommissionRecovery } = await import('../../models/commissionRecoveryModel.js');
const { brokerageTotals, clientsWithBrokerageDue } = await import('../../services/mobileHome/queries.js');

jest.setTimeout(60000);

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid(); const AGENT = oid();
const viewer = { organizationId: ORG, userId: AGENT, isCpAgent: false };
const START = new Date('2026-04-01T00:00:00Z');

let mongod;
const ids = {};
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const client = (name, extra) => {
    ids[name] = oid();
    return { _id: ids[name], organization: ORG, assignedAgent: AGENT, firstName: name, phone: '+919800000000', status: 'Booked', commissionAgreement: { type: 'flat', value: 100000, currency: 'INR' }, booking: { bookedAt: new Date('2026-06-01') }, ...extra };
  };
  const cancelledLead = oid(); const liveLead = oid();
  await Prospect.collection.insertMany([
    client('Open', { commission: { expectedAmount: 100000, status: 'pending', payments: [] } }),
    client('PartPaid', { commission: { expectedAmount: 100000, status: 'partially_paid', payments: [{ amount: 40000, receivedAt: new Date('2026-07-01') }] } }),
    client('OnLiveBooking', { pushedToLead: liveLead, commission: { expectedAmount: 50000, status: 'pending', payments: [] } }),
    // The developer cancelled this booking: nothing more is due.
    client('DevCancelled', { pushedToLead: cancelledLead, commission: { expectedAmount: 300000, status: 'pending', payments: [] } }),
    // Paid in part, then the booking fell through: the paid part is to be returned, the rest is not due.
    client('BeingRecovered', { commission: { expectedAmount: 200000, status: 'partially_paid', payments: [{ amount: 50000, receivedAt: new Date('2026-07-15') }] } }),
    // The client is no longer at Booked.
    client('NoLongerBooked', { status: 'Lost', commission: { expectedAmount: 70000, status: 'pending', payments: [] } }),
    client('WrittenOff', { commission: { expectedAmount: 90000, status: 'written_off', payments: [] } }),
    client('Paid', { commission: { expectedAmount: 80000, status: 'paid', payments: [{ amount: 80000, receivedAt: new Date('2026-05-01') }] } }),
  ]);
  await Sale.collection.insertMany([
    { organization: oid(), lead: cancelledLead, status: 'Cancelled', salePrice: 1 },
    { organization: oid(), lead: liveLead, status: 'Cancelled', salePrice: 1 }, // an earlier, cancelled sale…
    { organization: oid(), lead: liveLead, status: 'Booked', salePrice: 1 }, //    …and the booking that stands now
  ]);
  await CommissionRecovery.collection.insertOne({ organization: oid(), cpOrg: ORG, prospect: ids.BeingRecovered, sale: oid(), commissionRecord: oid(), channelPartner: oid(), amount: 50000, status: 'to_recover' });
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

describe('channel partner home · brokerage due to you', () => {
  test('only brokerage on bookings that still stand, minus what was paid', async () => {
    const totals = await brokerageTotals(viewer, { startOfYear: START });
    expect(totals.due).toBe(100000 + 60000 + 50000);
    expect(totals.dueClients).toBe(3);
    // Money received this year is unaffected by the rule.
    expect(totals.paidThisYear).toBe(40000 + 50000 + 80000);
  });

  test('the list of clients with brokerage due is the same set as the number', async () => {
    const rows = await clientsWithBrokerageDue(viewer, {});
    expect(rows.map((r) => r.firstName).sort()).toEqual(['OnLiveBooking', 'Open', 'PartPaid']);
  });
});
