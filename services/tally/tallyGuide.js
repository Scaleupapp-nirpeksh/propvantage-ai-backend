// File: services/tally/tallyGuide.js
// The step-by-step guide shown on the Tally screen, on the website and the
// phone. Kept on the server so both always show the same words.

export const TALLY_GUIDE = Object.freeze({
  warning:
    'Take a backup of your Tally company before you import anything. If something looks wrong afterwards, you can restore it. ' +
    'Tally Prime: press Alt+Y (Data), then Backup. Tally ERP 9: Gateway of Tally, press Alt+F3, then Backup.',
  steps: [
    {
      title: 'Open the right company in Tally',
      detail: 'Tally imports into the company that is open, so open the company these entries belong to.',
    },
    {
      title: 'Check your ledger names once',
      detail:
        'The ledgers you typed under "Your Tally names" (sales, CGST, SGST, IGST, bank, cash, TDS, commission) must already be in Tally with exactly the same spelling. ' +
        'PropVantage creates buyer and channel partner ledgers for you, but not these.',
    },
    {
      title: 'Bring in buyers first',
      detail:
        'Tally Prime: Gateway of Tally, Import (Alt+O), Masters. Tally ERP 9: Gateway of Tally, Import of Data, Masters. ' +
        'File format: XML. In "File to import", give the full path of the buyers file, for example C:\\Users\\Accounts\\Downloads\\tally-buyers.xml. ' +
        'If Tally asks what to do when a ledger already exists, choose "Ignore Duplicates" to keep your own details, or "Modify with New Data" to take the PAN and address from PropVantage.',
    },
    {
      title: 'Then bring in the entries',
      detail:
        'Tally Prime: Import, Transactions. Tally ERP 9: Import of Data, Vouchers. File format: XML. Choose the entries file the same way.',
    },
    {
      title: 'Read what Tally says',
      detail:
        'Tally shows how many entries were created or changed, and how many had errors. Errors are also written to the file Tally.imp in the Tally folder. ' +
        'The usual cause is a ledger or voucher type name that does not match exactly.',
    },
    {
      title: 'Check a few things',
      detail:
        'Open the Day Book for these dates: the number of entries and the totals should match the Excel sheet. ' +
        'Open two or three buyer ledgers and the bank ledger and check the amounts and dates. ' +
        'If you use GST reports, look for entries Tally marks as incomplete.',
    },
    {
      title: 'If the import did not work',
      detail:
        'Restore your backup, fix the cause, and on this screen press "Send these again" on the file. Its entries then come again in the next file.',
    },
  ],
});

export default TALLY_GUIDE;
