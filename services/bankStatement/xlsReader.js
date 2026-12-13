// File: services/bankStatement/xlsReader.js
// Reads the old Excel format (.xls, "BIFF8", also BIFF5) that most Indian net
// banking sites still offer, without any outside library. Only what a bank
// statement needs: the cells of each worksheet as text, numbers and dates.
//
// An .xls file is a "compound file" (a tiny file system: sectors, an
// allocation table and a directory) holding a stream called "Workbook" (or
// "Book" for Excel 95), which is a list of records: [type u16][length u16][data].

const CFB_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const END_OF_CHAIN = 0xfffffffe;
const LAST_REAL_SECTOR = 0xfffffffa;
const DAY_MS = 86400000;

export class XlsReadError extends Error {}

const unreadable = () => new XlsReadError('This Excel file could not be read. Open it in Excel, save it again (as .xlsx if you can) and upload that.');

export const isCompoundFile = (buf) => buf.length >= 8 && buf.subarray(0, 8).equals(CFB_SIGNATURE);

// ─── Compound file ─────────────────────────────────────────────────────────

/** Returns the bytes of the first stream whose name is in `names` (case ignored). */
export function readCompoundStream(buf, names = ['Workbook', 'Book']) {
  if (!isCompoundFile(buf) || buf.length < 512) throw unreadable();
  const sectorSize = 2 ** buf.readUInt16LE(0x1e);
  const miniSectorSize = 2 ** buf.readUInt16LE(0x20);
  if (![512, 4096].includes(sectorSize) || miniSectorSize !== 64) throw unreadable();
  const fatCount = buf.readUInt32LE(0x2c);
  const firstDirSector = buf.readUInt32LE(0x30);
  const miniCutoff = buf.readUInt32LE(0x38);
  const firstMiniFatSector = buf.readUInt32LE(0x3c);
  let difatSector = buf.readUInt32LE(0x44);

  const offsetOf = (sector) => (sector + 1) * sectorSize;
  const sectorBytes = (sector) => {
    const start = offsetOf(sector);
    if (start + sectorSize > buf.length) {
      // The last sector of a file is sometimes cut short; anything else is damage.
      if (start < buf.length) return Buffer.concat([buf.subarray(start), Buffer.alloc(start + sectorSize - buf.length)]);
      throw unreadable();
    }
    return buf.subarray(start, start + sectorSize);
  };

  // Where the allocation table lives: 109 places in the header, then a chain of extra sectors.
  const fatSectors = [];
  for (let i = 0; i < 109 && fatSectors.length < fatCount; i += 1) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s >= LAST_REAL_SECTOR) break;
    fatSectors.push(s);
  }
  const perDifat = sectorSize / 4 - 1;
  for (let guard = 0; difatSector < LAST_REAL_SECTOR && fatSectors.length < fatCount; guard += 1) {
    if (guard > 50000) throw unreadable();
    const bytes = sectorBytes(difatSector);
    for (let i = 0; i < perDifat && fatSectors.length < fatCount; i += 1) fatSectors.push(bytes.readUInt32LE(i * 4));
    difatSector = bytes.readUInt32LE(perDifat * 4);
  }

  const fat = [];
  for (const s of fatSectors) {
    const bytes = sectorBytes(s);
    for (let i = 0; i < sectorSize / 4; i += 1) fat.push(bytes.readUInt32LE(i * 4));
  }

  const chainOf = (start, table) => {
    const out = [];
    const seen = new Set();
    for (let s = start; s !== END_OF_CHAIN && s < LAST_REAL_SECTOR;) {
      if (seen.has(s) || s >= table.length) throw unreadable();
      seen.add(s);
      out.push(s);
      s = table[s];
    }
    return out;
  };
  const readChain = (start) => Buffer.concat(chainOf(start, fat).map(sectorBytes));

  const dir = readChain(firstDirSector);
  const entries = [];
  for (let off = 0; off + 128 <= dir.length; off += 128) {
    const nameLength = dir.readUInt16LE(off + 0x40);
    const type = dir[off + 0x42];
    if (type === 0) { entries.push(null); continue; }
    entries.push({
      name: dir.toString('utf16le', off, off + Math.max(0, Math.min(64, nameLength) - 2)),
      type,
      start: dir.readUInt32LE(off + 0x74),
      size: dir.readUInt32LE(off + 0x78),
    });
  }
  const root = entries[0];
  if (!root || root.type !== 5) throw unreadable();

  const wanted = names.map((n) => n.toLowerCase());
  let entry = null;
  for (const name of wanted) {
    entry = entries.find((e) => e && e.type === 2 && e.name.toLowerCase() === name);
    if (entry) break;
  }
  if (!entry) throw unreadable();

  if (entry.size < miniCutoff) {
    const miniStream = readChain(root.start);
    const miniFatBytes = firstMiniFatSector < LAST_REAL_SECTOR ? readChain(firstMiniFatSector) : Buffer.alloc(0);
    const miniFat = [];
    for (let i = 0; i + 4 <= miniFatBytes.length; i += 4) miniFat.push(miniFatBytes.readUInt32LE(i));
    const parts = chainOf(entry.start, miniFat).map((s) => {
      const start = s * miniSectorSize;
      if (start + miniSectorSize > miniStream.length) throw unreadable();
      return miniStream.subarray(start, start + miniSectorSize);
    });
    return Buffer.concat(parts).subarray(0, entry.size);
  }
  return readChain(entry.start).subarray(0, entry.size);
}

// ─── Workbook records ──────────────────────────────────────────────────────

const R = {
  BOF: 0x0809, EOF: 0x000a, CONTINUE: 0x003c, SST: 0x00fc, LABELSST: 0x00fd, LABEL: 0x0204, RSTRING: 0x00d6,
  NUMBER: 0x0203, RK: 0x027e, MULRK: 0x00bd, FORMULA: 0x0006, STRING: 0x0207, BOOLERR: 0x0205,
  XF: 0x00e0, FORMAT: 0x041e, DATEMODE: 0x0022, BOUNDSHEET: 0x0085, FILEPASS: 0x002f, CODEPAGE: 0x0042,
};

// Built-in number formats that show a date.
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58]);

const looksLikeDateFormat = (code) => {
  if (!code) return false;
  const bare = String(code).replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  return /[dy]/i.test(bare) || /(^|[^h:])m{3,}/i.test(bare);
};

/** Reads records, joining each one with the CONTINUE records that follow it. */
function* records(stream) {
  let pos = 0;
  while (pos + 4 <= stream.length) {
    const type = stream.readUInt16LE(pos);
    const length = stream.readUInt16LE(pos + 2);
    const start = pos;
    const data = stream.subarray(pos + 4, Math.min(stream.length, pos + 4 + length));
    pos += 4 + length;
    const continues = [];
    while (pos + 4 <= stream.length && stream.readUInt16LE(pos) === R.CONTINUE) {
      const l = stream.readUInt16LE(pos + 2);
      continues.push(stream.subarray(pos + 4, Math.min(stream.length, pos + 4 + l)));
      pos += 4 + l;
    }
    yield { type, data, continues, offset: start };
  }
}

/** Reads text that may run on into CONTINUE records (each of which restarts with an option byte). */
class SegmentReader {
  constructor(segments) { this.segments = segments.filter((s) => s.length > 0); this.i = 0; this.pos = 0; }
  get done() { return this.i >= this.segments.length; }
  advance() { while (!this.done && this.pos >= this.segments[this.i].length) { this.i += 1; this.pos = 0; } }
  u8() { this.advance(); if (this.done) throw unreadable(); const v = this.segments[this.i][this.pos]; this.pos += 1; return v; }
  u16() { return this.u8() | (this.u8() << 8); }
  u32() { return (this.u16() + this.u16() * 65536) >>> 0; }
  skip(n) { for (let k = 0; k < n; k += 1) this.u8(); }
  chars(count, highByte) {
    let out = '';
    let wide = highByte;
    let left = count;
    while (left > 0) {
      if (this.done) throw unreadable();
      const seg = this.segments[this.i];
      if (this.pos >= seg.length) {
        this.i += 1; this.pos = 0;
        if (this.done) throw unreadable();
        wide = (this.segments[this.i][this.pos] & 1) === 1; // a run that breaks restarts with its own option byte
        this.pos += 1;
        continue;
      }
      const size = wide ? 2 : 1;
      const n = Math.min(left, Math.floor((seg.length - this.pos) / size));
      if (n <= 0) { this.pos = seg.length; continue; }
      out += wide ? seg.toString('utf16le', this.pos, this.pos + n * 2) : seg.toString('latin1', this.pos, this.pos + n);
      this.pos += n * size;
      left -= n;
    }
    return out;
  }
  /** XLUnicodeRichExtendedString (the shared-string table) */
  richString() {
    const cch = this.u16();
    const flags = this.u8();
    const runs = flags & 0x08 ? this.u16() : 0;
    const ext = flags & 0x04 ? this.u32() : 0;
    const text = this.chars(cch, (flags & 1) === 1);
    this.skip(runs * 4 + ext);
    return text;
  }
}

/** XLUnicodeString inside one record (BIFF8) or a byte string (BIFF5). */
const unicodeString = (buf, pos, biff8, lengthBytes = 2) => {
  const cch = lengthBytes === 2 ? buf.readUInt16LE(pos) : buf[pos];
  let p = pos + lengthBytes;
  if (!biff8) return buf.toString('latin1', p, Math.min(buf.length, p + cch));
  const flags = buf[p]; p += 1;
  let runs = 0;
  if (flags & 0x08) { runs = buf.readUInt16LE(p); p += 2; }
  if (flags & 0x04) p += 4;
  void runs;
  return flags & 1 ? buf.toString('utf16le', p, Math.min(buf.length, p + cch * 2)) : buf.toString('latin1', p, Math.min(buf.length, p + cch));
};

const rkNumber = (raw) => {
  const v = raw | 0;
  let n;
  if (v & 2) n = v >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE((raw & 0xfffffffc) >>> 0, 4);
    n = b.readDoubleLE(0);
  }
  return v & 1 ? n / 100 : n;
};

/**
 * Read an .xls workbook.
 * @param {Buffer} buf  the whole file
 * @returns {{ sheets: { name: string, rows: any[][] }[] }}  cells are string | number | Date | boolean | null
 */
export function readXls(buf) {
  const stream = readCompoundStream(buf);
  let biff8 = true;
  let date1904 = false;
  const sst = [];
  const xfFormat = [];
  const formats = new Map();
  const sheetsByOffset = new Map();
  const sheets = [];
  let current = null;
  let pendingFormulaCell = null;

  const isDateXf = (ixfe) => {
    const fmt = xfFormat[ixfe];
    if (fmt === undefined) return false;
    return BUILTIN_DATE_FORMATS.has(fmt) || looksLikeDateFormat(formats.get(fmt));
  };
  const toDate = (serial) => new Date((date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + Math.round(serial * DAY_MS));
  const put = (row, col, value) => {
    if (!current || row > 65535 || col > 255) return;
    if (!current.rows[row]) current.rows[row] = [];
    current.rows[row][col] = value;
  };
  const putNumber = (row, col, ixfe, n) => put(row, col, Number.isFinite(n) && n >= 1 && isDateXf(ixfe) ? toDate(n) : n);

  for (const rec of records(stream)) {
    const d = rec.data;
    switch (rec.type) {
      case R.BOF: {
        const version = d.length >= 2 ? d.readUInt16LE(0) : 0x0600;
        const kind = d.length >= 4 ? d.readUInt16LE(2) : 0x0005;
        if (kind === 0x0005) biff8 = version >= 0x0600 || version === 0;
        if (kind === 0x0010) {
          const meta = sheetsByOffset.get(rec.offset) || { name: `Sheet${sheets.length + 1}`, hidden: false };
          current = { name: meta.name, hidden: meta.hidden, rows: [] };
          sheets.push(current);
        } else {
          current = null; // workbook globals, charts and macro sheets carry no cells we want
        }
        break;
      }
      case R.EOF: current = null; break;
      case R.FILEPASS:
        throw new XlsReadError('This file is protected with a password. Open it, save a copy without the password, and upload that.');
      case R.DATEMODE: date1904 = d.length >= 2 && d.readUInt16LE(0) === 1; break;
      case R.XF: if (d.length >= 4) xfFormat.push(d.readUInt16LE(2)); break;
      case R.FORMAT: if (d.length >= 3) formats.set(d.readUInt16LE(0), unicodeString(d, 2, biff8, biff8 ? 2 : 1)); break;
      case R.BOUNDSHEET: {
        if (d.length < 7) break;
        const offset = d.readUInt32LE(0);
        const hidden = (d[4] & 0x03) !== 0;
        const name = unicodeString(d, 6, biff8, 1);
        sheetsByOffset.set(offset, { name, hidden });
        break;
      }
      case R.SST: {
        const reader = new SegmentReader([d.subarray(8), ...rec.continues]);
        const unique = d.length >= 8 ? d.readUInt32LE(4) : 0;
        for (let i = 0; i < unique && !reader.done; i += 1) sst.push(reader.richString());
        break;
      }
      case R.LABELSST:
        if (d.length >= 10) put(d.readUInt16LE(0), d.readUInt16LE(2), sst[d.readUInt32LE(6)] ?? '');
        break;
      case R.LABEL:
      case R.RSTRING:
        if (d.length >= 8) put(d.readUInt16LE(0), d.readUInt16LE(2), unicodeString(Buffer.concat([d, ...rec.continues]), 6, biff8));
        break;
      case R.NUMBER:
        if (d.length >= 14) putNumber(d.readUInt16LE(0), d.readUInt16LE(2), d.readUInt16LE(4), d.readDoubleLE(6));
        break;
      case R.RK:
        if (d.length >= 10) putNumber(d.readUInt16LE(0), d.readUInt16LE(2), d.readUInt16LE(4), rkNumber(d.readUInt32LE(6)));
        break;
      case R.MULRK: {
        if (d.length < 6) break;
        const row = d.readUInt16LE(0);
        let col = d.readUInt16LE(2);
        for (let p = 4; p + 6 <= d.length - 2; p += 6, col += 1) putNumber(row, col, d.readUInt16LE(p), rkNumber(d.readUInt32LE(p + 2)));
        break;
      }
      case R.FORMULA: {
        if (d.length < 14) break;
        const row = d.readUInt16LE(0); const col = d.readUInt16LE(2); const ixfe = d.readUInt16LE(4);
        if (d.readUInt16LE(12) === 0xffff) {
          const kind = d[6];
          if (kind === 0) pendingFormulaCell = { row, col };      // the text follows in a STRING record
          else if (kind === 1) put(row, col, d[8] === 1);
          else put(row, col, null);
        } else putNumber(row, col, ixfe, d.readDoubleLE(6));
        break;
      }
      case R.STRING:
        if (pendingFormulaCell && d.length >= 2) {
          const all = Buffer.concat([d, ...rec.continues]);
          put(pendingFormulaCell.row, pendingFormulaCell.col, unicodeString(all, 0, biff8));
        }
        pendingFormulaCell = null;
        break;
      case R.BOOLERR:
        if (d.length >= 8) put(d.readUInt16LE(0), d.readUInt16LE(2), d[7] ? null : d[6] === 1);
        break;
      default: break;
    }
  }

  return {
    sheets: sheets.filter((s) => !s.hidden || sheets.length === 1).map((s) => ({
      name: s.name,
      rows: Array.from({ length: s.rows.length }, (_, r) => {
        const row = s.rows[r] || [];
        return Array.from({ length: row.length }, (__, c) => (row[c] === undefined ? null : row[c]));
      }),
    })),
  };
}
