// tests/unit/helpers/makeXls.js
// Writes a small, genuine old-format Excel file (.xls: a compound file holding
// a BIFF8 "Workbook" stream) so the bank-statement reader can be tested
// against the real thing without any outside library or real bank data.
//
// Cells: strings (shared-string table), whole numbers (RK), other numbers
// (NUMBER), Dates (NUMBER with a date format), null (left empty).

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const f64 = (n) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const rec = (type, data) => Buffer.concat([u16(type), u16(data.length), data]);

const excelSerial = (d) => (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(1899, 11, 30)) / 86400000;

/** The shared-string table, split into CONTINUE records of at most `max` bytes (as Excel does at 8224). */
function sstRecords(strings, max) {
  const chunks = [];
  let cur = [u32(strings.length), u32(strings.length)];
  let curLen = 8;
  const flush = () => { chunks.push(Buffer.concat(cur)); cur = []; curLen = 0; };
  for (const s of strings) {
    const wide = /[^\u0000-ÿ]/.test(s);
    const header = Buffer.concat([u16(s.length), Buffer.from([wide ? 1 : 0])]);
    if (curLen + header.length + (wide ? 2 : 1) > max) flush();
    cur.push(header); curLen += header.length;
    let i = 0;
    while (i < s.length) {
      const size = wide ? 2 : 1;
      const room = Math.floor((max - curLen) / size);
      if (room <= 0) { flush(); cur.push(Buffer.from([wide ? 1 : 0])); curLen = 1; continue; }
      const part = s.slice(i, i + room);
      const bytes = wide ? Buffer.from(part, 'utf16le') : Buffer.from(part, 'latin1');
      cur.push(bytes); curLen += bytes.length; i += part.length;
    }
  }
  if (curLen) flush();
  return Buffer.concat(chunks.map((c, n) => rec(n === 0 ? 0x00fc : 0x003c, c)));
}

/** A BIFF8 workbook stream. */
export function biffWorkbook(sheets, { sstChunk = 8224 } = {}) {
  const strings = [];
  const sIndex = new Map();
  const sid = (s) => { if (!sIndex.has(s)) { sIndex.set(s, strings.length); strings.push(s); } return sIndex.get(s); };

  const sheetStreams = sheets.map(({ rows }) => {
    const parts = [rec(0x0809, Buffer.concat([u16(0x0600), u16(0x0010), u16(0x0dbb), u16(0x07cc), u32(0), u32(6)]))];
    rows.forEach((row, r) => (row || []).forEach((v, c) => {
      if (v === null || v === undefined || v === '') return;
      const at = Buffer.concat([u16(r), u16(c)]);
      if (v instanceof Date) parts.push(rec(0x0203, Buffer.concat([at, u16(1), f64(excelSerial(v))])));
      else if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 2 ** 29) parts.push(rec(0x027e, Buffer.concat([at, u16(0), u32(((v << 2) | 2) >>> 0)])));
      else if (typeof v === 'number') parts.push(rec(0x0203, Buffer.concat([at, u16(0), f64(v)])));
      else parts.push(rec(0x00fd, Buffer.concat([at, u16(0), u32(sid(String(v)))])));
    }));
    parts.push(rec(0x000a, Buffer.alloc(0)));
    return Buffer.concat(parts);
  });

  const xf = (fmt) => rec(0x00e0, Buffer.concat([u16(0), u16(fmt), Buffer.alloc(16)]));
  const boundsheet = (name, pos) => rec(0x0085, Buffer.concat([u32(pos), Buffer.from([0, 0]), Buffer.from([name.length, 0]), Buffer.from(name, 'latin1')]));
  const head = [
    rec(0x0809, Buffer.concat([u16(0x0600), u16(0x0005), u16(0x0dbb), u16(0x07cc), u32(0), u32(6)])),
    rec(0x0042, u16(1200)),
    rec(0x0022, u16(0)),
    xf(0), xf(14),
  ];
  const sst = sstRecords(strings, sstChunk);
  const eof = rec(0x000a, Buffer.alloc(0));
  const headLen = head.reduce((n, b) => n + b.length, 0);
  const bsLen = sheets.reduce((n, s) => n + boundsheet(s.name, 0).length, 0);
  let pos = headLen + bsLen + sst.length + eof.length;
  const bs = sheets.map((s, i) => { const b = boundsheet(s.name, pos); pos += sheetStreams[i].length; return b; });
  return Buffer.concat([...head, ...bs, sst, eof, ...sheetStreams]);
}

/** Wrap a stream in a compound file (512-byte sectors; small streams go in the mini stream). */
export function compoundFile(stream, streamName = 'Workbook') {
  const SECTOR = 512;
  const FREE = 0xffffffff; const END = 0xfffffffe; const FATSECT = 0xfffffffd;
  const mini = stream.length < 4096;
  const pad = (b, n) => Buffer.concat([b, Buffer.alloc((n - (b.length % n)) % n)]);

  const payload = mini ? pad(stream, 64) : pad(stream, SECTOR);
  const payloadSectors = Math.ceil(payload.length / SECTOR);
  const containerBytes = mini ? pad(payload, SECTOR) : payload;
  const miniFatEntries = mini ? payload.length / 64 : 0;
  const miniFatSectors = mini ? Math.ceil((miniFatEntries * 4) / SECTOR) : 0;

  let fatSectors = 1;
  for (;;) {
    const total = fatSectors + 1 + miniFatSectors + Math.ceil(containerBytes.length / SECTOR);
    if (total <= fatSectors * 128) break;
    fatSectors += 1;
  }
  const dirSector = fatSectors;
  const miniFatStart = dirSector + 1;
  const dataStart = miniFatStart + miniFatSectors;
  const dataSectors = Math.ceil(containerBytes.length / SECTOR);
  void payloadSectors;

  const fat = new Array(fatSectors * 128).fill(FREE);
  for (let i = 0; i < fatSectors; i += 1) fat[i] = FATSECT;
  fat[dirSector] = END;
  for (let i = 0; i < miniFatSectors; i += 1) fat[miniFatStart + i] = i === miniFatSectors - 1 ? END : miniFatStart + i + 1;
  for (let i = 0; i < dataSectors; i += 1) fat[dataStart + i] = i === dataSectors - 1 ? END : dataStart + i + 1;

  const dirEntry = (name, type, start, size, child = FREE) => {
    const b = Buffer.alloc(128);
    b.write(name, 0, 'utf16le');
    b.writeUInt16LE((name.length + 1) * 2, 0x40);
    b[0x42] = type; b[0x43] = 1;
    b.writeUInt32LE(FREE, 0x44); b.writeUInt32LE(FREE, 0x48); b.writeUInt32LE(child, 0x4c);
    b.writeUInt32LE(start, 0x74); b.writeUInt32LE(size, 0x78);
    return b;
  };
  const dir = Buffer.concat([
    dirEntry('Root Entry', 5, mini ? dataStart : END, mini ? payload.length : 0, 1),
    dirEntry(streamName, 2, mini ? 0 : dataStart, stream.length),
    Buffer.alloc(256),
  ]);

  let miniFat = Buffer.alloc(0);
  if (mini) {
    const entries = Buffer.alloc(miniFatSectors * SECTOR, 0xff);
    for (let i = 0; i < miniFatEntries; i += 1) entries.writeUInt32LE(i === miniFatEntries - 1 ? END : i + 1, i * 4);
    miniFat = entries;
  }

  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 0x18); header.writeUInt16LE(0x0003, 0x1a); header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e); header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(fatSectors, 0x2c); header.writeUInt32LE(dirSector, 0x30); header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(mini ? miniFatStart : END, 0x3c); header.writeUInt32LE(miniFatSectors, 0x40);
  header.writeUInt32LE(END, 0x44); header.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i += 1) header.writeUInt32LE(i < fatSectors ? i : FREE, 0x4c + i * 4);

  const fatBytes = Buffer.alloc(fatSectors * SECTOR);
  fat.forEach((v, i) => fatBytes.writeUInt32LE(v >>> 0, i * 4));
  return Buffer.concat([header, fatBytes, pad(dir, SECTOR), miniFat, pad(containerBytes, SECTOR)]);
}

/** rows → .xls bytes */
export const makeXls = (sheets, opts) => compoundFile(biffWorkbook(sheets, opts));
