// File: services/people/reflectionVisibility.js
// Description: What a viewer may see of someone's weekly note. Pure — no I/O.
//
//   A note that has not been sent (status is anything but 'submitted') is still
//   the author's private working copy. Anyone else — manager or owner — may see
//   that it exists and its status, but not what has been written so far.

const idOf = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v == null ? '' : String(v));

/**
 * @param {object} reflection  lean WeeklyReflection (or anything with toObject())
 * @param {string|ObjectId} viewerId  the requesting user's id
 * @returns {object} the same note, with answers blanked when it is unsent and not the viewer's own
 */
export function hideUnsentAnswers(reflection, viewerId) {
  if (!reflection) return reflection;
  const isAuthor = !!viewerId && idOf(reflection.user) === idOf(viewerId);
  if (isAuthor || reflection.status === 'submitted') return reflection;

  const plain = typeof reflection.toObject === 'function' ? reflection.toObject() : reflection;
  const blanked = {};
  for (const key of Object.keys(plain.answers || {})) blanked[key] = '';
  return { ...plain, answers: blanked, voiceMeta: [], sentiment: null, answersHidden: true };
}

/** Apply hideUnsentAnswers to a list. */
export const reflectionsForViewer = (reflections, viewerId) =>
  (reflections || []).map((r) => hideUnsentAnswers(r, viewerId));
