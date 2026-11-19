// Based on bw-modeling-mcp (https://github.com/dnic-dev/bw-modeling-mcp),
// Copyright (c) 2026 dnic-dev, MIT License (see NOTICE).
// Kept close to the original on purpose: these are the proven write paths of the BW modeling API.
// Changes for coBWeb are marked "coBWeb:". The object adapters in src/objects/ call into this module.

import { logonUser } from '../bw/logon-user.js'; // coBWeb
import { BwClient, MEDIA_TYPES, createClientFromEnv, freshRead, bwSeg } from '../bw/client.js';
import { cachedPlatform } from '../bw/platform.js';

/**
 * The full characteristic document a classic backend expects in the create POST.
 *
 * BW/4HANA ignores the create body and takes its values from the PUT that follows; a
 * classic release reads the body and refuses a stub. The element order and the empty
 * elements are not decoration — they are the document the resource validates against,
 * taken from an Eclipse BWMT trace of the same operation on 7.5.
 */
function characteristicCreateXml(o: {
  name: string;
  infoArea: string;
  description: string;
  dataType: string;
  length: number;
  conversionRoutine: string;
  withMasterData: boolean;
  withTexts: boolean;
  withHierarchies?: boolean;
  language: string;
  responsible: string;
}): string {
  const conv = o.conversionRoutine ? ` conversionRoutine="${o.conversionRoutine}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<InfoObject:infoObject xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:InfoObject="http://www.sap.com/bw/modeling/BwIobj.ecore" xmlns:adtcore="http://www.sap.com/adt/core" xsi:type="InfoObject:Characteristic" name="${o.name}" shortDescriptionSet="false"${conv} objectSpecificDataType="${o.dataType}">
  <infoObjectType>CHA</infoObjectType>
  <dataElement/>
  <dataType>${o.dataType}</dataType>
  <longDescription>${o.description}</longDescription>
  <shortDescription>${o.description}</shortDescription>
  <tlogoProperties adtcore:language="${o.language}" adtcore:name="${o.name}" adtcore:type="IOBJ" adtcore:masterLanguage="${o.language}" adtcore:responsible="${o.responsible}">
    <infoArea>${o.infoArea}</infoArea>
  </tlogoProperties>
  <referencedInfoObject/>
  <length>${o.length}</length>
  <displayProperties><display>2</display><selection>0</selection></displayProperties>
  <queryFilterValue forQueryDefinition="D"/>
  <baseUnitOfMeasure/>
  <unitsOfMeasureForCharacteristic/>
  <currencyAttribute/>
  <dataStoreObjectForAuthorityCheck/>
  <masterDataProperties withMasterData="${o.withMasterData}"><timeDependentAttributeSIDTable/><attributeSIDTable/><xxlAttributeTable/><masterDataView/><masterDataTable/><timeDependentMasterDataTable/></masterDataProperties>
  <textProperties languageDependentTextAvailable="false" shortTextAvailable="${o.withTexts}" withTexts="${o.withTexts}"><textTable/></textProperties>
  <masterDataAccess readClass="" sapHanaPackage="" sapHanaView=""/>
  <hierarchyProperties${o.withHierarchies ? ' withHierarchies="true"' : ''}/>
  <bexMap><geographicalAttribute/></bexMap>
  <externalSAPHANAView><masterDataView/><infoProviderView/></externalSAPHANAView>
  <runtimeProperties/>
  <sidTable/>
  <masterDataRoutine/>
</InfoObject:infoObject>`;
}

// ── KYF: objectSpecificDataType → keyfigureType / semantics ──────────────────

// Amounts are keyfigureType AMO in the BW modeling XML (as in adso.ts and composite_provider.ts).
// "AMT" was rejected on activation: "Key figure <name> is of invalid type AMT".
const KYF_TYPE_MAP: Record<string, { keyfigureType: string; semantics: string }> = {
  DEC:  { keyfigureType: 'NUM', semantics: 'NUM' },
  CURR: { keyfigureType: 'AMO', semantics: 'AMO' },
  FLTP: { keyfigureType: 'NUM', semantics: 'NUM' },
  QUAN: { keyfigureType: 'QUA', semantics: 'QUA' },
  DATS: { keyfigureType: 'DAT', semantics: 'DAT' },
  INT4: { keyfigureType: 'INT', semantics: 'INT4' },
  INT8: { keyfigureType: 'INT', semantics: 'INT8' },
  TIMS: { keyfigureType: 'NUM', semantics: 'NUM' },
};

/** keyfigureType and semantics for a key figure's objectSpecificDataType (default DEC). */
export function kyfTypeFor(objectSpecificDataType?: string): { keyfigureType: string; semantics: string } {
  const ost = (objectSpecificDataType ?? 'DEC').toUpperCase();
  return KYF_TYPE_MAP[ost] ?? { keyfigureType: ost, semantics: ost };
}

/**
 * Rejects key figure arguments that BW would only refuse at activation time, so the caller
 * learns about it before an unusable inactive object exists.
 */
export function validateKyfArgs(args: {
  object_specific_data_type?: string;
  fixed_currency?: string;
  fixed_unit?: string;
  unit_infoobject?: string;
}): void {
  const ost = (args.object_specific_data_type ?? 'DEC').toUpperCase();
  // coBWeb: the currency or unit can come per record from a unit characteristic instead.
  if (args.unit_infoobject) {
    if (ost !== 'CURR' && ost !== 'QUAN') throw new Error('unit_infoobject applies to amount and quantity key figures only.');
    if (args.fixed_currency || args.fixed_unit) throw new Error('Give either a fixed currency/unit or unit_infoobject, not both.');
    return;
  }
  if (args.fixed_currency !== undefined) {
    const cur = args.fixed_currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) {
      throw new Error(
        `fixed_currency "${args.fixed_currency}" is not an ISO currency code. Use a 3-letter code such as "EUR". ` +
        'A currency InfoObject (e.g. 0CURRENCY) cannot be used here.'
      );
    }
  }
  if (ost === 'CURR' && !args.fixed_currency) {
    throw new Error(
      'An amount key figure (object_specific_data_type "CURR") needs fixed_currency, e.g. "EUR". ' +
      'Without a currency BW cannot activate it.'
    );
  }
  if (ost === 'QUAN' && !args.fixed_unit) {
    throw new Error(
      'A quantity key figure (object_specific_data_type "QUAN") needs fixed_unit, e.g. "KG". ' +
      'Without a unit BW cannot activate it.'
    );
  }
  if (args.fixed_currency && ost !== 'CURR') {
    throw new Error('fixed_currency applies to amount key figures only (object_specific_data_type "CURR").');
  }
  if (args.fixed_unit && ost !== 'QUAN') {
    throw new Error('fixed_unit applies to quantity key figures only (object_specific_data_type "QUAN").');
  }
}

/**
 * coBWeb: the currency or unit of a key figure from a unit characteristic (e.g. 0CURRENCY,
 * 0UNIT), per record. Removes a fixed currency or unit; BW keeps only one of the two.
 */
export function setUnitInfoObject(xml: string, unitIobj: string): string {
  const out = xml.replace(/<fixedCurrency>[^<]*<\/fixedCurrency>/, '').replace(/<fixedUnit>[^<]*<\/fixedUnit>/, '');
  const ref = `<unitCurrencyInfoObjectRef name="${unitIobj.toUpperCase()}" infoObjectType="UNI"/>`;
  return /<unitCurrencyInfoObjectRef\b[^>]*\/>/.test(out) ? out.replace(/<unitCurrencyInfoObjectRef\b[^>]*\/>/, ref) : out.replace('</infoObjectType>', `</infoObjectType>${ref}`);
}

/** coBWeb: a fixed currency or unit replaces a unit characteristic. */
function clearUnitInfoObject(xml: string): string {
  return xml.replace(/<unitCurrencyInfoObjectRef\b[^>]*\bname="[^"]*"[^>]*\/>/, '<unitCurrencyInfoObjectRef infoObjectType="CHA"/>');
}

// ── CHA: lower case flag (RSDCHABAS-LOWERCASE) ───────────────────────────────

/**
 * Set withLowerCaseLetters on the Characteristic root element.
 *
 * The attribute is absent from the XML of a characteristic that does not allow lower
 * case, so it has to be added rather than replaced in that case.
 */
/** coBWeb: the withHierarchies attribute of <hierarchyProperties>, which says whether the characteristic may have hierarchies. */
export function setHierarchies(xml: string, on: boolean): string {
  return xml.replace(/<hierarchyProperties\b([^>]*?)(\/?)>/, (_m, attrs: string, close: string) => {
    const rest = attrs.replace(/\s+withHierarchies="[^"]*"/, '');
    return `<hierarchyProperties withHierarchies="${on}"${rest}${close}>`;
  });
}

/** coBWeb: hierarchy options (RSDCHABAS HIEVERFL, HIEINTFL); the attribute name carries BW's spelling. */
export function setHierarchyOptions(xml: string, o: { versionDependent?: boolean; intervals?: boolean; timeDependency?: string; signReversal?: boolean }): string {
  return xml.replace(/<hierarchyProperties\b([^>]*?)(\/?)>/, (_m, attrs: string, close: string) => {
    let a = attrs;
    const set = (name: string, v: boolean | undefined) => {
      if (v === undefined) return;
      a = new RegExp(`\\b${name}="`).test(a) ? a.replace(new RegExp(`\\b${name}="[^"]*"`), `${name}="${v}"`) : `${a} ${name}="${v}"`;
    };
    set('versionDependent', o.versionDependent);
    set('invervalsPermitted', o.intervals);
    set('reverseSignForNodes', o.signReversal);
    if (o.timeDependency !== undefined) {
      a = /\btimeDependency="/.test(a) ? a.replace(/\btimeDependency="[^"]*"/, `timeDependency="${o.timeDependency}"`) : `${a} timeDependency="${o.timeDependency}"`;
    }
    return `<hierarchyProperties${a}${close}>`;
  });
}

/** coBWeb: switch master data (attributes and their tables) of a characteristic. */
export function setMasterData(xml: string, on: boolean): string {
  if (/<masterDataProperties\b[^>]*\bwithMasterData="/.test(xml)) return xml.replace(/(<masterDataProperties\b[^>]*?\bwithMasterData=")[^"]*"/, `$1${on}"`);
  return xml.replace(/<masterDataProperties\b/, `<masterDataProperties withMasterData="${on}"`);
}

export function setLowerCase(xml: string, lowerCase: boolean): string {
  if (/\bwithLowerCaseLetters="/.test(xml)) {
    return xml.replace(/\bwithLowerCaseLetters="[^"]*"/, `withLowerCaseLetters="${lowerCase}"`);
  }
  if (!lowerCase) return xml;
  return xml.replace(/(<\w+:infoObject\b)/, `$1 withLowerCaseLetters="true"`);
}

/** coBWeb: the text types of a characteristic (RSDCHABAS TXTSHFL, TXTMDFL, TXTLGFL, NOLANGU). */
export interface TextTypes {
  short: boolean;
  medium: boolean;
  long: boolean;
  languageDependent: boolean;
  /** coBWeb: texts that are valid for a period (RSDCHABAS TXTTIMFL). */
  timeDependent?: boolean;
  /** coBWeb: extra-long texts, with long texts (RSDCHABAS TXTXLFL). */
  extraLong?: boolean;
}

/**
 * coBWeb: the attributes of <textProperties>. Every flag is written explicitly, the language
 * dependency too: left out, BW keeps the value it had. null switches texts off.
 */
export function setTextProperties(xml: string, t: TextTypes | null): string {
  const on = t !== null && (t.short || t.medium || t.long);
  const attrs = on
    ? ` languageDependentTextAvailable="${t.languageDependent}" shortTextAvailable="${t.short}" mediumTextAvailable="${t.medium}" longTextAvailable="${t.long}" timeDependentTextAvailable="${t.timeDependent === true}" longTextXLAvailable="${t.extraLong === true}" withTexts="true"`
    : ' languageDependentTextAvailable="false" shortTextAvailable="false" withTexts="false"';
  if (!/<textProperties\b/.test(xml)) return xml;
  return xml.replace(/<textProperties\b[^>]*?(\/?)>/, (_m, close: string) => `<textProperties${attrs}${close}>`);
}

/** coBWeb: which description a query shows (RSDCHA/RSDKYF TXTDEF: 0 = short, 1 = long). */
export function setBexDescription(xml: string, which: 'short' | 'long'): string {
  const v = which === 'long' ? '1' : '0';
  if (/<bexDescription>[^<]*<\/bexDescription>/.test(xml)) return xml.replace(/<bexDescription>[^<]*<\/bexDescription>/, `<bexDescription>${v}</bexDescription>`);
  if (/<displayProperties\s*\/>/.test(xml)) return xml.replace(/<displayProperties\s*\/>/, `<displayProperties><bexDescription>${v}</bexDescription></displayProperties>`);
  if (/<displayProperties\b[^>]*>/.test(xml)) return xml.replace(/(<displayProperties\b[^>]*>)/, `$1<bexDescription>${v}</bexDescription>`);
  return xml;
}

/** coBWeb: SAP one-letter language codes for the ISO codes BW_LANGUAGE and ADT use. */
const ISO_TO_SAP_LANGUAGE: Record<string, string> = {
  DE: 'D', EN: 'E', FR: 'F', IT: 'I', ES: 'S', NL: 'N', PT: 'P',
  RU: 'R', JA: 'J', KO: 'K', ZH: '1', PL: 'L', CS: 'C',
};

/**
 * coBWeb: the SAP code of the language the document was read in (its ADT language), else of
 * BW_LANGUAGE; undefined when neither is known.
 */
export function documentLanguage(xml: string): string | undefined {
  const iso = xml.match(/<tlogoProperties\b[^>]*\badtcore:language="([^"]+)"/)?.[1] ?? process.env.BW_LANGUAGE;
  if (!iso) return undefined;
  return ISO_TO_SAP_LANGUAGE[iso.toUpperCase()] ?? iso.toUpperCase();
}

/**
 * coBWeb: set attributes of the <texts> entry of one language. The document carries one entry
 * per language; the others stay as they are. A missing entry is added. Without a known
 * language the first entry is changed, as before.
 */
export function setLanguageTexts(xml: string, values: Record<string, string>): string {
  const lang = documentLanguage(xml);
  const own = lang ? xml.match(new RegExp(`<texts\\b[^>]*\\blanguage="${lang}"[^>]*/>`))?.[0] : xml.match(/<texts\b[^>]*\/>/)?.[0];
  if (own) {
    let entry = own;
    for (const [k, v] of Object.entries(values)) {
      entry = new RegExp(`\\b${k}="`).test(entry) ? entry.replace(new RegExp(`\\b${k}="[^"]*"`), `${k}="${v}"`) : entry.replace(/\s*\/>$/, ` ${k}="${v}"/>`);
    }
    return xml.replace(own, entry);
  }
  if (!lang) return xml;
  const tag = `<texts language="${lang}" ${Object.entries(values).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`;
  const last = xml.lastIndexOf('<texts ');
  if (last >= 0) {
    const end = xml.indexOf('/>', last) + 2;
    return xml.slice(0, end) + tag + xml.slice(end);
  }
  return xml.replace(/(<\/shortDescription>)/, `$1${tag}`);
}

/** coBWeb: an own short description (max 20 characters) instead of the cut long one. */
export function setShortDescription(xml: string, short: string): string {
  let out = xml.replace(/<shortDescription>[^<]*<\/shortDescription>/, `<shortDescription>${short}</shortDescription>`);
  out = setLanguageTexts(out, { shortText: short });
  if (/\bshortDescriptionSet="/.test(out)) return out.replace(/\bshortDescriptionSet="[^"]*"/, 'shortDescriptionSet="true"');
  return out.replace(/(<\w+:infoObject\b)/, '$1 shortDescriptionSet="true"');
}

/**
 * coBWeb: the long and short description in the language of the document, its texts entry and
 * the ADT description. Texts in other languages are kept.
 */
export function setDescription(xml: string, desc: string): string {
  let out = xml.replace(/<longDescription>[^<]*<\/longDescription>/, `<longDescription>${desc}</longDescription>`);
  out = out.replace(/<shortDescription>[^<]*<\/shortDescription>/, `<shortDescription>${desc}</shortDescription>`);
  out = setLanguageTexts(out, { shortText: desc, longText: desc });
  return out.replace(/\badtcore:description="[^"]*"/, `adtcore:description="${desc}"`);
}

/**
 * coBWeb: the <referencedInfoObject> element for a reference characteristic, from the active
 * document of the characteristic it refers to, and the properties the new one takes over.
 */
export async function referenceOf(name: string): Promise<{ element: string; dataType: string; length: number; conversion: string }> {
  const client = createClientFromEnv();
  const upper = name.toUpperCase();
  const xml = (await client.get(`/sap/bw/modeling/iobj/${bwSeg(name.toLowerCase())}/a?forceCacheUpdate=true`, MEDIA_TYPES['iobj'])).body;
  const xsiType = xml.match(/<\w+:infoObject\b[^>]*\bxsi:type="\w+:(\w+)"/)?.[1] ?? 'Characteristic';
  const kind = xml.match(/<infoObjectType>([^<]*)<\/infoObjectType>/)?.[1] ?? 'CHA';
  if (kind === 'KYF') throw new Error(`${upper} is a key figure; a characteristic can only refer to a characteristic.`);
  const props = parseInfoObjectProps(xml);
  const long = xml.match(/<longDescription>([^<]*)<\/longDescription>/)?.[1] ?? props.label;
  return {
    element: `<referencedInfoObject ref="iobj:${xsiType} ${upper}.iobj#//" name="${upper}" infoObjectType="${kind}" description="${long}" shortDescription="${props.label}"/>`,
    dataType: props.dataType,
    length: Number(props.length) || 10,
    conversion: xml.match(/<\w+:infoObject\b[^>]*\bconversionRoutine="([^"]*)"/)?.[1] ?? '',
  };
}

// ── bwCreateInfoObject ────────────────────────────────────────────────────────

export interface CreateInfoObjectArgs {
  infoobject_type?: 'CHA' | 'KYF';
  name: string;
  info_area: string;
  description: string;
  // CHA
  data_type?: string;
  length?: number;
  conversion_routine?: string;
  with_master_data?: boolean;
  with_texts?: boolean;
  /** coBWeb: hierarchies allowed for the characteristic. */
  with_hierarchies?: boolean;
  lower_case?: boolean;
  /** coBWeb: reference characteristic; type, length, conversion, master data and texts come from it. */
  referenced_infoobject?: string;
  /** coBWeb: text types; with_texts true without them means short texts only. */
  text_types?: TextTypes;
  /** coBWeb: description shown in queries. */
  bex_description?: 'short' | 'long';
  /** coBWeb: own short description (max 20 characters). */
  short_description?: string;
  // KYF
  object_specific_data_type?: string;
  aggregation_type?: string;
  fixed_unit?: string;
  fixed_currency?: string;
  /** coBWeb: unit characteristic (0CURRENCY, 0UNIT) instead of a fixed currency or unit. */
  unit_infoobject?: string;
  // compound parent InfoObjects — CHA only; order matters (matches BW compound order)
  compound_infoobjects?: string[];
  // common
  package?: string;
  transport?: string;
}

/**
 * bw_create_infoobject — create a new InfoObject (CHA or KYF, inactive).
 *
 * KYF flow (POST body accepted by API — no PUT needed):
 * 1. Lock (CREA, stateful_enqueue)  → lockHandle
 * 2. Create-POST with full KYF body → object created with correct values
 * 3. Unlock
 * 4. Return lockHandle="" (KYF activation requires no lock)
 *
 * CHA flow (POST body ignored — PUT required):
 * 1. Lock (CREA, stateful_enqueue)  → lockHandle
 * 2. Create-POST (minimal body)     → object created with server defaults
 * 3. GET /iobj/{name}/m             → server-enriched XML + timestamp header
 * 4. Lock (normal, no CREA)         → same lockHandle returned (CREA lock still active)
 * 5. PUT /iobj/{name}/m             → GET response with desired values substituted
 * 6. Return lockHandle for caller to use with bw_activate
 */
export async function bwCreateInfoObject(
  client: BwClient,
  args: CreateInfoObjectArgs
): Promise<string> {
  const isobjType = (args.infoobject_type ?? 'CHA').toUpperCase() as 'CHA' | 'KYF';
  const nameLower = args.name.toLowerCase();
  const nameUpper = args.name.toUpperCase();
  const pkg = args.package ?? '$TMP';
  const desc = args.description;
  const infoArea = args.info_area.toUpperCase();

  if (isobjType === 'KYF' && args.lower_case !== undefined) {
    throw new Error('lower_case applies to Characteristics (CHA) only — remove it for a Key Figure.');
  }
  if (isobjType === 'KYF') {
    validateKyfArgs(args);   // before locking, so a rejected call leaves nothing behind
  }
  const responsible = await logonUser(client); // coBWeb: not empty without BW_USER

  // Step 1: Lock with CREA headers (stateful_enqueue session)
  const lockHandle = await client.lock('iobj', nameLower, {
    activity_context: 'CREA',
    parent_name: infoArea,
    parent_type: 'AREA',
  }, 'stateful_enqueue');

  // coBWeb: if any later step fails, release the CREA lock; otherwise it blocks every retry
  // on this name until the session ends. On success a characteristic keeps it for activation.
  try {
  // ── KYF: POST body accepted — fixedUnit/fixedCurrency via GET+PUT ────────────
  if (isobjType === 'KYF') {
    const ost = (args.object_specific_data_type ?? 'DEC').toUpperCase();
    const { keyfigureType, semantics } = kyfTypeFor(ost);
    const aggregationType = (args.aggregation_type ?? 'SUM').toUpperCase();

    // SAP ignores fixedUnit/fixedCurrency in the POST body — omit them here
    const language = process.env.BW_LANGUAGE ?? 'DE';
    const kyfXml = `<?xml version="1.0" encoding="UTF-8"?>
<InfoObject:infoObject
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:InfoObject="http://www.sap.com/bw/modeling/BwIobj.ecore"
  xmlns:adtcore="http://www.sap.com/adt/core"
  xsi:type="InfoObject:Keyfigure"
  name="${nameUpper}"
  shortDescriptionSet="false"
  keyFigureSemantic="_"
  keyfigureType="${keyfigureType}"
  objectSpecificDataType="${ost}">
  <infoObjectType>KYF</infoObjectType>
  <dataElement/>
  <longDescription>${desc}</longDescription>
  <shortDescription>${desc}</shortDescription>
  <tlogoProperties adtcore:language="${language}" adtcore:name="${nameUpper}" adtcore:type="IOBJ"
    adtcore:masterLanguage="${language}" adtcore:responsible="${responsible}">
    <infoArea>${infoArea}</infoArea>
  </tlogoProperties>
  <referencedInfoObject/>
  <semantics>${semantics}</semantics>
  <aggregationType>${aggregationType}</aggregationType>
  <exceptionAggregation>
    <referencedCharacteristic/>
  </exceptionAggregation>
  <displayProperties/>
  <inventoryContext/>
  <elimination/>
  <stockCoverageProperties calculationType="B">
    <referencedStockKeyfigure/>
    <referencedDemandKeyfigure/>
    <timeGranularityOfStockCoverage/>
  </stockCoverageProperties>
</InfoObject:infoObject>`;

    await client.create('iobj', nameLower, lockHandle, kyfXml, { 'Development-Class': pkg });
    await client.unlock('iobj', nameLower);

    // fixedUnit / fixedCurrency: SAP only accepts these via PUT after creation
    // coBWeb: so do the description shown in queries and an own short description.
    if (args.fixed_unit || args.fixed_currency || args.unit_infoobject || args.bex_description || args.short_description) {
      const freshClient = createClientFromEnv();
      const getResult = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
      const timestamp = getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'];
      let xml = getResult.body;

      const putLockHandle = await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

      if (args.fixed_unit) {
        const unit = args.fixed_unit.toUpperCase();
        xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedUnit>${unit}</fixedUnit><unitCurrencyInfoObjectRef`);
      }
      if (args.fixed_currency) {
        const cur = args.fixed_currency.toUpperCase();
        xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedCurrency>${cur}</fixedCurrency><unitCurrencyInfoObjectRef`);
      }
      if (args.unit_infoobject) xml = setUnitInfoObject(xml, args.unit_infoobject); // coBWeb
      if (args.bex_description) xml = setBexDescription(xml, args.bex_description);
      if (args.short_description) xml = setShortDescription(xml, args.short_description);

      await freshClient.put('iobj', nameLower, putLockHandle, xml, timestamp, args.transport);
      await client.unlock('iobj', nameLower);
    }

    const kyfResult: Record<string, unknown> = {
      success: true,
      infoobjectType: 'KYF',
      name: nameUpper,
      infoArea: args.info_area,
      description: desc,
      package: pkg,
      lockHandle: '',
      objectSpecificDataType: ost,
      keyfigureType,
      semantics,
      aggregationType,
    };
    if (args.fixed_unit) kyfResult['fixedUnit'] = args.fixed_unit.toUpperCase();
    if (args.fixed_currency) kyfResult['fixedCurrency'] = args.fixed_currency.toUpperCase();
    kyfResult['message'] = `InfoObject '${nameUpper}' created (inactive). Call bw_activate with lock_handle="" to activate.`;

    return JSON.stringify(kyfResult);
  }

  // ── CHA: POST body ignored — GET + PUT required ────────────────────────────

  // Step 2: Create-POST — API ignores body, creates object with defaults
  //
  // Except on a classic release, which reads it: there the minimal body is rejected
  // outright ("the object name must not be empty"), because nothing can be derived from
  // it. The wizard in Eclipse BWMT posts the whole object on 7.5, so this does too — the
  // GET and PUT below still run and apply everything this body does not carry.
  const minimalXml = `<?xml version="1.0" encoding="UTF-8"?><iobj:infoObject xmlns:iobj="http://www.sap.com/bw/modeling/BwIobj.ecore" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="iobj:Characteristic" name="${nameUpper}"/>`;
  const createXml = cachedPlatform()?.platform === 'classic'
    ? characteristicCreateXml({
        name: nameUpper,
        infoArea,
        description: desc,
        dataType: (args.data_type ?? 'CHAR').toUpperCase(),
        length: args.length ?? 10,
        conversionRoutine: args.conversion_routine
          ?? (((args.data_type ?? 'CHAR').toUpperCase() === 'CHAR' || (args.data_type ?? 'CHAR').toUpperCase() === 'NUMC') ? 'ALPHA' : ''),
        withMasterData: args.with_master_data ?? false,
        withTexts: args.with_texts ?? false,
        withHierarchies: args.with_hierarchies ?? false,
        language: process.env.BW_LANGUAGE ?? 'DE',
        responsible,
      })
    : minimalXml;
  await client.create('iobj', nameLower, lockHandle, createXml, { 'Development-Class': pkg });

  // Step 3: GET server-created object (defaults) to obtain enriched XML + timestamp
  const getResult = await client.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
  const timestamp = getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'];

  // Step 4: Lock again (stateful_enqueue) — same session, server returns same lockHandle
  await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

  // Step 5: Build PUT body — substitute desired values into the GET response
  let putXml = getResult.body;

  // Remove fieldName attribute — it tells SAP the DDIC field already exists with the old
  // type/length, causing SAP to ignore dataType/length changes in the PUT body.
  putXml = putXml.replace(/\s+fieldName="[^"]*"/, '');
  // Normalise masterDataAccess — GET returns type="GEN" but PUT expects explicit empty attrs
  putXml = putXml.replace(/<masterDataAccess[^/]*\/>/, '<masterDataAccess readClass="" sapHanaPackage="" sapHanaView=""/>');

  // coBWeb: a reference characteristic takes type, length and conversion from the one it refers to.
  const reference = args.referenced_infoobject ? await referenceOf(args.referenced_infoobject) : undefined;
  const chaDataType = reference?.dataType ?? (args.data_type ?? 'CHAR').toUpperCase();
  const chaLength = reference?.length ?? args.length ?? 10;
  const defaultConv = (chaDataType === 'CHAR' || chaDataType === 'NUMC') ? 'ALPHA' : '';
  const chaConv = reference ? reference.conversion : args.conversion_routine ?? defaultConv;
  const withMasterData = args.with_master_data ?? false;
  const withTexts = args.with_texts ?? false;
  const lowerCase = args.lower_case ?? false;

  // Root element attributes
  putXml = putXml.replace(/\bobjectSpecificDataType="[^"]*"/, `objectSpecificDataType="${chaDataType}"`);
  putXml = putXml.replace(/\boutputLength="[^"]*"/, `outputLength="${chaLength}"`);
  if (/\bconversionRoutine="/.test(putXml)) {
    putXml = putXml.replace(/\bconversionRoutine="[^"]*"/, `conversionRoutine="${chaConv}"`);
  } else if (chaConv) {
    // Add conversionRoutine attribute to root element if not present
    putXml = putXml.replace(/(<iobj:infoObject\b)/, `$1 conversionRoutine="${chaConv}"`);
  }
  if (!reference) putXml = setLowerCase(putXml, lowerCase);
  if (args.with_hierarchies && !reference) putXml = setHierarchies(putXml, true);
  // CHA child elements
  putXml = putXml.replace(/<dataType>[^<]*<\/dataType>/, `<dataType>${chaDataType}</dataType>`);
  putXml = putXml.replace(/<length>[^<]*<\/length>/, `<length>${chaLength}</length>`);

  // masterDataProperties — GET response has NO withMasterData attribute; PUT must add it
  // coBWeb: not for a reference characteristic, whose master data is the referenced one's.
  if (!reference) {
    putXml = putXml.replace(
      /<masterDataProperties(\s[^>]*)?>/,
      `<masterDataProperties withMasterData="${withMasterData}">`
    );
  }

  // textProperties — coBWeb: text types and language dependency written explicitly; texts: true
  // without types stays short texts only. A reference characteristic uses the texts of the other.
  if (reference) {
    putXml = putXml.replace(/<referencedInfoObject\b[^>]*\/>|<referencedInfoObject\b[^>]*>[\s\S]*?<\/referencedInfoObject>/, reference.element);
    if (!/<referencedInfoObject\b/.test(putXml)) putXml = putXml.replace(/(<length>)/, `${reference.element}$1`);
  } else {
    putXml = setTextProperties(putXml, withTexts ? args.text_types ?? { short: true, medium: false, long: false, languageDependent: false } : null);
  }

  // Common substitutions — descriptions, InfoArea, texts element, hana mapping
  // SAP XML texts use 1-letter language codes (D, E, F…); BW_LANGUAGE may be ISO (DE, EN…)
  const ISO_TO_SAP: Record<string, string> = {
    DE: 'D', EN: 'E', FR: 'F', IT: 'I', ES: 'S', NL: 'N', PT: 'P',
    RU: 'R', JA: 'J', KO: 'K', ZH: '1', PL: 'L', CS: 'C',
  };
  const bwLangRaw = process.env.BW_LANGUAGE;
  const bwLangSap = bwLangRaw
    ? (ISO_TO_SAP[bwLangRaw.toUpperCase()] ?? bwLangRaw)
    : undefined;
  putXml = putXml.replace(/<longDescription>[^<]*<\/longDescription>/, `<longDescription>${desc}</longDescription>`);
  putXml = putXml.replace(/<shortDescription>[^<]*<\/shortDescription>/, `<shortDescription>${desc}</shortDescription>`);
  putXml = putXml.replace(/(<texts\b[^/]*?)longText="[^"]*"/, `$1longText="${desc}"`);
  putXml = putXml.replace(/(<texts\b[^/]*?)shortText="[^"]*"/, `$1shortText="${desc}"`);
  if (bwLangSap) {
    putXml = putXml.replace(/(<texts\b[^/]*?)language="[^"]*"/, `$1language="${bwLangSap}"`);
  }
  putXml = putXml.replace(/\badtcore:description="[^"]*"/, `adtcore:description="${desc}"`);
  putXml = putXml.replace(/<infoArea>[^<]*<\/infoArea>/, `<infoArea>${infoArea}</infoArea>`);
  putXml = putXml.replace(/(<sourceField\b[^/]*?)\bdescription="[^"]*"/, `$1description="${desc}"`);
  putXml = putXml.replace(/(<sourceField\b[^/]*?)\bshortDescription="[^"]*"/, `$1shortDescription="${desc}"`);
  if (args.bex_description) putXml = setBexDescription(putXml, args.bex_description);
  if (args.short_description) putXml = setShortDescription(putXml, args.short_description);

  // Step 6: Insert compoundParent elements if compound_infoobjects is provided (CHA only)
  if (args.compound_infoobjects && args.compound_infoobjects.length > 0) {
    const freshClient = createClientFromEnv();
    const compoundParentElements: string[] = [];
    for (const parent of args.compound_infoobjects) {
      const parentLower = parent.toLowerCase();
      const parentUpper = parent.toUpperCase();
      // coBWeb: a parent created moments ago in the same call is not in BW's cache yet; read
      // past the cache, and the saved version when it is not active yet.
      const parentGet = await freshClient
        .get(`/sap/bw/modeling/iobj/${bwSeg(parentLower)}/a?forceCacheUpdate=true`, MEDIA_TYPES['iobj'])
        .catch(() => freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(parentLower)}/m?forceCacheUpdate=true`, MEDIA_TYPES['iobj']));
      const parentXml = parentGet.body;
      const parentProps = parseInfoObjectProps(parentXml);
      const parentLongDescMatch = parentXml.match(/<longDescription>([^<]+)<\/longDescription>/);
      const parentDescription = parentLongDescMatch?.[1] ?? parentProps.label;
      compoundParentElements.push(
        `<compoundParent` +
        ` description="${parentDescription}"` +
        ` infoObjectType="CHA"` +
        ` name="${parentUpper}"` +
        ` ref="../../${parentLower}/a/model.iobj#//"` +
        ` dataType="${parentProps.dataType}"` +
        ` length="${parentProps.length}">` +
        `<referencedCharacteristic xsi:type="iobj:ReferencedInfoObject" description=""/>` +
        `</compoundParent>`
      );
    }
    const compoundParentXml = compoundParentElements.join('\n') + '\n';
    const insertionPoints = [
      '<externalSAPHANAView',
      '<runtimeProperties',
      '<sidTable',
      '</iobj:infoObject>',
    ];
    let inserted = false;
    for (const point of insertionPoints) {
      if (putXml.includes(point)) {
        putXml = putXml.replace(point, compoundParentXml + point);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      throw new Error('Could not find insertion point for compoundParent elements in PUT XML');
    }
  }

  // Step 7: PUT — applies the correct values
  await client.put('iobj', nameLower, lockHandle, putXml, timestamp, args.transport);

  const resultExtra: Record<string, unknown> = {
    dataType: chaDataType,
    length: chaLength,
    conversionRoutine: chaConv,
    withMasterData,
    withTexts,
    lowerCase,
  };
  if (args.referenced_infoobject) resultExtra['referencedInfoObject'] = args.referenced_infoobject.toUpperCase();
  if (args.compound_infoobjects?.length) resultExtra['compoundParents'] = args.compound_infoobjects.map(p => p.toUpperCase());

  return JSON.stringify({
    success: true,
    infoobjectType: 'CHA',
    name: nameUpper,
    infoArea: args.info_area,
    description: desc,
    package: pkg,
    lockHandle,
    ...resultExtra,
    message: `InfoObject '${nameUpper}' created (inactive). Call bw_activate with lock_handle="${lockHandle}" to activate.`,
  });
  } catch (err) {
    await client.unlock('iobj', nameLower).catch(() => {/* best effort */});
    throw err;
  }
}

// ── InfoObject props (used by adso/transformation tools) ─────────────────────

export interface InfoObjectProps {
  conversionRoutine: string;
  label: string;
  dataType: string;
  length: string;
}

/**
 * Parse key properties from an InfoObject XML response.
 * Used by bw_update_adso and bw_update_transformation.
 */
export function parseInfoObjectProps(xml: string): InfoObjectProps {
  const convMatch = xml.match(/conversionRoutine="([^"]+)"/);
  const shortDescMatch = xml.match(/<shortDescription>([^<]+)<\/shortDescription>/);
  const dataTypeMatch = xml.match(/<dataType>([^<]+)<\/dataType>/);
  const lengthMatch = xml.match(/<length>([^<]+)<\/length>/);

  return {
    conversionRoutine: convMatch?.[1] ?? '',
    label: shortDescMatch?.[1] ?? '',
    dataType: dataTypeMatch?.[1] ?? 'CHAR',
    length: lengthMatch?.[1] ?? '20',
  };
}

// ── bwUpdateInfoObject ────────────────────────────────────────────────────────

export interface AttributeDef {
  name: string;
  type: 'DIS' | 'NAV';
  timeDependent?: boolean;
  displayInQuery?: boolean;
  useTextOfOriginalCharacteristic?: boolean;
}

export interface UpdateInfoObjectArgs {
  name: string;
  /** Replaces the whole attribute list; [] removes all attributes, undefined keeps them. */
  attributes?: AttributeDef[];
  description?: string;
  lower_case?: boolean;
  /** coBWeb: allow or forbid hierarchies (characteristics only). */
  hierarchies?: boolean;
  /** coBWeb: version dependency and intervals of the hierarchies. */
  hierarchy_options?: { versionDependent?: boolean; intervals?: boolean; timeDependency?: string; signReversal?: boolean };
  /** coBWeb: master data on or off. */
  master_data?: boolean;
  fixed_unit?: string;
  fixed_currency?: string;
  /** coBWeb: unit characteristic (0CURRENCY, 0UNIT) instead of a fixed currency or unit. */
  unit_infoobject?: string;
  /** coBWeb: text types; null switches texts off. */
  text_types?: TextTypes | null;
  /** coBWeb: description shown in queries. */
  bex_description?: 'short' | 'long';
  /** coBWeb: own short description (max 20 characters). */
  short_description?: string;
  transport?: string;
}

/**
 * bw_update_infoobject — replace the attribute list of a Characteristic InfoObject.
 *
 * Flow:
 * 1. Lock (update — no activity_context)
 * 2. GET /iobj/{name}/m → current XML + timestamp
 * 3. For each attribute: GET /iobj/{attr}/a → description, shortDescription, dataType, length
 * 4. Remove all existing <attributeN .../> elements
 * 5. Remove existing <hanaAttributeMapping type="02"> block
 * 6. Insert new <attributeN> elements before <externalSAPHANAView>
 * 7. If attributes present: insert <hanaAttributeMapping type="02"> before type="03"
 * 8. PUT full XML with timestamp
 * 9. Activate + Unlock (unlock in finally)
 */
export async function bwUpdateInfoObject(
  client: BwClient,
  args: UpdateInfoObjectArgs
): Promise<string> {
  const nameLower = args.name.toLowerCase();
  const nameUpper = args.name.toUpperCase();
  // Omitting attributes leaves the existing list untouched — otherwise a change to any
  // other property (description, lower_case) would silently drop every attribute.
  const replaceAttributes = args.attributes !== undefined;
  const attributes = args.attributes ?? [];

  // Step 1: Lock with the original client (holds the lock session)
  const lockHandle = await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

  try {
    // Step 2: GET current XML — fresh session to avoid SAP session state pollution
    const freshClient = createClientFromEnv();
    const getResult = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
    const timestamp = getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'];
    let xml = getResult.body;

    // ── KYF fast path: only patch fixedUnit / fixedCurrency / description ─────
    const isKyf = /<infoObjectType>KYF<\/infoObjectType>/.test(xml);
    if (isKyf) {
      if (args.lower_case !== undefined) {
        throw new Error(`InfoObject '${nameUpper}' is a Key Figure — lower_case applies to Characteristics (CHA) only.`);
      }
      if (args.description) xml = setDescription(xml, args.description);
      if (args.bex_description) xml = setBexDescription(xml, args.bex_description);
      if (args.short_description) xml = setShortDescription(xml, args.short_description);
      if (args.fixed_unit) {
        const unit = args.fixed_unit.toUpperCase();
        if (/<fixedUnit>/.test(xml)) {
          xml = xml.replace(/<fixedUnit>[^<]*<\/fixedUnit>/, `<fixedUnit>${unit}</fixedUnit>`);
        } else {
          xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedUnit>${unit}</fixedUnit><unitCurrencyInfoObjectRef`);
        }
      }
      if (args.fixed_currency) {
        const cur = args.fixed_currency.toUpperCase();
        if (/<fixedCurrency>/.test(xml)) {
          xml = xml.replace(/<fixedCurrency>[^<]*<\/fixedCurrency>/, `<fixedCurrency>${cur}</fixedCurrency>`);
        } else {
          xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedCurrency>${cur}</fixedCurrency><unitCurrencyInfoObjectRef`);
        }
      }
      // coBWeb: fixed currency/unit and unit characteristic replace each other.
      if (args.fixed_currency || args.fixed_unit) xml = clearUnitInfoObject(xml);
      if (args.unit_infoobject) xml = setUnitInfoObject(xml, args.unit_infoobject);
      await freshClient.put('iobj', nameLower, lockHandle, xml, timestamp, args.transport);
      const activationClient = createClientFromEnv();
      await activationClient.activate('iobj', nameLower, lockHandle);
      return JSON.stringify({
        success: true,
        name: nameUpper,
        message: `InfoObject '${nameUpper}' (KYF) updated and activated.`,
      });
    }

    // Step 3: Fetch referenced InfoObject properties for each attribute
    const attrXmlParts: string[] = [];
    const sourceFieldParts: string[] = [];

    for (const attr of attributes) {
      const attrUpper = attr.name.toUpperCase();
      const attrLower = attr.name.toLowerCase();

      // coBWeb: an attribute created moments ago in the same call is not in BW's cache yet.
      const attrGet = await freshClient
        .get(`/sap/bw/modeling/iobj/${bwSeg(attrLower)}/a?forceCacheUpdate=true`, MEDIA_TYPES['iobj'])
        .catch(() => freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(attrLower)}/m?forceCacheUpdate=true`, MEDIA_TYPES['iobj']));
      const attrXml = attrGet.body;
      const props = parseInfoObjectProps(attrXml);
      const longDescMatch = attrXml.match(/<longDescription>([^<]+)<\/longDescription>/);
      const description = longDescMatch?.[1] ?? props.label;
      const shortDescription = props.label;

      const displayInQuery = attr.displayInQuery ?? true;
      const useTextOfOrig = attr.useTextOfOriginalCharacteristic ?? true;
      const ref = `../../${attrLower}/a/model.iobj#//`;
      // coBWeb: the type of the attribute itself (CHA, KYF, UNI, TIM); key figures, units and
      // time characteristics can be display attributes. Only characteristics navigate.
      const iobjType = attrXml.match(/<infoObjectType>([^<]+)<\/infoObjectType>/)?.[1] ?? 'CHA';
      const timeDependent = attr.timeDependent ?? false;

      if (attr.type === 'NAV') {
        if (iobjType !== 'CHA') {
          throw new Error(`${attrUpper} is a ${({ KYF: 'key figure', UNI: 'unit', TIM: 'time characteristic' } as Record<string, string>)[iobjType] ?? iobjType}; it can be a display attribute, not a navigation attribute.`);
        }
        attrXmlParts.push(
          `<attributeN` +
          ` description="${description}"` +
          ` infoObjectType="CHA"` +
          ` name="${attrUpper}"` +
          ` ref="${ref}"` +
          ` shortDescription="${shortDescription}"` +
          ` calculationScenarioNavigationAttribute="true"` +
          ` dataType="${props.dataType}"` +
          ` displayInQuery="${displayInQuery}"` +
          ` f4HelpOrder="0"` +
          ` length="${props.length}"` +
          (timeDependent ? ` timeDependent="true"` : '') +
          ` type="NAV"` +
          ` useTextOfOriginalCharacteristic="${useTextOfOrig}"/>`
        );
      } else {
        attrXmlParts.push(
          `<attributeN` +
          ` description="${description}"` +
          ` infoObjectType="${iobjType}"` +
          ` name="${attrUpper}"` +
          ` ref="${ref}"` +
          ` shortDescription="${shortDescription}"` +
          ` dataType="${props.dataType}"` +
          ` displayInQuery="${displayInQuery}"` +
          ` f4HelpOrder="0"` +
          ` hasAttributes="false"` +
          ` length="${props.length}"` +
          ` partOfIndex="false"` +
          ` sidKeyFigure="false"` +
          (timeDependent ? ` timeDependent="true"` : '') +
          ` type="DIS"` +
          ` useTextOfOriginalCharacteristic="${useTextOfOrig}"/>`
        );
      }

      sourceFieldParts.push(
        `<sourceField description="${description}" infoObjectType="CHA"` +
        ` name="${attrUpper}" shortDescription="${shortDescription}"/>`
      );
    }

    if (replaceAttributes) {
      // Step 4: Remove all existing <attributeN .../> self-closing elements
      xml = xml.replace(/\s*<attributeN\b[^>]*\/>/g, '');

      // Step 5: Remove existing hanaAttributeMapping type="02" block — only when rebuilding
      // with new attributes. When removing all attributes (empty list), SAP cleans up
      // hanaAttributeMapping type="02" automatically on activation.
      if (attrXmlParts.length > 0) {
        xml = xml.replace(/\s*<hanaAttributeMapping type="02">[\s\S]*?<\/hanaAttributeMapping>/g, '');
      }

      // Step 6: Insert new attributeN elements before <runtimeProperties
      if (attrXmlParts.length > 0) {
        const attrBlock = attrXmlParts.join('\n') + '\n';
        xml = xml.replace(/(<runtimeProperties)/, attrBlock + '$1');
      }

      // Step 7: Insert hanaAttributeMapping type="02" before type="03" if attributes present
      if (sourceFieldParts.length > 0) {
        const hanaMappingBlock =
          `<hanaAttributeMapping type="02">\n` +
          sourceFieldParts.join('\n') + '\n' +
          `</hanaAttributeMapping>\n`;
        xml = xml.replace('<hanaAttributeMapping type="03">', hanaMappingBlock + '<hanaAttributeMapping type="03">');
      }
    }

    if (args.lower_case !== undefined) {
      xml = setLowerCase(xml, args.lower_case);
    }
    if (args.hierarchies !== undefined) xml = setHierarchies(xml, args.hierarchies);
    if (args.hierarchy_options) xml = setHierarchyOptions(xml, args.hierarchy_options); // coBWeb
    if (args.master_data !== undefined) xml = setMasterData(xml, args.master_data); // coBWeb
    else if (replaceAttributes && attributes.length > 0) xml = setMasterData(xml, true); // coBWeb: attributes need master data
    if (args.text_types !== undefined) xml = setTextProperties(xml, args.text_types);

    // Patch description if provided
    if (args.description) xml = setDescription(xml, args.description);
    if (args.bex_description) xml = setBexDescription(xml, args.bex_description);
    if (args.short_description) xml = setShortDescription(xml, args.short_description);

    // Step 8: PUT full XML — same fresh session as GET
    await freshClient.put('iobj', nameLower, lockHandle, xml, timestamp, args.transport);

    // Step 9: Activate — another fresh session (mirrors TRFN pattern)
    const activationClient = createClientFromEnv();
    await activationClient.activate('iobj', nameLower, lockHandle);
  } finally {
    // Unlock with the original lock-session client
    await client.unlock('iobj', nameLower).catch(() => undefined);
  }

  const changes: string[] = [];
  if (replaceAttributes) changes.push(`${attributes.length} attribute(s)`);
  if (args.lower_case !== undefined) changes.push(`lowerCase=${args.lower_case}`);
  if (args.description) changes.push('description');
  if (args.text_types !== undefined) changes.push('texts');
  if (args.bex_description) changes.push('description in queries');
  if (args.short_description) changes.push('short description');

  const result: Record<string, unknown> = { success: true, name: nameUpper };
  if (replaceAttributes) {
    result['attributeCount'] = attributes.length;
    result['attributes'] = attributes.map((a) => ({ name: a.name.toUpperCase(), type: a.type }));
  }
  if (args.lower_case !== undefined) result['lowerCase'] = args.lower_case;
  result['message'] =
    `InfoObject '${nameUpper}' updated and activated` +
    (changes.length > 0 ? ` (${changes.join(', ')}).` : '.');

  return JSON.stringify(result);
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * bw_get_infoobject — read an InfoObject definition (inactive version).
 * Returns raw XML + object status from response headers.
 */
export async function bwGetInfoObject(
  client: BwClient,
  infoObjectName: string
): Promise<string> {
  const accept = MEDIA_TYPES['iobj'];
  const path = `/sap/bw/modeling/iobj/${bwSeg(infoObjectName)}/m`;
  const result = await freshRead(path, accept);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  return `InfoObject: ${infoObjectName.toUpperCase()}\nStatus: ${status}\n\n${result.body}`;
}
