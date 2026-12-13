// tests/unit/kycAadhaar.test.js
// Aadhaar Secure QR code and offline e-KYC file: reading, UIDAI signature check
// (with a TEST key standing in for UIDAI's), share code, refusals.
import { setCertificatesForTesting, aadhaarCheckingReady, loadCertificates } from '../../services/kyc/aadhaar/certs.js';
import { readSecureQr, unpackSecureQr, decimalToBytes, bytesToDecimal } from '../../services/kyc/aadhaar/secureQr.js';
import { readOfflineEkyc, readOfflineXml } from '../../services/kyc/aadhaar/offlineXml.js';
import { readOfflineZip, crc32 } from '../../services/kyc/aadhaar/zipCrypto.js';
import { parseXml, rootElement, canonicalize } from '../../services/kyc/aadhaar/xmlDsig.js';
import { KycError } from '../../services/kyc/kycError.js';
import {
  makeTestKey, testCert, makeSecureQr, makeOfflineXml, makeOfflineZip, OLD_XML_QR,
} from './helpers/kycAadhaarFixtures.js';

const uidai = makeTestKey();
const stranger = makeTestKey();

beforeEach(() => setCertificatesForTesting([testCert(uidai)]));
afterAll(() => setCertificatesForTesting(null));

describe('Secure QR code', () => {
  test('big number ↔ bytes round trip', () => {
    const bytes = Buffer.from([1, 2, 3, 255, 0, 7]);
    expect(decimalToBytes(bytesToDecimal(bytes))).toEqual(bytes);
  });

  test('a V2 QR signed by "UIDAI" is read and its signature is genuine', () => {
    const r = readSecureQr(makeSecureQr({ privateKey: uidai.privateKey }));
    expect(r.signature).toBe('verified');
    expect(r.version).toBe('V2');
    expect(r.last4).toBe('4821');
    expect(r.name).toBe('Rajesh Kumar Sharma');
    expect(r.dob).toBe('12-04-1985');
    expect(r.generatedAt.toISOString()).toBe('2019-03-08T06:14:07.000Z');
  });

  test('an older QR without a version field is read too', () => {
    const r = readSecureQr(makeSecureQr({ privateKey: uidai.privateKey, version: null, name: 'Sunita Rao' }));
    expect(r.version).toBe('V1');
    expect(r.name).toBe('Sunita Rao');
    expect(r.signature).toBe('verified');
  });

  test('signed by someone else → not genuine', () => {
    expect(readSecureQr(makeSecureQr({ privateKey: stranger.privateKey })).signature).toBe('not_verified');
  });

  test('a changed name breaks the signature', () => {
    expect(readSecureQr(makeSecureQr({ privateKey: uidai.privateKey, tamper: true })).signature).toBe('not_verified');
  });

  test('the old unsigned XML QR is refused in plain words', () => {
    expect(() => unpackSecureQr(OLD_XML_QR)).toThrow(/older kind of Aadhaar QR code/);
  });

  test('random digits and other text are refused', () => {
    expect(() => unpackSecureQr('hello')).toThrow(KycError);
    expect(() => unpackSecureQr('9'.repeat(500))).toThrow(/could not be read/);
    expect(() => unpackSecureQr('')).toThrow(/Nothing was scanned/);
  });
});

describe('offline e-KYC file', () => {
  test('a locked ZIP made by Info-ZIP (zip -P) opens with its password', () => {
    // made with: zip -P 4821 locked.zip offlineaadhaar1.xml
    const zip = Buffer.from(
      'UEsDBBQACQAIAEGUjV3aKqbVNwAAADoAAAATABwAb2ZmbGluZWFhZGhhYXIxLnhtbFVUCQADwZcea8GXHmt1eAsAAQT1AQAABAAAAACvFYeZPVKUJJQfWDCuWQrl6dsVSlzNv5qLj1UVblcB4UnJRsBGr7iVyZu02TwnyYxydFeuwFSHUEsHCNoqptU3AAAAOgAAAFBLAQIeAxQACQAIAEGUjV3aKqbVNwAAADoAAAATABgAAAAAAAEAAACkgQAAAABvZmZsaW5lYWFkaGFhcjEueG1sVVQFAAPBlx5rdXgLAAEE9QEAAAQAAAAAUEsFBgAAAAABAAEAWQAAAJQAAAAAAA==',
      'base64'
    );
    expect(readOfflineZip(zip, '4821').xml.toString()).toContain('hello hello');
    expect(() => readOfflineZip(zip, '1111')).toThrow(/share code is not right/);
  });

  test('a signed record is read: name, date of birth, last 4 — signature genuine', () => {
    const r = readOfflineEkyc(makeOfflineZip({ privateKey: uidai.privateKey }), '4821');
    expect(r.signature).toBe('verified');
    expect(r.last4).toBe('4821');
    expect(r.name).toBe('Rajesh Kumar Sharma');
    expect(r.dob).toBe('12-04-1985');
    expect(r).not.toHaveProperty('photo');
    expect(r).not.toHaveProperty('address');
  });

  test('older files signed with SHA-1 are checked too', () => {
    const r = readOfflineXml(makeOfflineXml({ privateKey: uidai.privateKey, algorithm: 'sha1' }));
    expect(r.signature).toBe('verified');
  });

  test('wrong share code, or not 4 digits', () => {
    const zip = makeOfflineZip({ privateKey: uidai.privateKey }, '4821');
    expect(() => readOfflineEkyc(zip, '1234')).toThrow(/share code is not right/);
    expect(() => readOfflineEkyc(zip, '12')).toThrow(/4-digit/);
  });

  test('a record changed after signing is not genuine', () => {
    const r = readOfflineXml(makeOfflineXml({ privateKey: uidai.privateKey, tamperAfterSigning: true }));
    expect(r.signature).toBe('not_verified');
    expect(r.signatureReason).toBe('changed');
  });

  test('a record signed by someone else is not genuine, whatever certificate it carries inside', () => {
    const r = readOfflineXml(makeOfflineXml({ privateKey: stranger.privateKey }));
    expect(r.signature).toBe('not_verified');
    expect(r.signatureReason).toBe('not_uidai');
  });

  test('a file that is not a ZIP, or a DOCTYPE inside, is refused', () => {
    expect(() => readOfflineEkyc(Buffer.from('not a zip at all, just text'), '4821')).toThrow(/not the Aadhaar offline file/);
    expect(() => readOfflineXml('<!DOCTYPE x [<!ENTITY a "b">]><OfflinePaperlessKyc/>')).toThrow(KycError);
  });
});

describe('canonical XML (checked against xmllint --c14n output)', () => {
  test('attribute order, escapes, empty elements, whitespace', () => {
    const xml = '<?xml version="1.0"?>\n<r b="2" a="x&amp;y &quot;z&quot;" c="t\tn"><e/><f k=\'&lt;v&gt;\'>a &lt; b &amp; c > d</f>\n</r>';
    expect(canonicalize(rootElement(parseXml(xml)))).toBe(
      '<r a="x&amp;y &quot;z&quot;" b="2" c="t n"><e></e><f k="&lt;v>">a &lt; b &amp; c &gt; d</f>\n</r>'
    );
  });
});

describe('certificates', () => {
  test('no certificate installed → Aadhaar checking is not ready', () => {
    setCertificatesForTesting(null);
    // The repository ships no UIDAI certificate (it must be added before going live).
    const fromFolder = loadCertificates();
    expect(Array.isArray(fromFolder)).toBe(true);
    setCertificatesForTesting([]);
    expect(aadhaarCheckingReady()).toBe(false);
  });

  test('crc32 matches the standard value', () => {
    expect(crc32(Buffer.from('123456789')).toString(16)).toBe('cbf43926');
  });
});
