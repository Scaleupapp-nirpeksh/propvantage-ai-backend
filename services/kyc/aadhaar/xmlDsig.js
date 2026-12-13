// File: services/kyc/aadhaar/xmlDsig.js
// Just enough XML to check the signature on UIDAI's offline e-KYC file:
//   - a small, strict XML reader (no DOCTYPE, no outside entities)
//   - Canonical XML 1.0 (inclusive, and exclusive) without comments
//   - an enveloped XML signature check (W3C XML-DSig) against UIDAI's
//     certificate — never against the certificate inside the file.
//
// The signed document looks like:
//   <OfflinePaperlessKyc referenceId="…">
//     <UidData> <Poi …/> <Poa …/> <Pht>…</Pht> </UidData>
//     <Signature xmlns="http://www.w3.org/2000/09/xmldsig#"> <SignedInfo>…</SignedInfo>
//       <SignatureValue>…</SignatureValue> <KeyInfo>…</KeyInfo> </Signature>
//   </OfflinePaperlessKyc>

import crypto from 'crypto';
import { KycError } from '../kycError.js';

const DSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const NOT_XML = 'This file does not hold an Aadhaar offline record we can read.';

// ─── Reading ──────────────────────────────────────────────────────────────────

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const decodeRef = (ref) => {
  if (ref[0] === '#') {
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) throw new KycError(NOT_XML, { code: 'bad_xml' });
    return String.fromCodePoint(code);
  }
  if (!(ref in ENTITIES)) throw new KycError(NOT_XML, { code: 'bad_xml', detail: `entity ${ref}` });
  return ENTITIES[ref];
};

/** Replace entity and character references in text. */
const decodeText = (s) => s.replace(/&([^;\s&]{1,10});/g, (_, ref) => decodeRef(ref));

/** Attribute value normalisation: literal tab / newline → space, then references. */
const decodeAttr = (s) => {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '&') {
      const end = s.indexOf(';', i);
      if (end < 0) throw new KycError(NOT_XML, { code: 'bad_xml' });
      out += decodeRef(s.slice(i + 1, end));
      i = end + 1;
    } else {
      out += ch === '\t' || ch === '\n' || ch === '\r' ? ' ' : ch;
      i += 1;
    }
  }
  return out;
};

const NAME = /[A-Za-z_:][-A-Za-z0-9_:.]*/y;

/**
 * Parse an XML document into a tree of
 *   { type: 'element', name, attrs: [{ name, value }], children, parent }
 *   { type: 'text', value } · { type: 'pi', target, data } · { type: 'comment' }
 * @returns {{ type: 'document', children: [] }}
 */
export const parseXml = (input) => {
  let s = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  if (s.length > 4 * 1024 * 1024) throw new KycError(NOT_XML, { code: 'bad_xml' });

  const doc = { type: 'document', children: [] };
  const stack = [doc];
  let i = 0;
  const top = () => stack[stack.length - 1];
  const fail = (why) => { throw new KycError(NOT_XML, { code: 'bad_xml', detail: why }); };
  const readName = () => {
    NAME.lastIndex = i;
    const m = NAME.exec(s);
    if (!m) fail(`name expected at ${i}`);
    i += m[0].length;
    return m[0];
  };
  const skipSpace = () => { while (i < s.length && /\s/.test(s[i])) i += 1; };

  while (i < s.length) {
    if (s[i] !== '<') {
      const next = s.indexOf('<', i);
      const raw = s.slice(i, next < 0 ? s.length : next);
      if (stack.length > 1) top().children.push({ type: 'text', value: decodeText(raw) });
      else if (raw.trim()) fail('text outside the document');
      i = next < 0 ? s.length : next;
      continue;
    }
    if (s.startsWith('<?', i)) {
      const end = s.indexOf('?>', i);
      if (end < 0) fail('open processing instruction');
      const body = s.slice(i + 2, end);
      const [target, ...rest] = body.split(/\s+/);
      if (target.toLowerCase() !== 'xml') top().children.push({ type: 'pi', target, data: rest.join(' ').trim() });
      i = end + 2;
      continue;
    }
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i);
      if (end < 0) fail('open comment');
      top().children.push({ type: 'comment' });
      i = end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i);
      if (end < 0 || stack.length === 1) fail('bad CDATA');
      top().children.push({ type: 'text', value: s.slice(i + 9, end) });
      i = end + 3;
      continue;
    }
    if (s.startsWith('<!', i)) fail('DOCTYPE and declarations are not accepted');
    if (s.startsWith('</', i)) {
      i += 2;
      const name = readName();
      skipSpace();
      if (s[i] !== '>') fail('bad end tag');
      i += 1;
      const open = stack.pop();
      if (!open || open.type !== 'element' || open.name !== name) fail('tags do not match');
      continue;
    }
    // start tag
    i += 1;
    const name = readName();
    const el = { type: 'element', name, attrs: [], children: [], parent: top() };
    for (;;) {
      skipSpace();
      if (s.startsWith('/>', i)) { i += 2; top().children.push(el); break; }
      if (s[i] === '>') { i += 1; top().children.push(el); stack.push(el); break; }
      const attrName = readName();
      skipSpace();
      if (s[i] !== '=') fail('attribute without value');
      i += 1;
      skipSpace();
      const quote = s[i];
      if (quote !== '"' && quote !== "'") fail('attribute value not quoted');
      const end = s.indexOf(quote, i + 1);
      if (end < 0) fail('open attribute');
      const raw = s.slice(i + 1, end);
      if (raw.includes('<')) fail('< in attribute');
      if (el.attrs.some((a) => a.name === attrName)) fail('repeated attribute');
      el.attrs.push({ name: attrName, value: decodeAttr(raw) });
      i = end + 1;
    }
    if (stack.length === 1 && doc.children.filter((c) => c.type === 'element').length > 1) fail('two root elements');
  }
  if (stack.length !== 1) fail('document ends early');
  if (!doc.children.some((c) => c.type === 'element')) fail('no root element');
  return doc;
};

// ─── Small helpers ────────────────────────────────────────────────────────────

const localName = (qname) => (qname.includes(':') ? qname.slice(qname.indexOf(':') + 1) : qname);
const prefixOf = (qname) => (qname.includes(':') ? qname.slice(0, qname.indexOf(':')) : '');
const isNsDecl = (a) => a.name === 'xmlns' || a.name.startsWith('xmlns:');
const nsDeclPrefix = (a) => (a.name === 'xmlns' ? '' : a.name.slice(6));

/** Namespace bindings in scope at an element: prefix → URI. */
const scopeOf = (el) => {
  const chain = [];
  for (let n = el; n && n.type === 'element'; n = n.parent) chain.unshift(n);
  const scope = new Map([['xml', XML_NS]]);
  for (const n of chain) for (const a of n.attrs) if (isNsDecl(a)) scope.set(nsDeclPrefix(a), a.value);
  return scope;
};

export const rootElement = (doc) => doc.children.find((c) => c.type === 'element');
export const childElements = (el, name) =>
  el.children.filter((c) => c.type === 'element' && (!name || localName(c.name) === name));
export const firstChild = (el, name) => childElements(el, name)[0] || null;
export const attr = (el, name) => el?.attrs.find((a) => a.name === name)?.value;
export const textOf = (el) =>
  el ? el.children.map((c) => (c.type === 'text' ? c.value : c.type === 'element' ? textOf(c) : '')).join('') : '';

export const findDescendant = (el, name) => {
  for (const c of childElements(el)) {
    if (localName(c.name) === name) return c;
    const deep = findDescendant(c, name);
    if (deep) return deep;
  }
  return null;
};

// ─── Canonical XML ────────────────────────────────────────────────────────────

const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escAttr = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');

/**
 * Canonicalise an element (and everything under it), as Canonical XML 1.0
 * without comments. `exclude` is a node left out (the enveloped signature).
 * @param {object} apex element to start from
 * @param {{ exclusive?: boolean, exclude?: object|null }} [opts]
 */
export const canonicalize = (apex, { exclusive = false, exclude = null } = {}) => {
  const out = [];

  const render = (el, renderedNs) => {
    if (el === exclude) return;
    const scope = scopeOf(el);
    const ownDecls = new Map(el.attrs.filter(isNsDecl).map((a) => [nsDeclPrefix(a), a.value]));
    const isApex = el === apex;

    // Which namespace declarations to write here.
    const decls = new Map();
    if (exclusive) {
      const used = new Set([prefixOf(el.name)]);
      for (const a of el.attrs) if (!isNsDecl(a) && prefixOf(a.name)) used.add(prefixOf(a.name));
      for (const p of used) {
        if (p === 'xml') continue;
        const uri = scope.get(p) ?? '';
        if ((renderedNs.get(p) ?? '') !== uri) decls.set(p, uri);
      }
    } else {
      const candidates = isApex ? scope : ownDecls;
      for (const [p, uri] of candidates) {
        if (p === 'xml') continue;
        if (p === '' && uri === '' && !renderedNs.has('')) continue; // no default namespace to undo
        if ((renderedNs.get(p) ?? (p === '' ? '' : undefined)) !== uri) decls.set(p, uri);
      }
    }
    const nextRendered = new Map(renderedNs);
    for (const [p, uri] of decls) nextRendered.set(p, uri);

    // Ordinary attributes, plus xml:* inherited from outside the apex (inclusive only).
    let attrs = el.attrs.filter((a) => !isNsDecl(a)).map((a) => ({ ...a }));
    if (isApex && !exclusive) {
      for (let n = el.parent; n && n.type === 'element'; n = n.parent) {
        for (const a of n.attrs) {
          if (a.name.startsWith('xml:') && !attrs.some((x) => x.name === a.name)) attrs.push({ ...a });
        }
      }
    }
    const nsUri = (a) => (prefixOf(a.name) ? scope.get(prefixOf(a.name)) || '' : '');
    attrs = attrs.sort((x, y) => {
      const ux = nsUri(x); const uy = nsUri(y);
      if (ux !== uy) return ux < uy ? -1 : 1;
      const lx = localName(x.name); const ly = localName(y.name);
      return lx < ly ? -1 : lx > ly ? 1 : 0;
    });
    const sortedDecls = [...decls.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    out.push(`<${el.name}`);
    for (const [p, uri] of sortedDecls) out.push(p ? ` xmlns:${p}="${escAttr(uri)}"` : ` xmlns="${escAttr(uri)}"`);
    for (const a of attrs) out.push(` ${a.name}="${escAttr(a.value)}"`);
    out.push('>');
    for (const c of el.children) {
      if (c.type === 'text') out.push(escText(c.value));
      else if (c.type === 'element') render(c, nextRendered);
      else if (c.type === 'pi') out.push(`<?${c.target}${c.data ? ` ${c.data}` : ''}?>`);
      // comments are left out
    }
    out.push(`</${el.name}>`);
  };

  render(apex, new Map());
  return out.join('');
};

// ─── Signature check ──────────────────────────────────────────────────────────

const C14N = {
  'http://www.w3.org/TR/2001/REC-xml-c14n-20010315': { exclusive: false },
  'http://www.w3.org/2006/12/xml-c14n11': { exclusive: false },
  'http://www.w3.org/2001/10/xml-exc-c14n#': { exclusive: true },
};
const DIGESTS = {
  'http://www.w3.org/2000/09/xmldsig#sha1': 'sha1',
  'http://www.w3.org/2001/04/xmlenc#sha256': 'sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha256': 'sha256',
  'http://www.w3.org/2001/04/xmlenc#sha512': 'sha512',
};
const SIGNATURES = {
  'http://www.w3.org/2000/09/xmldsig#rsa-sha1': 'RSA-SHA1',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'RSA-SHA256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': 'RSA-SHA512',
};
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

/**
 * Check the enveloped signature on a parsed document.
 * @param {object} doc parsed document
 * @param {Array<{ name: string, publicKey: crypto.KeyObject }>} certificates trusted keys
 * @returns {{ verified: boolean, reason: string|null, certificate: string|null }}
 */
export const verifyEnvelopedSignature = (doc, certificates) => {
  const root = rootElement(doc);
  const sig = childElements(root, 'Signature')[0] || findDescendant(root, 'Signature');
  if (!sig) return { verified: false, reason: 'no_signature', certificate: null };
  if ((scopeOf(sig).get(prefixOf(sig.name)) || '') !== DSIG_NS) return { verified: false, reason: 'no_signature', certificate: null };

  const signedInfo = firstChild(sig, 'SignedInfo');
  const sigValueEl = firstChild(sig, 'SignatureValue');
  if (!signedInfo || !sigValueEl) return { verified: false, reason: 'no_signature', certificate: null };

  const c14nAlg = attr(firstChild(signedInfo, 'CanonicalizationMethod'), 'Algorithm');
  const sigAlg = SIGNATURES[attr(firstChild(signedInfo, 'SignatureMethod'), 'Algorithm')];
  if (!C14N[c14nAlg] || !sigAlg) return { verified: false, reason: 'unsupported_algorithm', certificate: null };

  const refs = childElements(signedInfo, 'Reference');
  if (refs.length !== 1) return { verified: false, reason: 'unsupported_reference', certificate: null };
  const ref = refs[0];
  if ((attr(ref, 'URI') ?? '') !== '') return { verified: false, reason: 'unsupported_reference', certificate: null };

  // The whole document, without the signature, canonicalised as the transforms say.
  let refC14n = C14N['http://www.w3.org/TR/2001/REC-xml-c14n-20010315'];
  let enveloped = false;
  for (const t of childElements(firstChild(ref, 'Transforms') || { children: [] }, 'Transform')) {
    const alg = attr(t, 'Algorithm');
    if (alg === ENVELOPED) enveloped = true;
    else if (C14N[alg]) refC14n = C14N[alg];
    else return { verified: false, reason: 'unsupported_algorithm', certificate: null };
  }
  if (!enveloped) return { verified: false, reason: 'unsupported_reference', certificate: null };

  const digestAlg = DIGESTS[attr(firstChild(ref, 'DigestMethod'), 'Algorithm')];
  if (!digestAlg) return { verified: false, reason: 'unsupported_algorithm', certificate: null };
  const expectedDigest = textOf(firstChild(ref, 'DigestValue')).replace(/\s+/g, '');
  const docBytes = Buffer.from(canonicalize(root, { exclusive: refC14n.exclusive, exclude: sig }), 'utf8');
  const actualDigest = crypto.createHash(digestAlg).update(docBytes).digest('base64');
  if (actualDigest !== expectedDigest) return { verified: false, reason: 'changed', certificate: null };

  const signedInfoBytes = Buffer.from(canonicalize(signedInfo, { exclusive: C14N[c14nAlg].exclusive }), 'utf8');
  const signature = Buffer.from(textOf(sigValueEl).replace(/\s+/g, ''), 'base64');
  for (const cert of certificates || []) {
    let ok = false;
    try { ok = crypto.verify(sigAlg, signedInfoBytes, cert.publicKey, signature); } catch { ok = false; }
    if (ok) return { verified: true, reason: null, certificate: cert.name };
  }
  return { verified: false, reason: 'not_uidai', certificate: null };
};
