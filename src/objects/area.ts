/**
 * InfoArea (AREA). Active on save, no activation step. The resource answers JSON on BW/4HANA
 * and XML on classic releases; the legacy reader handles both.
 */
import { MEDIA_TYPES, bwSeg, freshRead, type BwClient } from '../bw/client.js';
import { validateArgs } from '../format/validate.js';
import { ToolError } from '../format/errors.js';
import { bwCreateInfoArea, bwGetInfoarea, bwMoveObject } from '../legacy/infoarea.js';
import { bwDelete } from '../legacy/delete.js';
import type { JsonObject } from '../catalog/tools.js';
import { isNotFound, statusText, type Location, type ObjectAdapter, type Spec, type WriteAction } from './adapter.js';

const CREATE: JsonObject = {
  type: 'object',
  properties: {
    description: { type: 'string' },
    parent: { type: 'string' },
  },
  required: ['description'],
  additionalProperties: false,
};
const UPDATE: JsonObject = {
  type: 'object',
  properties: { description: { type: 'string' }, parent: { type: 'string' }, top_level: { type: 'boolean' }, before: { type: 'string' } },
  additionalProperties: false,
};

/** The InfoAreas on the top level of the InfoArea tree. */
async function topLevelAreas(client: BwClient): Promise<string[]> {
  const feed = (await client.get('/sap/bw/modeling/repo/infoproviderstructure', 'application/atom+xml')).body;
  return [...feed.matchAll(/<bwModel:object\b[^>]*\bobjectName="([^"]+)"[^>]*\bobjectType="AREA"/g)].map((m) => m[1].toUpperCase());
}

interface AreaInfo {
  name: string;
  label: string;
  parent: string | null;
  status: string;
}

async function info(client: BwClient, name: string): Promise<AreaInfo> {
  const parsed = JSON.parse(await bwGetInfoarea(client, name)) as {
    name: string;
    label: string;
    parent_area: string | null;
    object_status: string;
  };
  return { name: parsed.name, label: parsed.label, parent: parsed.parent_area, status: parsed.object_status };
}

export const areaAdapter: ObjectAdapter = {
  type: 'AREA',
  label: 'InfoArea',

  describe(action) {
    const lines = [
      `AREA ${action} spec`,
      `  description   text, max 60${action === 'create' ? '                      (required)' : ''}`,
      '  parent        parent InfoArea; omit for top level',
      ...(action === 'update'
        ? ['  top_level     true: move it to the top level', '  before        with top_level: the top-level InfoArea it is placed before (default: the first)']
        : []),
      'An InfoArea is active as soon as it is saved. Objects are placed in it through their own',
      'info_area field (IOBJ, ADSO).',
    ];
    if (action === 'update') {
      lines.push('update moves the InfoArea to another parent or to the top level. Changing the description is not supported yet.');
    }
    lines.push('Example', '  {"action":"create","type":"AREA","name":"ZSALES","spec":{"description":"Sales","parent":"ZBENCH_GENAIHUB"}}');
    return lines.join('\n');
  },

  check(action: WriteAction, name: string, spec: Spec | undefined) {
    if (action === 'delete') return [];
    const errors = validateArgs(action === 'create' ? CREATE : UPDATE, spec ?? {}).errors;
    if (!/^[A-Z0-9_]{1,30}$/i.test(name)) errors.push('name: 1–30 characters A–Z, 0–9, _');
    if (typeof spec?.description === 'string' && spec.description.length > 60) errors.push('description: at most 60 characters');
    if (spec?.top_level === true && spec.parent !== undefined) errors.push('top_level: give either parent or top_level');
    if (spec?.before !== undefined && spec.top_level !== true) errors.push('before: only together with top_level true');
    return errors;
  },

  dependsOn(_action, _name, spec) {
    return typeof spec?.parent === 'string' ? [{ type: 'AREA', name: spec.parent.toUpperCase() }] : [];
  },

  targetInfoArea(name) {
    return name.toUpperCase();
  },

  async locate(client, name): Promise<Location> {
    try {
      await info(client, name);
      return { exists: true, infoArea: name.toUpperCase() };
    } catch (err) {
      if (isNotFound(err)) return { exists: false };
      throw err;
    }
  },

  async read(client, name, { detail }) {
    if (detail === 'raw') {
      return (await freshRead(`/sap/bw/modeling/area/${bwSeg(name.toLowerCase())}`, MEDIA_TYPES['area'])).body;
    }
    const a = await info(client, name);
    return [
      `AREA ${a.name} "${a.label}" · ${statusText(a.status)} · parent ${a.parent ?? '(top level)'}`,
      `Contents: bw_search(info_area="${a.name}")`,
    ].join('\n');
  },

  async create(name, spec, ctx) {
    await bwCreateInfoArea(ctx.client, {
      name,
      description: String(spec.description),
      parent_info_area: typeof spec.parent === 'string' ? spec.parent : undefined,
      package: ctx.package,
    });
    return { status: 'created', activated: true };
  },

  async update(name, spec, ctx) {
    const current = await info(ctx.client, name);
    const notes: string[] = [];
    if (typeof spec.description === 'string' && spec.description !== current.label) {
      throw new ToolError(
        'not_implemented',
        `Changing the description of InfoArea ${name.toUpperCase()} is not supported yet.`,
        'Leave description out, or change it in the BW Modeling Tools.',
      );
    }
    if (spec.top_level === true) {
      const before = typeof spec.before === 'string' ? spec.before.toUpperCase() : undefined;
      if (current.parent === null && !before) return { status: 'unchanged' };
      const tops = (await topLevelAreas(ctx.client)).filter((a) => a !== name.toUpperCase());
      if (before && !tops.includes(before)) {
        throw new ToolError('validation', `before: ${before} is not an InfoArea on the top level.`, `Top-level InfoAreas: ${tops.slice(0, 15).join(', ')}${tops.length > 15 ? ', …' : ''}.`);
      }
      const anchor = before ?? tops[0];
      if (!anchor) throw new ToolError('validation', 'There is no other InfoArea on the top level to place it next to.');
      await bwMoveObject(ctx.client, { objectType: 'area', objectName: name, targetInfoArea: anchor, position: 'BEFORE' });
      notes.push(`moved to the top level, before ${anchor}`);
      return { status: 'changed', activated: true, notes };
    }
    const parent = typeof spec.parent === 'string' ? spec.parent.toUpperCase() : undefined;
    if (parent && parent !== (current.parent ?? '')) {
      await bwMoveObject(ctx.client, { objectType: 'area', objectName: name, targetInfoArea: parent });
      notes.push(`moved to ${parent}`);
      return { status: 'changed', activated: true, notes };
    }
    return { status: 'unchanged' };
  },

  async delete(name, ctx) {
    await bwDelete(ctx.client, 'area', name);
    return { status: 'deleted' };
  },
};
