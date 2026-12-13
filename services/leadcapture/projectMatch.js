// File: services/leadcapture/projectMatch.js
// Which of the company's projects an enquiry is about. Pure.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {{_id, name}[]} projects  the company's projects
 * @param {{ id?: string, text?: string, searchText?: string }} hints
 *   id: a project id sent by the website form; text: the project the sender
 *   named; searchText: the whole email, searched for a project name as a last resort
 * @returns {{ project: object|null, how: 'id'|'name'|'text'|null }}
 */
export function matchProject(projects, { id, text, searchText } = {}) {
  const list = (projects || []).filter((p) => p && p.name);
  if (id) {
    const byId = list.find((p) => String(p._id) === String(id));
    if (byId) return { project: byId, how: 'id' };
  }
  const wanted = norm(text || id);
  if (wanted) {
    const exact = list.find((p) => norm(p.name) === wanted);
    if (exact) return { project: exact, how: 'name' };
    // The sender's text contains the project's name ("3 BHK in Skyline Heights, Thane"),
    // or the other way round ("Skyline" for "Skyline Heights").
    const inText = list.filter((p) => norm(p.name).length >= 4 && new RegExp(`\\b${escape(norm(p.name))}\\b`).test(wanted));
    if (inText.length) return { project: inText.sort((a, b) => b.name.length - a.name.length)[0], how: 'name' };
    const partial = list.filter((p) => wanted.length >= 4 && new RegExp(`\\b${escape(wanted)}\\b`).test(norm(p.name)));
    if (partial.length === 1) return { project: partial[0], how: 'name' };
  }
  if (searchText) {
    const hay = norm(searchText);
    const found = list.filter((p) => norm(p.name).length >= 5 && new RegExp(`\\b${escape(norm(p.name))}\\b`).test(hay));
    if (found.length) {
      const longest = found.sort((a, b) => b.name.length - a.name.length);
      // Two different projects named in the same email: do not guess.
      const distinct = longest.filter((p) => !longest.some((q) => q !== p && norm(q.name).includes(norm(p.name))));
      if (distinct.length === 1) return { project: distinct[0], how: 'text' };
    }
  }
  return { project: null, how: null };
}
