// File: services/bankStatement/banks.js
// The banks whose current-account statements PropVantage knows by sight, and
// the words their column headings use. The headings below are what each bank's
// net banking download (Excel / CSV) carries for a current account, as best
// known; any heading not listed can still be read through "tell us which
// column is which", which is then remembered for the company and bank.

export const BANKS = [
  {
    code: 'hdfc',
    name: 'HDFC Bank',
    ifsc: 'HDFC',
    names: [/\bHDFC\s*BANK\b/i],
    layouts: [
      // Excel download
      ['date', 'narration', 'chq ref no', 'value dt', 'withdrawal amt', 'deposit amt', 'closing balance'],
      // "Delimited" (CSV) download
      ['date', 'narration', 'value dat', 'debit amount', 'credit amount', 'chq ref number', 'closing balance'],
    ],
    dateHint: 'dd/mm/yy',
  },
  {
    code: 'icici',
    name: 'ICICI Bank',
    ifsc: 'ICIC',
    names: [/\bICICI\s*BANK\b/i],
    layouts: [
      ['s no', 'value date', 'transaction date', 'cheque number', 'transaction remarks', 'withdrawal amount', 'deposit amount', 'balance'],
      ['tran id', 'value date', 'transaction date', 'transaction posted date', 'cheque no ref no', 'transaction remarks', 'withdrawal amt', 'deposit amt', 'balance'],
      ['no', 'transaction id', 'value date', 'txn posted date', 'chequeno', 'description', 'cr/dr', 'transaction amount', 'available balance'],
    ],
    dateHint: 'dd/mm/yyyy',
  },
  {
    code: 'sbi',
    name: 'State Bank of India',
    ifsc: 'SBIN',
    names: [/\bSTATE\s*BANK\s*OF\s*INDIA\b/i, /\bSBI\b/],
    layouts: [
      ['txn date', 'value date', 'description', 'ref no cheque no', 'debit', 'credit', 'balance'],
      ['date', 'details', 'ref no cheque no', 'debit', 'credit', 'balance'],
    ],
    dateHint: 'd mmm yyyy',
  },
  {
    code: 'axis',
    name: 'Axis Bank',
    ifsc: 'UTIB',
    names: [/\bAXIS\s*BANK\b/i],
    layouts: [
      ['tran date', 'chqno', 'particulars', 'dr', 'cr', 'bal', 'sol'],
      ['srl no', 'tran date', 'chqno', 'particulars', 'dr', 'cr', 'bal', 'sol'],
      ['transaction date', 'value date', 'cheque number', 'transaction particulars', 'amount', 'dr/cr', 'balance', 'branch name'],
    ],
    dateHint: 'dd-mm-yyyy',
  },
  {
    code: 'kotak',
    name: 'Kotak Mahindra Bank',
    ifsc: 'KKBK',
    names: [/\bKOTAK\b/i],
    layouts: [
      ['sl no', 'date', 'description', 'chq ref number', 'amount', 'dr/cr', 'balance', 'dr/cr'],
      ['sl no', 'transaction date', 'value date', 'description', 'chq ref no', 'withdrawal', 'deposit', 'balance'],
    ],
    dateHint: 'dd-mm-yyyy',
  },
  {
    code: 'yes',
    name: 'Yes Bank',
    ifsc: 'YESB',
    names: [/\bYES\s*BANK\b/i],
    layouts: [
      ['transaction date', 'value date', 'cheque no reference no', 'description', 'withdrawals', 'deposits', 'running balance'],
    ],
    dateHint: 'dd/mm/yyyy',
  },
  {
    code: 'idfc',
    name: 'IDFC First Bank',
    ifsc: 'IDFB',
    names: [/\bIDFC\s*FIRST\b/i, /\bIDFC\b/i],
    layouts: [
      ['transaction date', 'value date', 'particulars', 'cheque no', 'debit', 'credit', 'balance'],
    ],
    dateHint: 'dd-mmm-yyyy',
  },
];

export const OTHER_BANK = { code: 'other', name: 'Another bank' };

export const bankByCode = (code) => BANKS.find((b) => b.code === code) || (code === 'other' ? OTHER_BANK : null);

export const bankList = () => [...BANKS.map(({ code, name }) => ({ code, name })), { ...OTHER_BANK }];

/** Bank whose IFSC prefix (first 4 letters) this is. */
export const bankByIfsc = (ifsc) => BANKS.find((b) => String(ifsc || '').toUpperCase().startsWith(b.ifsc)) || null;
