/**
 * DataStore object (advanced), ADSO.
 *
 * A create is complete in one call: the empty shell is created by the legacy create
 * path, then fields, keys and settings are written with one PUT and the object is left locked
 * for the activation that follows. Status is reported from objectStatus, never from the version
 * of the document, which is always M (lesson of patch 0002).
 */
import { MEDIA_TYPES, bwSeg, createClientFromEnv, freshRead, type BwClient } from '../bw/client.js';
import { validateArgs } from '../format/validate.js';
import {
  adsoAccept,
  adsoTypeCandidates,
  buildAdsoElement,
  bwCreateAdso,
  injectElement,
  adsoLabelRaw,
  removeElement,
  setAdsoLabel,
  setRootAttr,
  typePresets,
} from '../legacy/adso.js';
import { parseInfoObjectProps } from '../legacy/infoobject.js';
import { parseIobj } from './iobj.js';
import { ToolError } from '../format/errors.js';
import { bwDelete } from '../legacy/delete.js';
import { planningPart } from './planning.js';
import { bwGetPushSchema } from '../legacy/push.js';
import type { JsonObject } from '../catalog/tools.js';
import {
  FIELD_PROPERTIES,
  checkFieldEntries,
  checkFieldProperties,
  editField,
  entryName,
  pureFieldElement,
  type FieldEntry,
  type FieldProps,
} from './adso-fields.js';
import {
  documentStatus,
  isNotFound,
  locationFromXml,
  statusText,
  xmlDecode,
  xmlEscape,
  type ObjectAdapter,
  type ObjectRef,
  type Spec,
  type WriteAction,
} from './adapter.js';
import { isHeadPart, objectHead, objectRef } from '../format/structured.js';
import { bwMoveObject } from '../legacy/infoarea.js';

/**
 * What each preset allows, determined on a BW/4HANA 2.0 system: a key is required where
 * "Activate/Compress Data" is set without "All characteristics are key", not allowed for an
 * inbound-only staging ADSO and a data mart ADSO, optional with direct update. Only the presets
 * a query can read are PartProviders of a CompositeProvider.
 */
export const PRESET_RULES: Record<string, { key: 'required' | 'forbidden' | 'optional'; partProvider: boolean }> = {
  standard: { key: 'required', partProvider: true },
  staging_inbound_only: { key: 'forbidden', partProvider: false },
  staging_compress: { key: 'required', partProvider: false },
  staging_reporting: { key: 'required', partProvider: true },
  datamart: { key: 'forbidden', partProvider: true },
  direct_update: { key: 'optional', partProvider: true },
};

const ALTERNATIVE_KEYED = 'standard, staging_compress, staging_reporting or direct_update';
const PART_PROVIDER_PRESETS = Object.keys(PRESET_RULES).filter((p) => PRESET_RULES[p].partProvider);

/** The problem of a preset with a key list, or undefined. */
export function keyProblem(preset: string, keys: string[]): string | undefined {
  const rule = PRESET_RULES[preset];
  if (!rule) return undefined;
  if (rule.key === 'forbidden' && keys.length > 0) {
    return `keys: an ADSO with preset ${preset} cannot have a key (${preset === 'datamart' ? 'all characteristics are key' : '"Activate/Compress Data" is not set'}); leave keys out or use preset ${ALTERNATIVE_KEYED}`;
  }
  if (rule.key === 'required' && keys.length === 0) {
    return `keys: an ADSO with preset ${preset} needs a key; give keys, or use preset direct_update, datamart or staging_inbound_only for an ADSO without key`;
  }
  return undefined;
}

/** Why an ADSO with these presets cannot be an input of a CompositeProvider, or undefined. */
export function partProviderProblem(name: string, presets: string[]): string | undefined {
  if (presets.length === 0 || presets.some((p) => PRESET_RULES[p]?.partProvider !== false)) return undefined;
  return `ADSO ${name} (preset ${presets.join(' or ')}) cannot be an input of a CompositeProvider; use an ADSO with preset ${PART_PROVIDER_PRESETS.join(', ')}`;
}

/** The presets of an existing ADSO, or undefined when it does not exist. */
export async function adsoPresets(name: string): Promise<string[] | undefined> {
  try {
    return parseAdso(name, (await readDoc(name)).xml).presets;
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

const PRESETS = Object.keys(typePresets);
const NAMES = { type: 'array', items: { type: 'string' } };

/** InfoObject names or field objects; the objects are checked by checkFieldEntries. */
const FIELDS = { type: 'array', items: {} };
const COPY_FROM: JsonObject = {
  type: 'object',
  properties: { type: { type: 'string', enum: ['ADSO', 'RSDS'] }, name: { type: 'string' }, source_system: { type: 'string' } },
  required: ['type', 'name'],
  additionalProperties: false,
};
/** Single ADSO flags beyond the presets; each maps to one attribute of the document root. */
const SETTING_ATTR: Record<string, string> = {
  change_log: 'writeChangelog',
  unique_records: 'uniqueDataRecords',
  snapshot: 'snapShotScenario',
  planning: 'planningMode',
};
/** Flags only the standard type can carry. */
const STANDARD_ONLY = ['writeChangelog', 'snapShotScenario', 'uniqueDataRecords'];

/** The problem of settings that need the standard type, for the given preset, or undefined. */
export function settingsProblem(preset: string, settings: unknown): string | undefined {
  if (preset === 'standard' || !settings || typeof settings !== 'object') return undefined;
  const on = Object.entries(settings as Record<string, unknown>)
    .filter(([k, v]) => v === true && STANDARD_ONLY.includes(SETTING_ATTR[k] ?? ''))
    .map(([k]) => k);
  return on.length ? `settings: ${on.join(', ')} only for preset standard, not ${preset}` : undefined;
}

const SETTINGS: JsonObject = {
  type: 'object',
  properties: Object.fromEntries(Object.keys(SETTING_ATTR).map((k) => [k, { type: 'boolean' }])),
  additionalProperties: false,
};
const CREATE: JsonObject = {
  type: 'object',
  properties: {
    description: { type: 'string' },
    info_area: { type: 'string' },
    preset: { type: 'string', enum: PRESETS },
    fields: FIELDS,
    keys: NAMES,
    partitioning: {
      type: 'object',
      properties: {
        field: { type: 'string' },
        ranges: { type: 'array', items: { type: 'object', properties: { low: { type: 'string' }, high: { type: 'string' } }, required: ['low', 'high'], additionalProperties: false } },
      },
      required: ['field', 'ranges'],
      additionalProperties: false,
    },
    write_interface: { type: 'boolean' },
    field_properties: FIELD_PROPERTIES,
    settings: SETTINGS,
    copy_from: COPY_FROM,
  },
  required: ['description', 'info_area'],
  additionalProperties: false,
};
const UPDATE: JsonObject = {
  type: 'object',
  properties: {
    description: { type: 'string' },
    preset: { type: 'string', enum: PRESETS },
    fields: { ...FIELDS, minItems: 1 },
    fields_add: FIELDS,
    fields_remove: NAMES,
    keys: NAMES,
    partitioning: {
      type: 'object',
      properties: {
        field: { type: 'string' },
        ranges: { type: 'array', items: { type: 'object', properties: { low: { type: 'string' }, high: { type: 'string' } }, required: ['low', 'high'], additionalProperties: false } },
      },
      required: ['field', 'ranges'],
      additionalProperties: false,
    },
    write_interface: { type: 'boolean' },
    field_properties: FIELD_PROPERTIES,
    settings: SETTINGS,
    info_area: { type: 'string' },
  },
  additionalProperties: false,
};

export interface AdsoField {
  name: string;
  infoObject?: string;
  kind: 'CHA' | 'KYF' | 'pure';
  dataType: string;
  length?: number;
  precision?: number;
  scale?: number;
  currency?: string;
  /** Field holding the currency or unit of this key figure. */
  reference?: string;
  aggregation?: string;
  label: string;
  group?: string;
  /** SID determination: S when loading, R at query runtime, N none (fields without InfoObject). */
  sidMode?: string;
}

/** One range of a static range partitioning. */
export interface AdsoPartition {
  field: string;
  low: string;
  high: string;
}

export interface AdsoModel {
  name: string;
  label: string;
  infoArea?: string;
  package?: string;
  status?: string;
  presets: string[];
  writeInterface: boolean;
  flags: Record<string, string>;
  fields: AdsoField[];
  keys: string[];
  groups: string[];
  tables: string[];
  partitions: AdsoPartition[];
}

const FLAG_NAMES = ['activateData', 'writeChangelog', 'isReportingObject', 'cubeDeltaOnly', 'directUpdate', 'noAqDeletion', 'uniqueDataRecords', 'snapShotScenario', 'planningMode', 'pushMode'];

export function parseAdso(name: string, xml: string): AdsoModel {
  const root = xml.match(/<adso:dataStore\b[^>]*>/)?.[0] ?? '';
  const attr = (src: string, a: string) => src.match(new RegExp(`\\b${a}="([^"]*)"`))?.[1];
  const flags: Record<string, string> = {};
  for (const f of FLAG_NAMES) {
    const v = attr(root, f);
    if (v !== undefined) flags[f] = v;
  }
  const fields: AdsoField[] = [];
  for (const m of xml.matchAll(/<element\b([^>]*)>([\s\S]*?)<\/element>/g)) {
    const [, attrs, body] = m;
    const inline = body.match(/<inlineType\b[^>]*>/)?.[0] ?? '';
    const num = (a: string) => (attr(inline, a) !== undefined ? Number(attr(inline, a)) : undefined);
    const objectType = body.match(/<consumptionViewProperties\b[^>]*\bobjectType="([^"]*)"/)?.[1];
    const infoObject = attr(attrs, 'infoObjectName');
    fields.push({
      name: attr(attrs, 'name') ?? '',
      infoObject,
      kind: !infoObject ? 'pure' : objectType === 'KYF' || attr(inline, 'semanticType') === 'amount' ? 'KYF' : 'CHA',
      dataType: attr(inline, 'name') ?? '',
      length: num('length'),
      precision: num('precision'),
      scale: num('scale'),
      currency: body.match(/<fixed(?:Currency|Unit)>([^<]+)<\/fixed(?:Currency|Unit)>/)?.[1],
      reference: body.match(/<unitCurrencyElement>[^<]*?([A-Z0-9_]+)<\/unitCurrencyElement>/)?.[1],
      aggregation: attr(attrs, 'aggregationBehavior'),
      // A label of the ADSO's own (field properties) wins over the InfoObject text.
      label: xmlDecode(
        body.match(/<localProperties\b[^>]*>\s*<descriptions\b[^>]*\blabel="([^"]*)"/)?.[1] ??
          body.match(/<endUserTexts\b[^>]*\blabel="([^"]*)"/)?.[1] ??
          '',
      ),
      group: attr(attrs, 'dimension')?.replace(/^#\/\/\//, '').replace(/§$/, ''),
      sidMode: attr(attrs, 'sidDeterminationMode'),
    });
  }
  const loc = locationFromXml(xml);
  return {
    name: name.toUpperCase(),
    label: xmlDecode(adsoLabelRaw(xml)),
    infoArea: loc.infoArea,
    package: loc.package,
    status: documentStatus(xml),
    presets: adsoTypeCandidates(root),
    writeInterface: flags.pushMode === 'true',
    flags,
    fields,
    keys: [...xml.matchAll(/<keyElement>[^<]*?([A-Z0-9_/]+)<\/keyElement>/g)].map((k) => k[1].replace(/^.*\//, '')),
    groups: [...xml.matchAll(/<dimension\b[^>]*\bname="([^"]+)"/g)].map((d) => d[1]),
    tables: [...xml.matchAll(/<tables\b[^>]*\btableName="([^"]+)"[^>]*\btableType="([^"]+)"/g)].map((t) => `${t[1]} (${t[2]})`),
    partitions: partitionsOf(xml),
  };
}

function fieldType(f: AdsoField): string {
  const size =
    f.length !== undefined ? ` ${f.length}${f.dataType === 'DEC' && f.precision ? `,${f.precision}` : ''}` : f.precision !== undefined ? ` ${f.precision}${f.scale !== undefined ? `,${f.scale}` : ''}` : '';
  const extra = [
    f.currency ?? (f.reference ? `→ ${f.reference}` : undefined),
    f.kind !== 'CHA' && f.aggregation && f.aggregation !== 'NONE' ? f.aggregation : undefined,
  ].filter(Boolean);
  return `${f.dataType}${size}${extra.length ? ` ${extra.join(' · ')}` : ''}`;
}

export function summarizeAdso(m: AdsoModel, detail: 'summary' | 'full', part?: string): string {
  const head = `ADSO ${m.name} "${m.label}" · ${statusText(m.status)} · ${m.presets.join(' or ')}${m.writeInterface ? ' · write interface' : ''}${m.flags.planningMode === 'true' ? ' · planning' : ''} · InfoArea ${m.infoArea ?? '?'} · package ${m.package ?? '?'}`;
  const keys = new Set(m.keys);
  const fieldLines = () => {
    const n = Math.max(4, ...m.fields.map((f) => f.name.length));
    const t = Math.max(4, ...m.fields.map((f) => fieldType(f).length));
    return m.fields.map(
      (f) =>
        `  ${keys.has(f.name) ? '*' : ' '} ${f.name.padEnd(n)}  ${fieldType(f).padEnd(t)}  ${f.label}${f.kind === 'pure' ? ' (field)' : ''}${detail === 'full' && f.group ? `  [group ${f.group}]` : ''}${f.sidMode === 'R' ? '  [SIDs at query runtime]' : ''}`.trimEnd(),
    );
  };
  const p = part?.toLowerCase();
  if (p === 'keys') return `${head}\nKey: ${m.keys.join(', ') || 'none'}`;
  if (p === 'settings') return `${head}\n${Object.entries(m.flags).map(([k, v]) => `${k}=${v}`).join(' ')}`;
  const lines = [head, `Fields (${m.fields.length}, key marked *):`, ...fieldLines()];
  if (p === 'fields') return lines.join('\n');
  if (m.partitions.length) lines.push(`Partitions on ${m.partitions[0]!.field}: ${m.partitions.map((x) => `${x.low}..${x.high}`).join(', ')}`);
  if (detail === 'full') {
    lines.push(`Settings: ${Object.entries(m.flags).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    lines.push(`Field groups: ${m.groups.join(', ') || 'none'}`);
    if (m.tables.length > 0) lines.push(`Tables: ${m.tables.join(', ')}`);
  }
  return lines.join('\n');
}

async function readDoc(name: string): Promise<{ xml: string; timestamp?: string }> {
  const r = await freshRead(`/sap/bw/modeling/adso/${bwSeg(name.toLowerCase())}/m`, adsoAccept());
  return { xml: r.body, timestamp: r.headers['timestamp'] ?? r.headers['TIMESTAMP'] };
}

const upper = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).toUpperCase()) : []);

/** `fields` entries as given: InfoObject names upper-cased, field objects with an upper-case name. */
function entriesOf(v: unknown): FieldEntry[] {
  if (!Array.isArray(v)) return [];
  return v.map((e) => (typeof e === 'string' ? e.toUpperCase() : ({ ...(e as object), name: entryName(e) } as FieldEntry)));
}

function partitioningOf(v: unknown): Desired['partitioning'] {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as JsonObject;
  return { field: String(o.field), ranges: (Array.isArray(o.ranges) ? (o.ranges as JsonObject[]) : []).map((r) => ({ low: String(r.low), high: String(r.high) })) };
}

function propsOf(v: unknown): (FieldProps & { field: string })[] {
  if (!Array.isArray(v)) return [];
  return (v as JsonObject[]).map((p) => ({
    field: String(p.field).toUpperCase(),
    ...(typeof p.label === 'string' ? { label: p.label } : {}),
    ...(typeof p.group === 'string' ? { group: p.group } : {}),
    ...(typeof p.aggregation === 'string' ? { aggregation: p.aggregation } : {}),
    ...(typeof p.currency === 'string' ? { currency: p.currency } : {}),
    ...(typeof p.unit === 'string' ? { unit: p.unit } : {}),
    ...(typeof p.reference === 'string' ? { reference: p.reference } : {}),
    ...(p.sid === 'load' || p.sid === 'reporting' ? { sid: p.sid } : {}),
  }));
}

interface Desired {
  fields?: FieldEntry[];
  add?: FieldEntry[];
  remove?: string[];
  props?: (FieldProps & { field: string })[];
  settings?: Record<string, boolean>;
  keys?: string[];
  label?: string;
  preset?: string;
  writeInterface?: boolean;
  partitioning?: { field: string; ranges: { low: string; high: string }[] };
}

/** The static range partitions of the document. */
function partitionsOf(xml: string): AdsoPartition[] {
  const seen = new Set<string>();
  const out: AdsoPartition[] = [];
  for (const m of xml.matchAll(/<partitioningCriteria\b[^>]*>/g)) {
    const a = (n: string) => m[0].match(new RegExp(`\\b${n}="([^"]*)"`))?.[1] ?? '';
    const p = { field: a('field').replace(/^#\/\/\//, ''), low: a('rangeLow'), high: a('rangeHigh') };
    const k = `${a('partitionNumber')}|${p.low}|${p.high}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(p);
    }
  }
  return out;
}

/**
 * Write a static range partitioning: one <partitioningCriteria> per range, after the field
 * groups. An empty list removes the partitioning. Bounds are given in internal format.
 */
export function setPartitioning(xml: string, field: string, ranges: { low: string; high: string }[]): string {
  let out = xml.replace(/<partitioningCriteria\b[^>]*\/>/g, '');
  if (!ranges.length) return out;
  const f = field.toUpperCase();
  const block = ranges
    .map((r, i) => `<partitioningCriteria field="#///${f}" partitionNumber="${i + 1}" rangeLow="${xmlEscape(r.low)}" intLowValue="${xmlEscape(r.low)}" rangeHigh="${xmlEscape(r.high)}" intHighValue="${xmlEscape(r.high)}"/>`)
    .join('');
  const dims = [...out.matchAll(/<dimension\b[^>]*\/>|<dimension\b[^>]*>[\s\S]*?<\/dimension>/g)];
  const last = dims[dims.length - 1];
  if (last) {
    const at = (last.index ?? 0) + last[0].length;
    return out.slice(0, at) + block + out.slice(at);
  }
  return out.includes('<tables') ? out.replace('<tables', `${block}<tables`) : out.replace('</adso:dataStore>', `${block}</adso:dataStore>`);
}

/** What an InfoObject field needs in the same ADSO: its compounding parents and its unit characteristic. */
export type FieldNeeds = (iobj: string) => Promise<{ compound: string[]; unit?: string }>;

function needsReader(): FieldNeeds {
  const cache = new Map<string, Promise<{ compound: string[]; unit?: string }>>();
  return (name) => {
    if (!cache.has(name)) {
      cache.set(
        name,
        freshRead(`/sap/bw/modeling/iobj/${bwSeg(name.toLowerCase())}/a`, MEDIA_TYPES['iobj'])
          .then((r) => {
            const m = parseIobj(name, r.body);
            return { compound: m.compound.map((c) => c.toUpperCase()), ...(m.unitCharacteristic ? { unit: m.unitCharacteristic.toUpperCase() } : {}) };
          })
          .catch(() => ({ compound: [] })),
      );
    }
    return cache.get(name)!;
  };
}

/**
 * The InfoObject fields with what they need: compounding parents (before them, and in the key
 * when they are key fields) and the unit or currency characteristic of a key figure. Fields the
 * ADSO has already count as present.
 */
export async function withRequiredFields(
  entries: FieldEntry[],
  keys: string[] | undefined,
  present: Set<string>,
  needs: FieldNeeds,
): Promise<{ entries: FieldEntry[]; keys: string[] | undefined; added: string[] }> {
  const out: FieldEntry[] = [];
  const added: string[] = [];
  const has = (n: string) => present.has(n) || out.some((e) => entryName(e) === n);
  const parentsOf = async (n: string): Promise<string[]> => {
    const all: string[] = [];
    for (const p of (await needs(n)).compound) all.push(...(await parentsOf(p)), p);
    return [...new Set(all)];
  };
  const given = new Set(entries.map(entryName));
  // One read per InfoObject, in parallel; the reader caches them for the walk below.
  await Promise.all([...entries.filter((e): e is string => typeof e === 'string'), ...(keys ?? [])].map((n) => needs(n)));
  for (const e of entries) {
    if (typeof e === 'string') {
      const need = await needs(e);
      for (const p of [...(await parentsOf(e)), ...(need.unit ? [need.unit] : [])]) {
        if (!has(p) && !given.has(p)) {
          out.push(p);
          added.push(p);
        } else if (!has(p) && given.has(p)) {
          out.push(entries.find((x) => entryName(x) === p)!);
        }
      }
    }
    if (!out.some((x) => entryName(x) === entryName(e))) out.push(e);
  }
  let newKeys = keys;
  if (keys) {
    newKeys = [];
    for (const k of keys) {
      for (const p of await parentsOf(k)) if (!newKeys.includes(p)) newKeys.push(p);
      if (!newKeys.includes(k)) newKeys.push(k);
    }
  }
  return { entries: out, keys: newKeys, added };
}

/** Apply the desired state to the document; returns the new document and what changed. */
async function applyDesired(
  name: string,
  xml: string,
  d: Desired,
  reader: () => Pick<BwClient, 'get'> = createClientFromEnv,
): Promise<{ xml: string; notes: string[] }> {
  const current = parseAdso(name, xml);
  const present = new Set(current.fields.map((f) => f.name));
  const notes: string[] = [];
  let out = xml;

  // Entries are InfoObject names or field objects; the objects of new fields are kept by name.
  const entries = new Map<string, FieldEntry>();
  for (const e of [...(d.fields ?? []), ...(d.add ?? [])]) entries.set(entryName(e), e);
  const target = d.fields
    ? d.fields.map(entryName)
    : [...[...present].filter((f) => !(d.remove ?? []).includes(f)), ...(d.add ?? []).map(entryName).filter((f) => !present.has(f))];
  const toRemove = [...present].filter((f) => !target.includes(f));
  const toAdd = target.filter((f) => !present.has(f));
  for (const f of toRemove) {
    out = removeElement(out, f);
    // A removed field takes its partition criteria along.
    out = out.replace(new RegExp(`<partitioningCriteria\\b[^>]*\\bfield="#///${f}"[^>]*/>`, 'g'), '');
  }
  const props: (FieldProps & { field: string })[] = [];
  if (toAdd.length > 0) {
    // One fresh reader for all InfoObjects: objects written earlier in this call through the
    // shared client could otherwise be served from a stale session buffer.
    const iobjReader = reader();
    for (const f of toAdd) {
      const e = entries.get(f);
      if (e && typeof e === 'object') {
        out = injectElement(out, pureFieldElement(out, e, current.name));
        if (e.currency || e.unit || e.reference) props.push({ field: f, currency: e.currency, unit: e.unit, reference: e.reference });
        continue;
      }
      const iobj = await iobjReader.get(`/sap/bw/modeling/iobj/${bwSeg(f.toLowerCase())}/m?forceCacheUpdate=true`, MEDIA_TYPES['iobj']);
      out = injectElement(out, buildAdsoElement(f, parseInfoObjectProps(iobj.body)));
    }
  }
  const changedProps: string[] = [];
  for (const p of [...props, ...(d.props ?? [])]) {
    const r = editField(out, p.field, p, current.name);
    out = r.xml;
    if (!toAdd.includes(p.field.toUpperCase())) changedProps.push(...r.changed);
  }
  if (toAdd.length) notes.push(`added ${toAdd.join(', ')}`);
  if (toRemove.length) notes.push(`removed ${toRemove.join(', ')}`);
  if (changedProps.length) notes.push(changedProps.join(', '));

  const currentKeys = current.keys.filter((k) => target.includes(k));
  const keys = d.keys ?? currentKeys;
  if (keys.join(',') !== current.keys.join(',')) {
    out = out.replace(/[ \t]*<keyElement>[^<]*<\/keyElement>\n?/g, '');
    if (keys.length > 0) {
      const block = keys.map((k) => `  <keyElement>#///${k}</keyElement>`).join('\n') + '\n';
      out = out.includes('<tlogoProperties') ? out.replace('<tlogoProperties', `${block}  <tlogoProperties`) : out.replace('</adso:dataStore>', `${block}</adso:dataStore>`);
    }
    notes.push(`key ${keys.join('+') || 'none'}`);
  }

  if (d.label !== undefined && d.label !== current.label) {
    out = setAdsoLabel(out, xmlEscape(d.label));
    notes.push('description');
  }
  if (d.preset !== undefined && !current.presets.includes(d.preset)) {
    for (const [a, v] of Object.entries(typePresets[d.preset])) out = setRootAttr(out, a, String(v));
    // Only the standard type has these; left on, BW keeps reading the object as standard.
    if (d.preset !== 'standard') for (const a of STANDARD_ONLY) if (current.flags[a] === 'true') out = setRootAttr(out, a, 'false');
    notes.push(`preset ${d.preset}`);
  }
  for (const [k, v] of Object.entries(d.settings ?? {})) {
    const a = SETTING_ATTR[k];
    if (!a || current.flags[a] === String(v)) continue;
    out = setRootAttr(out, a, String(v));
    notes.push(`${k.replace('_', ' ')} ${v ? 'on' : 'off'}`);
  }
  if (d.partitioning) {
    // BW shows numeric bounds without leading zeros (000001 → 1).
    const norm = (s: string) => (/^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, '') : s);
    const want = d.partitioning.ranges.map((r) => `${norm(r.low)}..${norm(r.high)}`).join(',');
    const have = current.partitions.map((r) => `${norm(r.low)}..${norm(r.high)}`).join(',');
    const field = d.partitioning.field.toUpperCase();
    if (want !== have || (want && current.partitions[0]?.field !== field)) {
      const keysNow = parseAdso(name, out).keys;
      const datamart = parseAdso(name, out).presets.includes('datamart');
      if (want && !datamart && !keysNow.includes(field)) {
        throw new ToolError('validation', `partitioning: ${field} is not a key field of ADSO ${current.name}; partition on a key field (${keysNow.join(', ') || 'no key'}).`);
      }
      out = setPartitioning(out, field, d.partitioning.ranges);
      notes.push(want ? `partitioned on ${field} (${d.partitioning.ranges.length} ranges)` : 'partitioning removed');
    }
  }
  if (d.writeInterface !== undefined && d.writeInterface !== current.writeInterface) {
    out = setRootAttr(out, 'pushMode', String(d.writeInterface));
    notes.push(`write interface ${d.writeInterface ? 'on' : 'off'}`);
  }
  if (out !== xml && !out.includes('snapShotScenario')) {
    out = out.replace('nextRemodelingVersion="1"', 'nextRemodelingVersion="1" snapShotScenario="false"');
  }
  return { xml: out, notes };
}

/** Lock, PUT, keep the lock for the activation. Releases the lock if the PUT fails. */
async function save(client: BwClient, name: string, xml: string, timestamp: string | undefined, transport?: string): Promise<string> {
  const handle = await client.lock('adso', name.toLowerCase());
  try {
    await client.put('adso', name.toLowerCase(), handle, xml, timestamp, transport);
  } catch (err) {
    await client.unlock('adso', name.toLowerCase()).catch(() => undefined);
    throw err;
  }
  return handle;
}

function presetLines(): string[] {
  const key = (p: string) => ({ required: 'key required', forbidden: 'no key', optional: 'key optional' })[PRESET_RULES[p].key];
  return [
    '                   preset          key            input of a CompositeProvider',
    ...Object.keys(PRESET_RULES).map((p) => `                   ${p.padEnd(21)}${key(p).padEnd(15)}${PRESET_RULES[p].partProvider ? 'yes' : 'no'}`),
  ];
}

export const adsoAdapter: ObjectAdapter = {
  type: 'ADSO',
  label: 'DataStore object (advanced)',
  activationType: 'adso',

  describe(action) {
    const lines =
      action === 'create'
        ? [
            'ADSO create spec',
            '  description      text, max 60                      (required)',
            '  info_area        InfoArea name                     (required)',
            '  fields           in order; each an InfoObject name or a field without InfoObject:',
            '                   {name, type, length, precision, scale, label, aggregation, group,',
            '                    currency | unit | reference}',
            '                   type CHAR NUMC DATS TIMS CUKY UNIT LANG DEC CURR QUAN INT1-8 FLTP STRING;',
            '                   CHAR/NUMC need length, DEC precision, CURR/QUAN scale and a currency',
            '                   or unit: fixed (currency "EUR", unit "KG") or reference = the CUKY/UNIT field',
            '  keys             subset of fields (characteristics); empty = no key',
            '  field_properties list of {field, label, group, aggregation, currency | unit | reference, sid};',
            '                   sid load | reporting: SIDs of an InfoObject field when loading or at query runtime',
            '  partitioning     {field (a key field), ranges [{low, high}] in internal format}; ranges [] removes it',
            '                   aggregation only for fields without InfoObject',
            '  settings         {change_log, unique_records, snapshot, planning}: single flags (true | false)',
            '  copy_from        {type: ADSO | RSDS, name, source_system}: take fields, key and settings',
            '                   from a template; fields are then added to the proposed ones',
            `  preset           ${PRESETS.join(' | ')} (default standard)`,
            ...presetLines(),
            '  write_interface  true | false (default false)',
            'group = a field group the ADSO declares (e.g. GROUP1). The ADSO is created with all fields',
            'and the key in one step. InfoObjects created in the',
            'same bw_write call are written and activated first.',
            'Example',
            '  {"action":"create","type":"ADSO","name":"ZSALES01","spec":{"description":"Sales","info_area":"ZSALES","fields":["ZCUSTOMER","ZPRODUCT","ZAMOUNT"],"keys":["ZCUSTOMER","ZPRODUCT"]}}',
          ]
        : [
            'ADSO update spec (only the named properties change)',
            '  description      text, max 60',
            '  fields           complete target list (fields not listed are removed); entries as in create',
            '  fields_add       fields to add (instead of fields); entries as in create',
            '  fields_remove    fields to remove (instead of fields)',
            '  keys             complete key list',
            `  preset           ${PRESETS.join(' | ')}`,
            ...presetLines(),
            '  info_area        moves the ADSO to this InfoArea',
            '  write_interface  true | false',
            '  field_properties list of {field, label, group, aggregation, currency | unit | reference, sid};',
            '                   sid load | reporting: SIDs of an InfoObject field when loading or at query runtime',
            '  partitioning     {field (a key field), ranges [{low, high}] in internal format}; ranges [] removes it',
            '                   aggregation only for fields without InfoObject',
            '  settings         {change_log, unique_records, snapshot, planning}',
            'Changing fields of an ADSO with data may require remodeling; BW reports this on activation.',
            'Example',
            '  {"action":"update","type":"ADSO","name":"ZSALES01","spec":{"fields_add":["ZREGION",{"name":"DOCNO","type":"CHAR","length":10,"label":"Document"}]}}',
          ];
    return lines.join('\n');
  },

  check(action: WriteAction, name: string, spec: Spec | undefined) {
    if (action === 'delete') return [];
    const s = spec ?? {};
    const errors = validateArgs(action === 'create' ? CREATE : UPDATE, s).errors;
    if (action === 'create' && !/^[A-Z][A-Z0-9_]{1,8}$/i.test(name)) errors.push('name: 2–9 characters A–Z, 0–9, _, starting with a letter');
    if (typeof s.description === 'string' && s.description.length > 60) errors.push('description: at most 60 characters');
    if (s.fields !== undefined && (s.fields_add !== undefined || s.fields_remove !== undefined)) errors.push('fields: use either fields or fields_add/fields_remove');
    if (action === 'create' && s.fields === undefined && s.copy_from === undefined) errors.push('fields: required unless copy_from is given');
    const cf = s.copy_from as JsonObject | undefined;
    if (cf?.type === 'RSDS' && !cf.source_system) errors.push('copy_from.source_system: required for a DataSource');
    checkFieldEntries(s.fields, 'fields', errors);
    checkFieldEntries(s.fields_add, 'fields_add', errors);
    checkFieldProperties(s.field_properties, errors);
    const fields = (Array.isArray(s.fields) ? s.fields : []).map(entryName);
    if (s.keys !== undefined && s.fields !== undefined && !cf) {
      for (const k of upper(s.keys)) if (!fields.includes(k)) errors.push(`keys: ${k} is not in fields`);
    }
    if (new Set(fields).size !== fields.length) errors.push('fields: duplicate names');
    // Key rules of the preset, where the spec says both (a copy takes its key from the template).
    const preset = typeof s.preset === 'string' ? s.preset : action === 'create' && !cf ? 'standard' : undefined;
    if (preset && (s.keys !== undefined || (action === 'create' && !cf))) {
      const p = keyProblem(preset, upper(s.keys));
      if (p) errors.push(p);
    }
    const sp = preset && settingsProblem(preset, s.settings);
    if (sp) errors.push(sp);
    return errors;
  },

  async preflight(_client, action, name, spec) {
    // An update that changes keys or preset without naming the other, or settings that need the
    // standard type without a preset: check against the ADSO.
    if (action !== 'update' || !spec) return [];
    const keyCheck = (spec.keys === undefined) !== (spec.preset === undefined);
    const settingsCheck = spec.preset === undefined && settingsProblem('other', spec.settings) !== undefined;
    if (!keyCheck && !settingsCheck) return [];
    try {
      const m = parseAdso(name, (await readDoc(name)).xml);
      if (settingsCheck && !m.presets.includes('standard')) return [settingsProblem(m.presets[0]!, spec.settings)!];
      if (!keyCheck) return [];
      const presets = typeof spec.preset === 'string' ? [spec.preset] : m.presets;
      const keys = spec.keys !== undefined ? upper(spec.keys) : m.keys;
      const problems = presets.map((p) => keyProblem(p, keys));
      return problems.every(Boolean) ? [problems[0]!] : [];
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
  },

  dependsOn(action, _name, spec) {
    if (action === 'delete' || !spec) return [];
    const refs: ObjectRef[] = [];
    if (typeof spec.info_area === 'string') refs.push({ type: 'AREA', name: spec.info_area.toUpperCase() });
    for (const e of [...entriesOf(spec.fields), ...entriesOf(spec.fields_add)]) if (typeof e === 'string') refs.push({ type: 'IOBJ', name: e });
    const cf = spec.copy_from as JsonObject | undefined;
    if (cf && (cf.type === 'ADSO' || cf.type === 'RSDS')) refs.push({ type: cf.type, name: String(cf.name).toUpperCase() });
    return refs;
  },

  targetInfoArea(_name, spec) {
    return typeof spec.info_area === 'string' ? spec.info_area.toUpperCase() : undefined;
  },

  async locate(_client, name) {
    try {
      return locationFromXml((await readDoc(name)).xml);
    } catch (err) {
      if (isNotFound(err)) return { exists: false };
      throw err;
    }
  },

  async read(_client, name, { detail, part }) {
    const { xml } = await readDoc(name);
    if (detail === 'raw') return xml;
    const m = parseAdso(name, xml);
    const headPart = isHeadPart(part);
    if (headPart) {
      const text = summarizeAdso(m, detail === 'full' ? 'full' : 'summary', 'keys');
      return {
        text: headPart === 'head' ? text.split('\n')[0] : text,
        structured: objectHead(objectRef('ADSO', m.name), { status: m.status, description: m.label, infoArea: m.infoArea, package: m.package, keys: m.keys }),
      };
    }
    if (part?.toLowerCase() === 'push_schema') {
      const text = await bwGetPushSchema(_client, name);
      const { parsePushSchema, summarizePushSchema } = await import('../tools/runtime.js');
      try {
        return summarizePushSchema(name, parsePushSchema(text));
      } catch {
        return text;
      }
    }
    if (part?.toLowerCase() === 'planning') {
      const head = summarizeAdso(m, detail, 'keys').split('\n')[0];
      if (m.flags.planningMode !== 'true') return `${head}\nNot planning-enabled (settings.planning false), so it has no planning properties.`;
      return `${head}\n${await planningPart(_client, name)}`;
    }
    return summarizeAdso(m, detail, part);
  },

  async create(name, spec, ctx) {
    const preset = typeof spec.preset === 'string' ? spec.preset : 'standard';
    const cf = spec.copy_from as JsonObject | undefined;
    await bwCreateAdso(
      ctx.client,
      name,
      xmlEscape(String(spec.description)),
      String(spec.info_area),
      cf ? 'from_template' : 'empty',
      cf ? String(cf.name).toUpperCase() : undefined,
      cf?.type === 'RSDS' ? 'RSDS' : 'ADSO',
      cf?.source_system ? String(cf.source_system).toUpperCase() : undefined,
      preset,
      ctx.package,
      spec.write_interface === true,
    );
    const doc = await readDoc(name);
    const req = await withRequiredFields(entriesOf(spec.fields), spec.keys !== undefined || !cf ? upper(spec.keys) : undefined, new Set(parseAdso(name, doc.xml).fields.map((f) => f.name)), needsReader());
    const fields = req.entries;
    const { xml } = await applyDesired(name, doc.xml, {
      // With a template, fields are added to the proposed ones and the key is kept unless given.
      ...(cf ? { add: fields } : { fields }),
      ...(req.keys !== undefined ? { keys: req.keys } : {}),
      ...(cf && spec.preset === undefined ? {} : { preset }),
      props: propsOf(spec.field_properties),
      settings: spec.settings as Record<string, boolean> | undefined,
      partitioning: partitioningOf(spec.partitioning),
    });
    const handle = await save(ctx.client, name, xml, doc.timestamp, ctx.transport);
    const m = parseAdso(name, xml);
    return {
      status: 'created',
      activation: { lockHandle: handle },
      notes: [
        `${cf ? `from ${cf.type} ${String(cf.name).toUpperCase()}, ` : `${preset}, `}${m.fields.length} fields, key ${m.keys.length ? m.keys.join('+') : 'none'}`,
        ...(req.added.length ? [`added ${req.added.join(', ')} (needed by other fields)`] : []),
      ],
    };
  },

  async update(name, spec, ctx) {
    let doc = await readDoc(name);
    // info_area moves the ADSO first; the document is read again for the other changes.
    const area = typeof spec.info_area === 'string' ? spec.info_area.toUpperCase() : undefined;
    const currentArea = locationFromXml(doc.xml).infoArea;
    const moved: string[] = [];
    if (area && area !== currentArea) {
      await bwMoveObject(ctx.client, { objectType: 'adso', objectName: name, targetInfoArea: area });
      moved.push(`moved from InfoArea ${currentArea ?? '?'} to ${area}`);
      doc = await readDoc(name);
    }
    const needs = needsReader();
    const present = new Set(parseAdso(name, doc.xml).fields.map((f) => f.name));
    const full = spec.fields !== undefined ? await withRequiredFields(entriesOf(spec.fields), spec.keys !== undefined ? upper(spec.keys) : undefined, new Set(), needs) : undefined;
    const more = await withRequiredFields(entriesOf(spec.fields_add), full ? full.keys : spec.keys !== undefined ? upper(spec.keys) : undefined, present, needs);
    const { xml, notes } = await applyDesired(name, doc.xml, {
      fields: full?.entries,
      add: more.entries,
      props: propsOf(spec.field_properties),
      settings: spec.settings as Record<string, boolean> | undefined,
      remove: upper(spec.fields_remove),
      keys: more.keys,
      label: typeof spec.description === 'string' ? spec.description : undefined,
      preset: typeof spec.preset === 'string' ? spec.preset : undefined,
      writeInterface: typeof spec.write_interface === 'boolean' ? spec.write_interface : undefined,
      partitioning: partitioningOf(spec.partitioning),
    });
    if (xml === doc.xml) return moved.length ? { status: 'changed', activated: locationFromXml(doc.xml).active !== false, notes: moved } : { status: 'unchanged' };
    const handle = await save(ctx.client, name, xml, doc.timestamp, ctx.transport);
    return { status: 'changed', activation: { lockHandle: handle }, notes: [...moved, ...notes] };
  },

  async delete(name, ctx) {
    await bwDelete(ctx.client, 'adso', name);
    return { status: 'deleted' };
  },
};

/** For tests: the parts of the write path that work on the document only. */
export const __test = { applyDesired };
