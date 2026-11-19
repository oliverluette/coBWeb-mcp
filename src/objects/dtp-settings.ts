/**
 * Execution settings of a DTP: package size, parallel extraction and processes, SAP HANA
 * execution and error handling. Read from and written to the DTP document; BW checks the
 * combination on activation and its messages are passed on.
 */
import type { JsonObject } from '../catalog/tools.js';
import { ToolError } from '../format/errors.js';

/** Error handling as the spec names it, and the code of the document (domain RSBKERRORHANDLING). */
export const ERROR_HANDLING: Record<string, string> = {
  cancel: '0', // cancel the request, no record tracking, no update
  cancel_track: '', // cancel the request, track the first wrong record
  red: '1', // request red, error stack, valid records updated
  green: '2', // request green, error stack, valid records updated
};
const ERROR_HANDLING_NAME = Object.fromEntries(Object.entries(ERROR_HANDLING).map(([k, v]) => [v, k]));

export const SETTINGS_SCHEMA: JsonObject = {
  type: 'object',
  properties: {
    package_size: { type: 'integer', minimum: 1 },
    parallel_extraction: { type: 'boolean' },
    parallel_processes: { type: 'integer', minimum: 1, maximum: 99 },
    hana_execution: { type: 'boolean' },
    error_handling: { type: 'string', enum: Object.keys(ERROR_HANDLING) },
    errors_per_package: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
};

export interface DtpSettings {
  package_size?: number;
  parallel_extraction?: boolean;
  parallel_processes?: number;
  hana_execution?: boolean;
  error_handling?: string;
  errors_per_package?: number;
}

const tagOf = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0];
const attrOf = (tag: string | undefined, a: string) => tag?.match(new RegExp(`\\b${a}="([^"]*)"`))?.[1];

/** The settings as the document has them. */
export function readDtpSettings(xml: string): Required<DtpSettings> {
  const ext = tagOf(xml, 'extractionSettings');
  const batch = tagOf(xml, 'batchManager');
  const err = tagOf(xml, 'errorHandling');
  const hana = tagOf(xml, 'sapHANAExecution');
  return {
    package_size: Number(attrOf(ext, 'packageSize') ?? 0),
    parallel_extraction: attrOf(ext, 'parallelExtraction') === 'true',
    parallel_processes: Number(attrOf(batch, 'parallelProcesses') ?? 0),
    hana_execution: attrOf(hana, 'selected') === 'true',
    error_handling: ERROR_HANDLING_NAME[attrOf(err, 'requestHandling') ?? '0'] ?? `code ${attrOf(err, 'requestHandling')}`,
    errors_per_package: Number(attrOf(err, 'numberOfErrorsPerPackage') ?? 0),
  };
}

/** Lines for bw_read(part="settings"). */
export function settingsLines(xml: string): string[] {
  const s = readDtpSettings(xml);
  return [
    'Execution settings:',
    `  package_size ${s.package_size}, parallel_extraction ${s.parallel_extraction}, parallel_processes ${s.parallel_processes}`,
    `  hana_execution ${s.hana_execution}`,
    `  error_handling ${s.error_handling}${s.error_handling === 'red' || s.error_handling === 'green' ? `, errors_per_package ${s.errors_per_package}` : ''}`,
    `  error_handling values: ${Object.keys(ERROR_HANDLING).join(', ')} (cancel = no record tracking, cancel_track = track the first wrong record, red/green = error stack, request red or green)`,
  ];
}

/** What changes, as notes; empty when the document already has every given setting. */
export function settingsChanges(xml: string, want: DtpSettings): string[] {
  const have = readDtpSettings(xml);
  const notes: string[] = [];
  for (const k of Object.keys(want) as (keyof DtpSettings)[]) {
    if (want[k] !== undefined && want[k] !== have[k]) notes.push(`${k} ${String(want[k])}`);
  }
  return notes;
}

function setAttr(xml: string, tag: string, a: string, v: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*?(/?)>`);
  const m = xml.match(re);
  if (!m) throw new ToolError('backend', `The DTP document has no <${tag}> element; the setting cannot be written.`);
  const t = m[0];
  const next = new RegExp(`\\b${a}="`).test(t) ? t.replace(new RegExp(`\\b${a}="[^"]*"`), `${a}="${v}"`) : t.replace(/\s*(\/?)>$/, ` ${a}="${v}"$1>`);
  return xml.replace(t, next);
}

/**
 * Write the settings into the document. A change of the error handling without
 * errors_per_package sets the count BW proposes: 100 with an error stack, 0 without.
 */
export function applyDtpSettings(xml: string, want: DtpSettings): string {
  let out = xml;
  if (want.package_size !== undefined) out = setAttr(out, 'extractionSettings', 'packageSize', String(want.package_size));
  if (want.parallel_extraction !== undefined) out = setAttr(out, 'extractionSettings', 'parallelExtraction', String(want.parallel_extraction));
  if (want.parallel_processes !== undefined) out = setAttr(out, 'batchManager', 'parallelProcesses', String(want.parallel_processes));
  if (want.hana_execution !== undefined) out = setAttr(out, 'sapHANAExecution', 'selected', String(want.hana_execution));
  if (want.error_handling !== undefined) {
    out = setAttr(out, 'errorHandling', 'requestHandling', ERROR_HANDLING[want.error_handling]!);
    const stack = want.error_handling === 'red' || want.error_handling === 'green';
    const count = want.errors_per_package ?? (readDtpSettings(xml).error_handling === want.error_handling ? undefined : stack ? 100 : 0);
    if (count !== undefined) out = setAttr(out, 'errorHandling', 'numberOfErrorsPerPackage', String(count));
  } else if (want.errors_per_package !== undefined) {
    out = setAttr(out, 'errorHandling', 'numberOfErrorsPerPackage', String(want.errors_per_package));
  }
  return out;
}

/** Spec checks that need no BW access. */
export function checkSettings(s: DtpSettings, errors: string[]): void {
  if (s.errors_per_package !== undefined && s.error_handling !== undefined && s.error_handling !== 'red' && s.error_handling !== 'green') {
    errors.push('settings.errors_per_package: only with error_handling red or green (an error stack)');
  }
}
