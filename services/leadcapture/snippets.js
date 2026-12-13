// File: services/leadcapture/snippets.js
// Ready-made code a company pastes into its own website: a complete enquiry
// form (HTML), and a few lines of JavaScript for sites that already have a
// form of their own. Both send to the company's private web address and add
// the Google click id (gclid) and campaign tags from the page address, kept
// for 90 days so they survive the visitor moving between pages. Pure.

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const KEEP_TAGS = ['gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

// Reads the tags from the page address and remembers them in the browser.
const TAG_SCRIPT = `(function () {
  var keys = ${JSON.stringify(KEEP_TAGS)};
  var store = {};
  try { store = JSON.parse(localStorage.getItem('pv_lead_tags') || '{}'); } catch (e) {}
  if (store.at && Date.now() - store.at > 90 * 864e5) store = {};
  var page = new URLSearchParams(window.location.search);
  var fresh = keys.filter(function (k) { return page.get(k); });
  if (fresh.length) {
    store = { at: Date.now() };
    fresh.forEach(function (k) { store[k] = page.get(k); });
    try { localStorage.setItem('pv_lead_tags', JSON.stringify(store)); } catch (e) {}
  }
  window.pvLeadTags = function () {
    var out = { page: window.location.origin + window.location.pathname };
    keys.forEach(function (k) { if (store[k]) out[k] = store[k]; });
    return out;
  };
})();`;

const BHK_CHOICES = ['1 BHK', '2 BHK', '3 BHK', '4 BHK', '5+ BHK'];
const BUDGET_CHOICES = ['Under 50 L', '50 L - 1 Cr', '1 Cr - 2 Cr', '2 Cr - 5 Cr', 'Above 5 Cr'];

/**
 * @param {{ address: string, projects: {_id, name}[], companyName?: string }} p
 * @returns {{ html: string, script: string }}
 */
export function buildSnippets({ address, projects = [], companyName = '' }) {
  const list = projects.filter((p) => p && p.name);
  const projectField = list.length === 1
    ? `  <input type="hidden" name="project" value="${esc(list[0]._id)}">`
    : list.length > 1
      ? [
        '  <select name="project" required>',
        '    <option value="">Which project?</option>',
        ...list.map((p) => `    <option value="${esc(p._id)}">${esc(p.name)}</option>`),
        '  </select>',
      ].join('\n')
      : '';

  const html = [
    `<!-- Enquiry form${companyName ? ` for ${esc(companyName)}` : ''}: new enquiries go straight to PropVantage. -->`,
    `<form class="pv-enquiry" action="${esc(address)}" method="POST" accept-charset="UTF-8">`,
    '  <input type="text" name="name" placeholder="Your name" required maxlength="80">',
    '  <input type="tel" name="phone" placeholder="Mobile number" required pattern="[0-9+ ()-]{10,18}" maxlength="18">',
    '  <input type="email" name="email" placeholder="Email (optional)" maxlength="120">',
    projectField,
    '  <select name="bhk">',
    '    <option value="">Flat size (optional)</option>',
    ...BHK_CHOICES.map((c) => `    <option>${c}</option>`),
    '  </select>',
    '  <select name="budget">',
    '    <option value="">Budget (optional)</option>',
    ...BUDGET_CHOICES.map((c) => `    <option>${c}</option>`),
    '  </select>',
    '  <textarea name="message" placeholder="Message (optional)" maxlength="1000"></textarea>',
    '  <!-- Leave the lines below as they are. -->',
    '  <input type="text" name="website" value="" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;height:0;width:0;opacity:0">',
    ...['page', ...KEEP_TAGS].map((k) => `  <input type="hidden" name="${k}">`),
    '  <button type="submit">Send</button>',
    '</form>',
    '<script>',
    TAG_SCRIPT,
    "document.querySelectorAll('form.pv-enquiry').forEach(function (form) {",
    '  var tags = window.pvLeadTags();',
    '  Object.keys(tags).forEach(function (k) { if (form.elements[k]) form.elements[k].value = tags[k]; });',
    '});',
    '</script>',
  ].filter((line) => line !== '').join('\n');

  const script = [
    `<!-- For a website that already has its own enquiry form${companyName ? ` (${esc(companyName)})` : ''}. -->`,
    '<script>',
    TAG_SCRIPT,
    '/**',
    ' * Call this when your form is sent, for example:',
    " *   pvSendLead({ name: 'Rahul Sharma', phone: '9876543210', email: 'rahul@example.com',",
    list.length ? ` *                project: '${list[0].name.replace(/'/g, "\\'").replace(/\*\//g, '')}', bhk: '2 BHK', budget: '1 Cr - 2 Cr', message: '' })` : " *                bhk: '2 BHK', budget: '1 Cr - 2 Cr', message: '' })",
    ' * It returns a promise that is true when the enquiry reached PropVantage.',
    ' */',
    'window.pvSendLead = function (lead) {',
    '  var body = Object.assign({}, window.pvLeadTags(), lead || {});',
    `  return fetch(${JSON.stringify(address)}, {`,
    "    method: 'POST',",
    "    headers: { 'Content-Type': 'application/json' },",
    '    body: JSON.stringify(body)',
    '  }).then(function (r) { return r.ok; }).catch(function () { return false; });',
    '};',
    '</script>',
  ].join('\n');

  return { html, script };
}
