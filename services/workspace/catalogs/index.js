// File: services/workspace/catalogs/index.js
// Description: Catalog registry. Maps a module key -> its CatalogModule. Leads
// is wired in this region; sales/payments/tasks/channelPartners are added by
// their owning regions (import their catalog and add a line below).
//
// Shared type shapes (JSDoc, for editor help only — this is plain ESM):
//
// @typedef {Object} FieldDescriptor
// @property {string} key
// @property {string} label
// @property {'string'|'number'|'date'|'enum'|'ref'|'boolean'} type
// @property {string[]} operators
// @property {string[]} [enumValues]
// @property {boolean} displayable
// @property {boolean} [defaultColumn]
// @property {boolean} [derived]
// @property {() => object[]} [addFields]   aggregation stages for a derived field
// @property {(op: string, value: *, viewerCtx: object) => object} toMatch
//
// @typedef {Object} CatalogModule
// @property {string} module
// @property {string} label
// @property {string} baseModel
// @property {FieldDescriptor[]} fields
// @property {string} [projectField]   field the global project switcher narrows on
// @property {string[]} [listFields]   plain fields every list row carries besides its columns
// @property {(viewerCtx: object) => object|Promise<object>} scope

import { leadsCatalog } from './leadsCatalog.js';
import salesCatalog from './salesCatalog.js';
import paymentsCatalog from './paymentsCatalog.js';
import tasksCatalog from './tasksCatalog.js';
import channelPartnersCatalog from './channelPartnersCatalog.js';
import projectsCatalog from './projectsCatalog.js';
import supportTicketsCatalog from './supportTicketsCatalog.js';

const REGISTRY = {
  leads: leadsCatalog,
  sales: salesCatalog,
  payments: paymentsCatalog,
  tasks: tasksCatalog,
  channelPartners: channelPartnersCatalog,
  projects: projectsCatalog,
  supportTickets: supportTicketsCatalog,
};

/** @returns {string[]} the module keys currently wired into the registry. */
export const listCatalogModules = () => Object.keys(REGISTRY);

/**
 * Resolve a module's catalog.
 * @param {string} module One of the registered module keys.
 * @returns {CatalogModule}
 * @throws if module is missing or not registered.
 */
export const getCatalog = (module) => {
  if (!module) throw new Error('module is required');
  const catalog = REGISTRY[module];
  if (!catalog) throw new Error(`Unknown or unregistered module: ${module}`);
  return catalog;
};

export default getCatalog;
