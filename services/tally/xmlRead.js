// File: services/tally/xmlRead.js
// A small XML reader for files Tally exports, with no outside library.
//
// Tally's own exports are not always tidy XML: they are often UTF-16, and they
// can carry character references XML does not allow (&#4; and friends). So
// the reader has two modes:
//   - lenient (default): reads what Tally writes, drops characters XML does not
//     allow, and recovers from a stray closing tag;
//   - strict: refuses anything that is not well-formed XML. Used by the tests
//     to prove the files PropVantage writes are well-formed.

export class XmlError extends Error {}

/** Bytes to text, honouring a byte-order mark and spotting UTF-16 without one. */
export const decodeBuffer = (input) => {
  if (typeof input === 'string') return input;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    return body.swap16().toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf.length >= 4 && buf[0] !== 0 && buf[1] === 0 && buf[3] === 0) return buf.toString('utf16le');
  if (buf.length >= 4 && buf[0] === 0 && buf[2] === 0 && buf[1] !== 0) {
    const body = Buffer.from(buf.subarray(0, buf.length & ~1));
    return body.swap16().toString('utf16le');
  }
  return buf.toString('utf8');
};

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const allowedCodePoint = (cp) =>
  cp === 0x09 || cp === 0x0a || cp === 0x0d ||
  (cp >= 0x20 && cp <= 0xd7ff) ||
  (cp >= 0xe000 && cp <= 0xfffd) ||
  (cp >= 0x10000 && cp <= 0x10ffff);

const decodeEntities = (raw, strict, where) =>
  raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][\w.-]*)?(;?)/g, (whole, body, semi) => {
    if (!body || !semi) {
      if (strict) throw new XmlError(`An "&" that is not escaped ${where}`);
      return whole;
    }
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!allowedCodePoint(cp)) {
        if (strict) throw new XmlError(`A character XML does not allow (&${body};) ${where}`);
        return '';
      }
      return String.fromCodePoint(cp);
    }
    if (NAMED[body] != null) return NAMED[body];
    if (strict) throw new XmlError(`An unknown name &${body}; ${where}`);
    return whole;
  });

const NAME_RE = /[A-Za-z_:][\w:.\-]*/y;
const SPACE_RE = /\s*/y;

/**
 * Parse XML text into nodes: { name, attrs, children, text }.
 * The returned node is the document; its element children are the roots.
 */
export const parseXml = (input, { strict = false, maxNodes = 3_000_000 } = {}) => {
  const s = String(input ?? '');
  const doc = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [doc];
  let nodes = 0;
  let i = 0;
  const fail = (message) => { throw new XmlError(`${message} (near character ${i})`); };
  const top = () => stack[stack.length - 1];

  const addText = (raw) => {
    if (!raw) return;
    if (strict && raw.includes('<')) fail('A "<" that is not escaped');
    const text = decodeEntities(raw, strict, 'in the text');
    if (stack.length === 1) {
      if (strict && text.trim()) fail('Text outside the main element');
      return;
    }
    top().text += text;
  };

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { addText(s.slice(i)); break; }
    if (lt > i) addText(s.slice(i, lt));
    i = lt;

    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i + 4);
      if (end === -1) fail('A comment that is never closed');
      i = end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i + 9);
      if (end === -1) fail('A CDATA section that is never closed');
      if (stack.length > 1) top().text += s.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (s.startsWith('<?', i)) {
      const end = s.indexOf('?>', i + 2);
      if (end === -1) fail('A declaration that is never closed');
      i = end + 2;
      continue;
    }
    if (s.startsWith('<!', i)) {
      const end = s.indexOf('>', i + 2);
      if (end === -1) fail('A declaration that is never closed');
      i = end + 1;
      continue;
    }

    if (s[i + 1] === '/') {
      const end = s.indexOf('>', i + 2);
      if (end === -1) fail('A closing tag that is never finished');
      const name = s.slice(i + 2, end).trim();
      if (stack.length > 1 && top().name === name) {
        stack.pop();
      } else if (strict) {
        fail(`</${name}> does not match <${top().name}>`);
      } else {
        let at = -1;
        for (let k = stack.length - 1; k > 0; k -= 1) if (stack[k].name === name) { at = k; break; }
        if (at > 0) stack.length = at;
      }
      i = end + 1;
      continue;
    }

    // A start tag.
    NAME_RE.lastIndex = i + 1;
    const nameMatch = NAME_RE.exec(s);
    if (!nameMatch) {
      if (strict) fail('A "<" that does not start a tag');
      if (stack.length > 1) top().text += '<'; // a stray "<": keep it as text
      i += 1;
      continue;
    }
    const node = { name: nameMatch[0], attrs: {}, children: [], text: '' };
    i = NAME_RE.lastIndex;
    let selfClosing = false;
    for (;;) {
      SPACE_RE.lastIndex = i;
      SPACE_RE.exec(s);
      const hadSpace = SPACE_RE.lastIndex > i;
      i = SPACE_RE.lastIndex;
      if (i >= s.length) fail(`<${node.name}> is never finished`);
      if (s[i] === '>') { i += 1; break; }
      if (s[i] === '/' && s[i + 1] === '>') { selfClosing = true; i += 2; break; }
      if (strict && !hadSpace) fail(`Attributes of <${node.name}> must be separated by a space`);
      NAME_RE.lastIndex = i;
      const attr = NAME_RE.exec(s);
      if (!attr) fail(`<${node.name}> has a broken attribute`);
      i = NAME_RE.lastIndex;
      SPACE_RE.lastIndex = i; SPACE_RE.exec(s); i = SPACE_RE.lastIndex;
      if (s[i] !== '=') {
        if (strict) fail(`Attribute ${attr[0]} has no value`);
        node.attrs[attr[0]] = '';
        continue;
      }
      i += 1;
      SPACE_RE.lastIndex = i; SPACE_RE.exec(s); i = SPACE_RE.lastIndex;
      const quote = s[i];
      let raw;
      if (quote === '"' || quote === "'") {
        const end = s.indexOf(quote, i + 1);
        if (end === -1) fail(`Attribute ${attr[0]} is never closed`);
        raw = s.slice(i + 1, end);
        i = end + 1;
      } else {
        if (strict) fail(`Attribute ${attr[0]} must be in quotes`);
        const m = /[^\s>]*/y; m.lastIndex = i; m.exec(s);
        raw = s.slice(i, m.lastIndex);
        i = m.lastIndex;
      }
      if (strict && raw.includes('<')) fail(`Attribute ${attr[0]} holds a "<"`);
      if (strict && Object.prototype.hasOwnProperty.call(node.attrs, attr[0])) fail(`Attribute ${attr[0]} is given twice`);
      node.attrs[attr[0]] = decodeEntities(raw, strict, `in attribute ${attr[0]}`);
    }

    nodes += 1;
    if (nodes > maxNodes) fail('This file is too large to read');
    if (stack.length === 1 && strict && doc.children.length > 0) fail('More than one main element');
    top().children.push(node);
    if (!selfClosing) stack.push(node);
  }

  if (strict) {
    if (stack.length > 1) fail(`<${top().name}> is never closed`);
    if (doc.children.length !== 1) fail('There must be exactly one main element');
  }
  return doc;
};

// ─── Walking the tree ───────────────────────────────────────────────────────

/** First direct child with this name (case-insensitive). */
export const child = (node, name) => {
  const want = name.toUpperCase();
  return (node?.children || []).find((c) => c.name.toUpperCase() === want) || null;
};

/** All direct children with this name (case-insensitive). */
export const childrenNamed = (node, name) => {
  const want = name.toUpperCase();
  return (node?.children || []).filter((c) => c.name.toUpperCase() === want);
};

/** Trimmed text of the first direct child with this name, or ''. */
export const childText = (node, name) => (child(node, name)?.text || '').trim();

/** Every element anywhere below `node` with this name (case-insensitive), in document order. */
export const findAll = (node, name) => {
  const want = name.toUpperCase();
  const out = [];
  const walk = (n) => {
    (n.children || []).forEach((c) => {
      if (c.name.toUpperCase() === want) out.push(c);
      walk(c);
    });
  };
  if (node) walk(node);
  return out;
};
