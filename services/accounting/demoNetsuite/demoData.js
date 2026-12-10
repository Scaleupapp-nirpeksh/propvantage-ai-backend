// File: services/accounting/demoNetsuite/demoData.js
// The books of the practice NetSuite: a small, typical Indian real-estate
// developer. Read-only lists; records sent by the connector are stored in
// DemoNetsuiteRecord.

export const TABLES = {
  subsidiary: [
    { id: '1', name: 'Demo Developers Pvt Ltd', isinactive: 'F' },
    { id: '2', name: 'Demo Developers Pvt Ltd : Demo Homes LLP', isinactive: 'F' },
  ],
  account: [
    { id: '101', acctnumber: '1010', fullname: 'HDFC Bank - Collection A/c', accttype: 'Bank', isinactive: 'F' },
    { id: '102', acctnumber: '1020', fullname: 'ICICI Bank - RERA Escrow A/c', accttype: 'Bank', isinactive: 'F' },
    { id: '103', acctnumber: '1030', fullname: 'Cash in Hand', accttype: 'Bank', isinactive: 'F' },
    { id: '110', acctnumber: '1100', fullname: 'Accounts Receivable', accttype: 'AcctRec', isinactive: 'F' },
    { id: '120', acctnumber: '1200', fullname: 'Undeposited Funds', accttype: 'OthCurrAsset', isinactive: 'F' },
    { id: '210', acctnumber: '2100', fullname: 'GST Payable', accttype: 'OthCurrLiab', isinactive: 'F' },
    { id: '220', acctnumber: '2200', fullname: 'Advance from Customers', accttype: 'OthCurrLiab', isinactive: 'F' },
    { id: '410', acctnumber: '4100', fullname: 'Revenue - Sale of Flats', accttype: 'Income', isinactive: 'F' },
    { id: '420', acctnumber: '4200', fullname: 'Revenue - Other Charges', accttype: 'Income', isinactive: 'F' },
  ],
  // taxRate is what the practice tax engine adds, standing in for NetSuite's own.
  item: [
    { id: '501', itemid: 'FLAT-BASE', displayname: 'Flat Sale - Base Price', itemtype: 'Service', isinactive: 'F', taxRate: 5 },
    { id: '502', itemid: 'DEV-CHG', displayname: 'Development Charges', itemtype: 'Service', isinactive: 'F', taxRate: 18 },
    { id: '503', itemid: 'AMENITY', displayname: 'Amenity Charges', itemtype: 'Service', isinactive: 'F', taxRate: 18 },
    { id: '504', itemid: 'PARKING', displayname: 'Car Parking Charges', itemtype: 'Service', isinactive: 'F', taxRate: 18 },
    { id: '505', itemid: 'CLUB', displayname: 'Club Membership', itemtype: 'Service', isinactive: 'F', taxRate: 18 },
    { id: '506', itemid: 'MAINT', displayname: 'Maintenance Deposit', itemtype: 'OthCharge', isinactive: 'F', taxRate: 0 },
    { id: '507', itemid: 'LEGAL', displayname: 'Legal & Documentation Charges', itemtype: 'Service', isinactive: 'F', taxRate: 18 },
    { id: '508', itemid: 'OTHER', displayname: 'Other Charges', itemtype: 'OthCharge', isinactive: 'F', taxRate: 0 },
    { id: '509', itemid: 'GST', displayname: 'GST Charged (manual line)', itemtype: 'OthCharge', isinactive: 'F', taxRate: 0 },
    { id: '510', itemid: 'DISC', displayname: 'Discount Allowed', itemtype: 'Discount', isinactive: 'F', taxRate: 0 },
  ],
  classification: [
    { id: '11', name: 'Residential', isinactive: 'F' },
    { id: '12', name: 'Commercial', isinactive: 'F' },
  ],
  department: [
    { id: '21', name: 'Sales', isinactive: 'F' },
    { id: '22', name: 'CRM & Collections', isinactive: 'F' },
  ],
  location: [
    { id: '31', name: 'Mumbai', isinactive: 'F' },
    { id: '32', name: 'Pune', isinactive: 'F' },
  ],
};

export const RECORD_TYPES = ['customer', 'invoice', 'customerpayment'];
