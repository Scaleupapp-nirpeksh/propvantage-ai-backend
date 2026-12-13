// File: services/whatsapp/templateStore.js
// Description: A company's WhatsApp message texts = the starting texts in
//   defaultTemplates.js with the company's own changes laid on top, plus any
//   messages the company added itself.

import crypto from 'crypto';
import WhatsAppTemplate from '../../models/whatsappTemplateModel.js';
import WhatsAppSettings, { DEFAULT_LINK_VALIDITY_DAYS } from '../../models/whatsappSettingsModel.js';
import { DEFAULT_TEMPLATES, CONTEXT_KEYS, findDefaultTemplate } from './defaultTemplates.js';
import { placeholdersIn, unknownPlaceholders, plainText, MAX_TEMPLATE_LENGTH } from './text.js';
import { PLACEHOLDERS } from './defaultTemplates.js';

const refuse = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const labelOf = (key) => PLACEHOLDERS.find((p) => p.key === key)?.label || key;

/**
 * Merge the starting texts with a company's rows into the list the apps show.
 * Pure (exported for tests): `rows` are WhatsAppTemplate documents (lean).
 */
export const mergeTemplates = (rows = []) => {
  const byKey = new Map();
  for (const r of rows) {
    if (!byKey.has(r.key)) byKey.set(r.key, {});
    byKey.get(r.key)[r.language] = r;
  }

  const lastUpdate = (...rs) => {
    const ds = rs.filter(Boolean).map((r) => r.updatedAt).filter(Boolean).map((d) => new Date(d).getTime());
    return ds.length ? new Date(Math.max(...ds)).toISOString() : null;
  };

  const builtIns = DEFAULT_TEMPLATES.map((d) => {
    const own = byKey.get(d.key) || {};
    const enBody = own.en?.body ? own.en.body : d.en;
    const hiBody = own.hi?.body ? own.hi.body : d.hi;
    return {
      key: d.key,
      title: d.title,
      description: d.description,
      contexts: d.contexts,
      linkDocument: d.linkDocument,
      isCustom: false,
      placeholders: placeholdersIn(`${enBody}\n${hiBody}`),
      en: { body: enBody, defaultBody: d.en, isEdited: !!own.en?.body },
      hi: {
        body: hiBody,
        defaultBody: d.hi,
        isEdited: !!own.hi?.body,
        enabled: own.hi ? own.hi.enabled !== false : true,
      },
      updatedAt: lastUpdate(own.en, own.hi),
    };
  });

  const custom = [];
  for (const [key, own] of byKey) {
    if (!key.startsWith('custom_') || !own.en) continue;
    const enBody = own.en.body || '';
    const hiBody = own.hi?.body || '';
    custom.push({
      key,
      title: own.en.title || 'Own message',
      description: 'A message your company added',
      contexts: (own.en.contexts || []).filter((c) => CONTEXT_KEYS.includes(c)),
      linkDocument: null,
      isCustom: true,
      placeholders: placeholdersIn(`${enBody}\n${hiBody}`),
      en: { body: enBody, defaultBody: '', isEdited: true },
      hi: { body: hiBody, defaultBody: '', isEdited: !!hiBody, enabled: !!hiBody && own.hi?.enabled !== false },
      updatedAt: lastUpdate(own.en, own.hi),
    });
  }
  custom.sort((a, b) => a.title.localeCompare(b.title));
  return [...builtIns, ...custom];
};

export const listTemplates = async (organization) => {
  const rows = await WhatsAppTemplate.find({ organization }).lean();
  return mergeTemplates(rows);
};

export const getTemplate = async (organization, key) => {
  const list = await listTemplates(organization);
  return list.find((t) => t.key === key) || null;
};

/** The text to use for one message in one language (Hindi falls back to English when off). */
export const pickBody = (template, language) => {
  if (language === 'hi' && template.hi?.enabled && template.hi.body) return { body: template.hi.body, language: 'hi' };
  return { body: template.en.body, language: 'en' };
};

/** Check a text a person typed; returns the cleaned text or throws a plain refusal. */
export const checkBody = (raw, { required = true, what = 'The message' } = {}) => {
  const body = plainText(raw).trim();
  if (!body) {
    if (required) throw refuse(`${what} cannot be empty.`);
    return '';
  }
  if (body.length > MAX_TEMPLATE_LENGTH) {
    throw refuse(`${what} is too long. Please keep it under ${MAX_TEMPLATE_LENGTH} characters.`);
  }
  const unknown = unknownPlaceholders(body);
  if (unknown.length) {
    throw refuse(
      `We do not know these fill-in words: ${unknown.map((k) => `{${k}}`).join(', ')}. Please use the words from the list.`
    );
  }
  return body;
};

const checkContexts = (contexts) => {
  const list = Array.isArray(contexts) ? contexts.filter((c) => CONTEXT_KEYS.includes(c)) : [];
  if (list.length === 0) throw refuse('Please choose where this message is used.');
  return [...new Set(list)].slice(0, 3);
};

const checkTitle = (title) => {
  const t = plainText(title).trim();
  if (!t) throw refuse('Please give the message a name.');
  if (t.length > 80) throw refuse('Please keep the name under 80 characters.');
  return t;
};

const upsertRow = (organization, key, language, set) =>
  WhatsAppTemplate.findOneAndUpdate(
    { organization, key, language },
    { $set: set, $setOnInsert: { organization, key, language } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

/**
 * Save a company's change to a message. Body (any part):
 *   { en: { body }, hi: { body, enabled }, title, contexts }  (title/contexts: own messages only)
 */
export const saveTemplate = async (organization, key, input = {}, userId) => {
  const builtIn = findDefaultTemplate(key);
  const existing = builtIn ? null : await getTemplate(organization, key);
  if (!builtIn && !existing) throw refuse('We could not find that message.', 404);

  if (builtIn) {
    if (input.en && Object.prototype.hasOwnProperty.call(input.en, 'body')) {
      const body = checkBody(input.en.body, { what: 'The English text' });
      // Saving exactly the starting text = no change of our own.
      await upsertRow(organization, key, 'en', { body: body === builtIn.en ? '' : body, enabled: true, updatedBy: userId });
    }
    if (input.hi) {
      const set = { updatedBy: userId };
      if (Object.prototype.hasOwnProperty.call(input.hi, 'body')) {
        const body = checkBody(input.hi.body, { required: false, what: 'The Hindi text' });
        set.body = body === builtIn.hi ? '' : body;
      }
      if (Object.prototype.hasOwnProperty.call(input.hi, 'enabled')) set.enabled = input.hi.enabled !== false;
      await upsertRow(organization, key, 'hi', set);
    }
  } else {
    const enSet = { updatedBy: userId, isCustom: true };
    if (input.en && Object.prototype.hasOwnProperty.call(input.en, 'body')) {
      enSet.body = checkBody(input.en.body, { what: 'The English text' });
    }
    if (Object.prototype.hasOwnProperty.call(input, 'title')) enSet.title = checkTitle(input.title);
    if (Object.prototype.hasOwnProperty.call(input, 'contexts')) enSet.contexts = checkContexts(input.contexts);
    await upsertRow(organization, key, 'en', enSet);
    if (input.hi) {
      const set = { updatedBy: userId, isCustom: true };
      if (Object.prototype.hasOwnProperty.call(input.hi, 'body')) {
        set.body = checkBody(input.hi.body, { required: false, what: 'The Hindi text' });
      }
      if (Object.prototype.hasOwnProperty.call(input.hi, 'enabled')) set.enabled = input.hi.enabled !== false;
      await upsertRow(organization, key, 'hi', set);
    }
  }
  return getTemplate(organization, key);
};

/** Put back the starting text (one language, or both). */
export const resetTemplate = async (organization, key, language) => {
  if (!findDefaultTemplate(key)) throw refuse('Only the built-in messages have a starting text.', 400);
  const langs = language === 'en' || language === 'hi' ? [language] : ['en', 'hi'];
  await WhatsAppTemplate.deleteMany({ organization, key, language: { $in: langs } });
  return getTemplate(organization, key);
};

/** Add the company's own message. */
export const createCustomTemplate = async (organization, input = {}, userId) => {
  const title = checkTitle(input.title);
  const contexts = checkContexts(input.contexts);
  const enBody = checkBody(input.en?.body, { what: 'The English text' });
  const hiBody = input.hi ? checkBody(input.hi.body, { required: false, what: 'The Hindi text' }) : '';
  const count = await WhatsAppTemplate.countDocuments({ organization, isCustom: true, language: 'en' });
  if (count >= 50) throw refuse('You already have 50 messages of your own. Please remove one before adding another.');

  const key = `custom_${crypto.randomBytes(6).toString('hex')}`;
  await WhatsAppTemplate.create({
    organization, key, language: 'en', body: enBody, isCustom: true, title, contexts, updatedBy: userId,
  });
  if (hiBody) {
    await WhatsAppTemplate.create({
      organization, key, language: 'hi', body: hiBody, isCustom: true,
      enabled: input.hi?.enabled !== false, updatedBy: userId,
    });
  }
  return getTemplate(organization, key);
};

export const deleteCustomTemplate = async (organization, key) => {
  if (!String(key).startsWith('custom_')) throw refuse('Built-in messages cannot be removed. You can change their text instead.');
  const res = await WhatsAppTemplate.deleteMany({ organization, key });
  if (!res.deletedCount) throw refuse('We could not find that message.', 404);
};

// ─── Settings ────────────────────────────────────────────────────────────────

export const getSettings = async (organization) => {
  const s = await WhatsAppSettings.findOne({ organization }).lean();
  return {
    linkValidityDays: s?.linkValidityDays || DEFAULT_LINK_VALIDITY_DAYS,
    defaultLanguage: s?.defaultLanguage === 'hi' ? 'hi' : 'en',
    projectLocations: (s?.projectLocations || []).filter((p) => p.project && p.link),
  };
};

export const saveSettings = async (organization, input = {}, userId, { validProjectIds = null } = {}) => {
  const set = { updatedBy: userId };
  if (Object.prototype.hasOwnProperty.call(input, 'linkValidityDays')) {
    const days = Number(input.linkValidityDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw refuse('Share links can work for 1 to 365 days. Please choose a number in that range.');
    }
    set.linkValidityDays = days;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'defaultLanguage')) {
    if (!['en', 'hi'].includes(input.defaultLanguage)) throw refuse('Please choose English or Hindi.');
    set.defaultLanguage = input.defaultLanguage;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'projectLocations')) {
    if (!Array.isArray(input.projectLocations)) throw refuse('Please send the site location links as a list.');
    const seen = new Set();
    const list = [];
    for (const item of input.projectLocations.slice(0, 500)) {
      const project = String(item?.project?._id || item?.project || '');
      const link = plainText(item?.link).trim();
      if (!project || !link || seen.has(project)) continue;
      if (!/^[a-f0-9]{24}$/i.test(project)) continue;
      if (validProjectIds && !validProjectIds.has(project)) continue;
      if (!/^https?:\/\/[^\s<>"]{3,}$/i.test(link) || link.length > 500) {
        throw refuse('A site location link must be a web address starting with https://');
      }
      seen.add(project);
      list.push({ project, link });
    }
    set.projectLocations = list;
  }
  await WhatsAppSettings.findOneAndUpdate(
    { organization },
    { $set: set, $setOnInsert: { organization } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return getSettings(organization);
};

export { labelOf };
