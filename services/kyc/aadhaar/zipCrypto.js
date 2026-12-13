// File: services/kyc/aadhaar/zipCrypto.js
// A small ZIP reader for UIDAI's offline e-KYC file: a ZIP locked with the
// 4-digit "share code" the resident chose, using classic ZIP password locking
// (PKWARE "traditional" encryption). Reads in memory only; nothing is written
// to disk.

import zlib from 'zlib';
import { KycError } from '../kycError.js';

// ─── CRC-32 (also drives the classic ZIP cipher) ──────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crcByte = (crc, b) => (CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;

export const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcByte(c, buf[i]);
  return (c ^ 0xffffffff) >>> 0;
};

// ─── Classic ZIP cipher ───────────────────────────────────────────────────────

export class ZipCipher {
  constructor(password) {
    this.k0 = 0x12345678;
    this.k1 = 0x23456789;
    this.k2 = 0x34567890;
    for (const b of Buffer.from(String(password), 'utf8')) this.update(b);
  }

  update(b) {
    this.k0 = crcByte(this.k0, b);
    this.k1 = (Math.imul((this.k1 + (this.k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.k2 = crcByte(this.k2, this.k1 >>> 24);
  }

  streamByte() {
    const t = (this.k2 | 2) & 0xffff;
    return (Math.imul(t, t ^ 1) >>> 8) & 0xff;
  }

  decrypt(buf) {
    const out = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i += 1) {
      const c = buf[i] ^ this.streamByte();
      this.update(c);
      out[i] = c;
    }
    return out;
  }

  encrypt(buf) {
    const out = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i += 1) {
      const t = this.streamByte();
      this.update(buf[i]);
      out[i] = buf[i] ^ t;
    }
    return out;
  }
}

// ─── Reading the archive ──────────────────────────────────────────────────────

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_ENTRIES = 20;
const MAX_UNPACKED = 4 * 1024 * 1024;

const NOT_A_ZIP = 'This is not the Aadhaar offline file. Please upload the ZIP file downloaded from the UIDAI website.';

const findEndRecord = (buf) => {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
};

/**
 * List the files in a ZIP held in memory.
 * @returns {Array<{ name, method, flags, crc, compressedSize, size, localOffset, modTime }>}
 */
export const listEntries = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
  const eocd = findEndRecord(buf);
  if (eocd < 0) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || cdOffset >= buf.length) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const modTime = buf.readUInt16LE(p + 12);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    entries.push({ name, method, flags, crc, compressedSize, size, localOffset, modTime });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
};

/**
 * Read one file out of the ZIP, unlocking it with the password if it is locked.
 * @throws {KycError} code 'wrong_share_code' when the password does not open it
 */
export const readEntry = (buf, entry, password) => {
  const p = entry.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LOCAL_SIG) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
  if (entry.size > MAX_UNPACKED) throw new KycError('This file is too large to be an Aadhaar offline file.', { code: 'too_large' });

  let data = buf.subarray(start, end);
  const locked = Boolean(entry.flags & 0x1);
  if (locked) {
    if (entry.method === 99) {
      throw new KycError('This file is locked in a way we cannot open yet. Please download the Aadhaar offline file again from the UIDAI website.', { code: 'unsupported_lock' });
    }
    if (!password) throw new KycError('Please type the 4-digit share code chosen when the file was downloaded.', { code: 'wrong_share_code' });
    if (data.length < 12) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
    const cipher = new ZipCipher(password);
    const header = cipher.decrypt(data.subarray(0, 12));
    const check = entry.flags & 0x8 ? (entry.modTime >>> 8) & 0xff : (entry.crc >>> 24) & 0xff;
    if (header[11] !== check) {
      throw new KycError('The share code is not right. It is the 4-digit code chosen when the Aadhaar offline file was downloaded.', { code: 'wrong_share_code' });
    }
    data = cipher.decrypt(data.subarray(12));
  }

  let out;
  try {
    if (entry.method === 0) out = Buffer.from(data);
    else if (entry.method === 8) out = zlib.inflateRawSync(data, { maxOutputLength: MAX_UNPACKED });
    else throw new Error(`method ${entry.method}`);
  } catch (err) {
    throw new KycError(
      locked
        ? 'The share code is not right. It is the 4-digit code chosen when the Aadhaar offline file was downloaded.'
        : NOT_A_ZIP,
      { code: locked ? 'wrong_share_code' : 'not_zip', detail: err.message }
    );
  }
  if (crc32(out) !== entry.crc) {
    throw new KycError(
      locked ? 'The share code is not right. It is the 4-digit code chosen when the Aadhaar offline file was downloaded.' : NOT_A_ZIP,
      { code: locked ? 'wrong_share_code' : 'not_zip' }
    );
  }
  return out;
};

/**
 * The first XML file in the ZIP, unlocked with the share code.
 * @returns {{ name: string, xml: Buffer }}
 */
export const readOfflineZip = (buf, shareCode) => {
  const entries = listEntries(buf).filter((e) => !e.name.endsWith('/'));
  const xmlEntry = entries.find((e) => /\.xml$/i.test(e.name));
  if (!xmlEntry) throw new KycError(NOT_A_ZIP, { code: 'not_zip' });
  return { name: xmlEntry.name, xml: readEntry(buf, xmlEntry, shareCode) };
};

// ─── Writing (for tests only) ─────────────────────────────────────────────────

/**
 * Build a one-file ZIP, locked with `password` like UIDAI's offline file.
 * Used by the unit tests to make a test file; not used by the server.
 */
export const buildLockedZip = (fileName, content, password, { compress = true } = {}) => {
  const data = Buffer.from(content);
  const crc = crc32(data);
  const packed = compress ? zlib.deflateRawSync(data) : data;
  const method = compress ? 8 : 0;
  let body = packed;
  if (password) {
    const cipher = new ZipCipher(password);
    const header = Buffer.alloc(12);
    for (let i = 0; i < 11; i += 1) header[i] = (i * 37 + 11) & 0xff;
    header[11] = (crc >>> 24) & 0xff;
    body = Buffer.concat([cipher.encrypt(header), cipher.encrypt(packed)]);
  }
  const name = Buffer.from(fileName, 'utf8');

  const local = Buffer.alloc(30);
  local.writeUInt32LE(LOCAL_SIG, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(password ? 1 : 0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(CENTRAL_SIG, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(password ? 1 : 0, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);

  const cdOffset = local.length + name.length + body.length;
  const cdSize = central.length + name.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIG, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, name, body, central, name, end]);
};
