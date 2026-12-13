// tests/unit/helpers/kycAadhaarFixtures.js
// Self-made Aadhaar test documents, signed with a TEST key (never UIDAI's):
// a Secure QR code and an offline e-KYC ZIP. The people and numbers are invented.
import crypto from 'crypto';
import zlib from 'zlib';
import { bytesToDecimal } from '../../../services/kyc/aadhaar/secureQr.js';
import { buildLockedZip } from '../../../services/kyc/aadhaar/zipCrypto.js';
import { parseXml, rootElement, findDescendant, canonicalize } from '../../../services/kyc/aadhaar/xmlDsig.js';

export const makeTestKey = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

export const testCert = (keys, name = 'test-uidai.cer') => ({ name, publicKey: keys.publicKey });

const FF = Buffer.from([255]);

/**
 * A Secure QR code as its scanned text (a long decimal number).
 * @param {object} o
 */
export const makeSecureQr = ({
  privateKey, version = 'V2', last4 = '4821', name = 'Rajesh Kumar Sharma', dob = '12-04-1985', gender = 'M',
  tamper = false,
}) => {
  const text = [
    ...(version ? [version] : []),
    '3', `${last4}20190308114407437`, name, dob, gender,
    'S/O Ram Sharma', 'Pune', 'Near Temple', 'B-12', 'Kothrud', '411038', 'Kothrud', 'Maharashtra', 'Paud Road', 'Haveli', 'Pune',
    ...(version ? ['1234'] : []),
  ].map((f) => Buffer.from(f, 'latin1'));
  const fields = Buffer.concat(text.flatMap((b) => [b, FF]));
  // A pretend photo that itself contains the separator byte.
  const photo = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0xff, 0xff, 0x10, 0x20, 0xff, 0x30]);
  const hashes = crypto.randomBytes(64);
  let signed = Buffer.concat([fields, photo, hashes]);
  const signature = crypto.sign('sha256', signed, privateKey);
  if (tamper) {
    signed = Buffer.from(signed);
    const at = signed.indexOf(Buffer.from(name, 'latin1'));
    signed[at] = signed[at] === 0x41 ? 0x42 : 0x41; // change one letter of the name
  }
  return bytesToDecimal(zlib.gzipSync(Buffer.concat([signed, signature])));
};

/** The old, unsigned XML QR printed on early Aadhaar letters. */
export const OLD_XML_QR =
  '<?xml version="1.0" encoding="UTF-8"?><PrintLetterBarcodeData uid="999999990019" name="Test Person" gender="M" yob="1985"/>';

/** An offline e-KYC XML record, enveloped-signed with the test key. */
export const makeOfflineXml = ({
  privateKey, last4 = '4821', name = 'Rajesh Kumar Sharma', dob = '12-04-1985', gender = 'M', algorithm = 'sha256',
  tamperAfterSigning = false,
}) => {
  const sigAlg = algorithm === 'sha1' ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1' : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  const digAlg = algorithm === 'sha1' ? 'http://www.w3.org/2000/09/xmldsig#sha1' : 'http://www.w3.org/2001/04/xmlenc#sha256';
  const body =
    `<OfflinePaperlessKyc referenceId="${last4}20190308114407437">` +
    `<UidData><Poi dob="${dob}" e="a1b2" gender="${gender}" m="c3d4" name="${name}"/>` +
    '<Poa careof="S/O: Ram Sharma" country="India" dist="Pune" house="B-12" pc="411038" state="Maharashtra" vtc="Pune"/>' +
    '<Pht>/9j/4AAQSkZJRgABAQ==</Pht></UidData>\n';
  const unsigned = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}</OfflinePaperlessKyc>`;
  const docDigest = crypto.createHash(algorithm).update(canonicalize(rootElement(parseXml(unsigned)))).digest('base64');
  const signedInfo =
    '<SignedInfo><CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>' +
    `<SignatureMethod Algorithm="${sigAlg}"/><Reference URI=""><Transforms>` +
    '<Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/></Transforms>' +
    `<DigestMethod Algorithm="${digAlg}"/><DigestValue>${docDigest}</DigestValue></Reference></SignedInfo>`;
  const withSigned = `${body}<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<SignatureValue>X</SignatureValue></Signature></OfflinePaperlessKyc>`;
  const siEl = findDescendant(rootElement(parseXml(withSigned)), 'SignedInfo');
  const sigValue = crypto.sign(algorithm === 'sha1' ? 'RSA-SHA1' : 'RSA-SHA256', Buffer.from(canonicalize(siEl)), privateKey).toString('base64');
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">${signedInfo}` +
    `<SignatureValue>${sigValue.replace(/(.{76})/g, '$1\n')}</SignatureValue>` +
    '<KeyInfo><X509Data><X509Certificate>not-trusted</X509Certificate></X509Data></KeyInfo></Signature></OfflinePaperlessKyc>';
  if (tamperAfterSigning) xml = xml.replace(`name="${name}"`, 'name="Someone Else"');
  return xml;
};

export const makeOfflineZip = (opts, shareCode = '4821') =>
  buildLockedZip('offlineaadhaar20190308114407437.xml', makeOfflineXml(opts), shareCode);
