import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Minimal GameTora Evolution Skill importer.
 *
 * GameTora's skill records identify Evolution Skills with rarity=6 and provide
 * their owning character-card IDs in `char` (or a localized `loc.*.char` list).
 * We join those IDs to character-cards.card_id. This is deliberately only a
 * skill-to-owner mapping: no support-card, biography, aptitude, or event imports.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'src', 'data');
const PUBLIC_DIR = path.join(ROOT, 'public', 'data');
const RAW_DIR = path.join(ROOT, 'data', 'raw-gametora');
const CACHE_DIR = path.join(ROOT, 'data', 'cache');
const IMAGE_DIR = path.join(ROOT, 'public', 'assets', 'characters');
const RELEASE_CACHE_FILE = path.join(CACHE_DIR, 'jp-release-dates.json');

const ORIGIN = 'https://gametora.com';
const MANIFEST_URL = `${ORIGIN}/data/manifests/umamusume.json`;
const START_DATE = '2021-02-24';
const CUTOFF_DATE = '2023-07-31';
const IMPORT_SCHEMA_VERSION = 6;
const GRANDMASTER_CARD_IDS = new Set([105701,106601,108501,108301,106902,107102,107601,110501,104102,106202,110601,108401,101202,105102,105501,104802,105302,110401,107001,100202,103202]);
const ENDPOINTS = [
  {
    cardId: 103202,
    character: 'Agnes Tachyon',
    outfit: 'Summer',
  },
  {
    cardId: 100202,
    character: 'Silence Suzuka',
    outfit: 'Summer',
  },
];
const DOCUMENTS = [
  ['skills', 'skills'],
  ['characters', 'characters'],
  ['character-cards', 'characterCards'],
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const asArray = value => Array.isArray(value)
  ? value
  : value && typeof value === 'object' ? Object.values(value) : [];
const keyOf = value => String(value ?? '').trim();

async function fetchResponse(url, accept = '*/*') {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 UmaEvolutionTierlistMaker/4.5',
          'accept-language': 'ja,en-US;q=0.9,en;q=0.8',
          accept,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 1200);
    }
  }
  throw lastError;
}

async function fetchJson(url) {
  const response = await fetchResponse(url, 'application/json,text/plain,*/*');
  const body = await response.text();
  try { return JSON.parse(body); }
  catch { throw new Error(`GameTora returned invalid JSON: ${url}`); }
}

async function fetchHtml(url) {
  const response = await fetchResponse(url, 'text/html,application/xhtml+xml,*/*');
  return response.text();
}

function decodeHtml(value) {
  return String(value)
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function visiblePageText(html) {
  return decodeHtml(String(html)
    .replace(/<script\b[^>]*\bsrc=["'][^"']*["'][^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u200b-\u200f\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')).trim();
}

function parseDateString(value) {
  if (value == null || value === '') return null;
  const raw = clean(value);
  let match = raw.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (match) return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  match = raw.match(/(20\d{2})年\s*(\d{1,2})月\s*(\d{1,2})日/);
  if (match) return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  return null;
}

function parseJapaneseReleaseDate(html) {
  const text = visiblePageText(html);
  for (const label of [...text.matchAll(/実装日/g)]) {
    const area = text.slice(label.index, label.index + 180);
    const date = parseDateString(area);
    if (date) return date;
  }
  return null;
}


function parseEvolutionPageDetails(html, name) {
  const text = visiblePageText(html).replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  const heading = lower.lastIndexOf('evolved skills');
  let section = heading >= 0 ? text.slice(heading) : text;
  const eventIndex = section.toLowerCase().indexOf('skills from events');
  if (eventIndex >= 0) section = section.slice(0, eventIndex);
  const lowerSection = section.toLowerCase();
  const lowerName = String(name).toLowerCase();
  const positions = [];
  let cursor = 0;
  while ((cursor = lowerSection.indexOf(lowerName, cursor)) >= 0) { positions.push(cursor); cursor += lowerName.length; }
  if (!positions.length) return { releaseDate: null, description: null };
  const monthPattern = /Upcoming\s*~?\s*(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2})/gi;
  const monthNumbers = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  let releaseDate = null;
  let description = null;
  for (const position of positions) {
    // GameTora places an upcoming label in the Conditions header for each
    // individual evolved-skill card. Limit the lookup to that card so a date
    // from a previous EVO can never leak into the next skill.
    const before = section.slice(0, position);
    const conditionStart = before.toLowerCase().lastIndexOf('conditions:');
    const cardHeader = before.slice(conditionStart >= 0 ? conditionStart : Math.max(0, position - 500));
    const latest = [...cardHeader.matchAll(monthPattern)].at(-1);
    releaseDate = latest
      ? latest[2] + '-' + monthNumbers[latest[1].slice(0, 3).toLowerCase()] + '-01'
      : null;
    const after = section.slice(position + lowerName.length);
    const boundaries = ['Conditions:', 'Skills from events', 'Career Timeline'].map(label => after.toLowerCase().indexOf(label.toLowerCase())).filter(index => index >= 0);
    const finish = boundaries.length ? Math.min(...boundaries) : Math.min(after.length, 500);
    const candidate = after.slice(0, finish).replace(/^\s*(?:Image)?Details\s*/i, '').trim();
    if (candidate && !candidate.startsWith('Image')) description = candidate;
  }
  return { releaseDate, description };
}

function cardSlug(card, characterName) {
  const raw = clean(card.url_name || card.urlName);
  if (raw) return raw.replace(/^\/+|\/+$/g, '');
  const id = Number(card.card_id);
  const slug = clean(characterName).normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${id}-${slug}`;
}

function characterNameFor(card, baseCharacter) {
  const name = clean(card.name_en || baseCharacter.en_name || baseCharacter.name_en || card.name || baseCharacter.jp_name);
  return name.replace(/\s*\([^)]*\)\s*$/, '').trim() || `Character ${card.char_id}`;
}

function displayOutfit(card, cardId) {
  const endpoint = ENDPOINTS.find(item => item.cardId === Number(cardId));
  if (endpoint) return endpoint.outfit;
  const fullName = clean(card.name_en || card.name || '');
  const suffix = fullName.match(/\(([^)]+)\)\s*$/);
  if (suffix) return clean(suffix[1]);
  const explicit = clean(card.title_en_gl || card.outfit_en || card.costume_en || card.variant_en || card.version_en || '');
  if (!explicit || ['normal', 'original', 'default'].includes(explicit.toLowerCase())) return 'Original';
  return explicit;
}

function skillName(skill) {
  return clean(skill?.name_en || skill?.enname || skill?.loc?.en?.name || skill?.loc?.en?.text || skill?.jpname || skill?.name_ja || skill?.name);
}

function normalizeOwnerIds(value) {
  if (value == null) return [];
  let values;
  if (Array.isArray(value)) values = value;
  else if (typeof value === 'object') {
    const direct = value.card_id ?? value.cardId ?? value.char_card_id ?? value.id ?? value.char;
    if (direct != null) values = [direct];
    else {
      // Also tolerate a keyed owner map such as { "100202": true }.
      const numericKeys = Object.keys(value).filter(key => /^\d+$/.test(key));
      values = numericKeys.length ? numericKeys : Object.values(value);
    }
  } else values = [value];
  const flattened = values.flatMap(item => Array.isArray(item) ? item : [item]);
  return [...new Set(flattened.map(item => {
    if (item && typeof item === 'object') {
      return keyOf(item.card_id ?? item.cardId ?? item.char_card_id ?? item.id ?? item.char);
    }
    return keyOf(item);
  }).filter(value => /^\d+$/.test(value)))];
}

function getEvolutionOwnerCardIds(skill) {
  // Rarity 6 is GameTora's Evolution Skill category. `char` lists owner card IDs.
  // Prefer raw JP ownership, then localized fields as compatibility fallbacks.
  const candidates = [skill?.char, skill?.loc?.ja?.char, skill?.loc?.en?.char];
  for (const candidate of candidates) {
    const ids = normalizeOwnerIds(candidate);
    if (ids.length) return ids;
  }
  return [];
}

const EFFECT_TYPE_NAMES = {
  1: 'Speed stat', 2: 'Stamina stat', 3: 'Power stat', 4: 'Guts stat', 5: 'Wisdom stat',
  6: 'Strategy change', 7: 'Stamina drain rate', 8: 'Field of vision', 9: 'Stamina recovery',
  10: 'Start delay reduction', 11: 'Force overtake inside', 12: 'Force overtake outside',
  13: 'Panic duration', 14: 'Start delay', 21: 'Current speed', 22: 'Current speed',
  27: 'Target speed', 28: 'Lane movement speed', 29: 'Panic chance', 30: 'Push chance',
  31: 'Acceleration', 32: 'All stats', 35: 'Lane target', 36: 'Random skill activation',
  37: 'Random rare skill activation', 38: 'Debuff immunity', 39: 'Debuff strength',
  40: 'Debuff strength when another skill activates', 41: 'Unique skill activation',
  48: 'Zenkai Spurt effect', 49: 'Unique skill reactivation',
  50: 'Popularity requirement override',
  501: 'Challenge Match bonus', 502: 'Challenge Match status bonus', 503: 'Challenge Match motivation bonus',
};

const EFFECT_TARGET_NAMES = {
  4: 'Runners in focus', 9: 'Runners ahead', 10: 'Runners behind',
  11: 'Other team members', 20: 'Rushing runner',
};

function getEnglishSkillDescription(skill) {
  const candidates = [skill?.desc_en, skill?.loc?.en?.desc, skill?.loc?.en?.description, skill?.endesc];
  for (const candidate of candidates) {
    const value = clean(candidate);
    if (!value || value.length > 1200) continue;
    // Some cached GameTora records accidentally contain serialized event JSON
    // in desc_en. Reject that payload and fall through to the global EN text.
    if ((/\\\\?"/.test(value) && /[{}\[\]]/.test(value)) || /\"(?:c|i|n|o|r|t|v)\"\s*:/.test(value)) continue;
    return value;
  }
  return '';
}

function summarizeSkillEffects(skill) {
  if (!skill) return null;
  const groups = getGlobalEnglishConditionGroups(skill);
  const baseDuration = [...new Set(groups.map(group => Number(group.base_time)).filter(time => Number.isFinite(time) && time > 0).map(time => time / 10000))];
  const conditionCount = groups.length;
  const effects = groups.flatMap((group, groupIndex) => (group.effects || []).map((effect, effectIndex) => {
    const type = Number(effect.type);
    const specialWithoutNumber = [6, 50].includes(type);
    const rawValue = Number(effect.value);
    const value = !specialWithoutNumber && Number.isFinite(rawValue) ? rawValue / 10000 : null;
    const target = effect.target == null ? null : Number(effect.target);
    const targetDetails = effect.target_details == null ? null : Number(effect.target_details);
    const targetName = EFFECT_TARGET_NAMES[target] || null;
    const targetLabel = targetName && targetDetails === 3 && [9, 10].includes(target)
      ? '3 ' + targetName.toLowerCase()
      : targetName;
    return {
      name: EFFECT_TYPE_NAMES[type] || 'GameTora effect type ' + type,
      value, target, targetDetails, targetLabel,
      conditionIndex: groupIndex + 1, conditionEffectIndex: effectIndex + 1, conditionCount,
    };
  }));
  return { description: getEnglishSkillDescription(skill), baseDuration, effects };
}

function isEvolutionSkill(skill) {
  return Number(skill?.rarity) === 6;
}

async function ensurePortrait(charId, cardId) {
  await fs.mkdir(IMAGE_DIR, { recursive: true });
  const filename = `${cardId}.png`;
  const localPath = path.join(IMAGE_DIR, filename);
  try {
    const stat = await fs.stat(localPath);
    if (stat.size > 500) return `/assets/characters/${filename}`;
  } catch { /* download below */ }
  const url = `${ORIGIN}/images/umamusume/characters/thumb/chara_stand_${charId}_${cardId}.png`;
  const response = await fetchResponse(url, 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8');
  const type = response.headers.get('content-type') || '';
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!type.toLowerCase().startsWith('image/') || bytes.length < 500) {
    throw new Error(`Invalid portrait response for card ${cardId}: ${type} (${bytes.length} bytes)`);
  }
  const temp = `${localPath}.tmp`;
  await fs.writeFile(temp, bytes);
  await fs.rename(temp, localPath);
  return `/assets/characters/${filename}`;
}

async function readReleaseCache() {
  try { return JSON.parse(await fs.readFile(RELEASE_CACHE_FILE, 'utf8')); }
  catch { return {}; }
}

function dateFromCard(card) {
  // Keep a small compatibility list in case GameTora adds/renames this field.
  return parseDateString(card.release_jp || card.releaseJP || card.release_date_jp || card.releaseDateJp);
}

async function getJpReleaseDate(card, character, cache, refresh = false) {
  const cardId = String(card.card_id);
  const directDate = dateFromCard(card);
  if (directDate) return { date: directDate, source: 'GameTora character-cards release_jp' };
  if (!refresh && cache[cardId] && (cache[cardId].date || cache[cardId].notReleased)) {
    return { date: cache[cardId].date || null, source: cache[cardId].notReleased ? 'not released on JP' : 'cached GameTora JP character page' };
  }
  const slug = cardSlug(card, character);
  const url = `${ORIGIN}/ja/umamusume/characters/${slug}`;
  const html = await fetchHtml(url);
  const date = parseJapaneseReleaseDate(html);
  if (date) {
    cache[cardId] = { date, url, checkedAt: new Date().toISOString() };
    return { date, source: 'GameTora Japanese character page' };
  }
  const text = visiblePageText(html);
  if (text.includes('実装日') && /実装日[\s\S]{0,100}\?{2,}/.test(text)) {
    cache[cardId] = { date: null, url, checkedAt: new Date().toISOString(), notReleased: true };
    return { date: null, source: 'not released on JP' };
  }
  throw new Error(`Cannot verify JP release date for ${character} (${cardId}). Checked ${url}.`);
}

async function mapLimit(items, limit, fn) {
  const result = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      result[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return result;
}

function getGlobalEnglishConditionGroups(skill) {
  const globalGroups = skill?.loc?.en?.condition_groups;
  if (Array.isArray(globalGroups) && globalGroups.length) return globalGroups;
  return Array.isArray(skill?.condition_groups) ? skill.condition_groups : [];
}

function summarizeTechnicalConditions(skill) {
  return getGlobalEnglishConditionGroups(skill).map(group => ({ condition: group.condition || null, precondition: group.precondition || null })).filter(group => group.condition || group.precondition);
}

function hasCompleteGrandmaster(text) {
  const charactersMatch = text.match(/export const characters = (\[[\s\S]*?\]);\s*export const skills =/);
  const skillsMatch = text.match(/export const skills = (\[[\s\S]*?\]);\s*$/);
  if (!charactersMatch || !skillsMatch) return false;
  try { return JSON.parse(charactersMatch[1]).length === 21 && JSON.parse(skillsMatch[1]).length >= 42; } catch { return false; }
}

function hasCompleteDatabase(text) {
  const metaMatch = text.match(/export const metadata = (\{[\s\S]*?\});\s*export const characters =/);
  const charMatch = text.match(/export const characters = (\[[\s\S]*?\]);\s*export const skills =/);
  const skillMatch = text.match(/export const skills = (\[[\s\S]*?\]);\s*$/);
  if (!metaMatch || !charMatch || !skillMatch) return false;
  try {
    const meta = JSON.parse(metaMatch[1]);
    const characters = JSON.parse(charMatch[1]);
    const skills = JSON.parse(skillMatch[1]);
    return meta.source === 'GameTora'
      && meta.importSchemaVersion === IMPORT_SCHEMA_VERSION
      && meta.mappingMethod === 'skills.rarity=6 + skills.char[] → character-cards.card_id'
      && meta.jpReleaseStart === START_DATE && meta.jpReleaseCutoff === CUTOFF_DATE
      && characters.length >= 40 && skills.length >= 80
      && ENDPOINTS.every(endpoint => meta.endpoints?.some(row =>
        Number(row.cardId) === endpoint.cardId && Array.isArray(row.skills) && row.skills.length > 0));
  } catch { return false; }
}

async function main() {
  const ifNeeded = process.argv.includes('--if-needed');
  const refreshDates = process.argv.includes('--refresh-release-dates');
  const generatedJsPath = path.join(DATA_DIR, 'skills.js');

  if (ifNeeded) {
    try {
      const current = await fs.readFile(generatedJsPath, 'utf8');
      const grandmaster = await fs.readFile(path.join(DATA_DIR, 'grandmaster-skills.js'), 'utf8').catch(() => '');
      if (hasCompleteDatabase(current) && hasCompleteGrandmaster(grandmaster)) {
        console.log('Complete GameTora Evolution Skill database already exists.');
        return;
      }
    } catch { /* first sync */ }
  }

  console.log('GameTora source: downloading skills + character cards.');
  console.log('Mapping: skills[rarity=6].char[] → character-cards[].card_id.');
  const manifest = await fetchJson(MANIFEST_URL);
  const payloads = {};
  for (const [manifestKey, localKey] of DOCUMENTS) {
    const hash = manifest[manifestKey];
    if (!hash) throw new Error(`GameTora manifest is missing ${manifestKey}.`);
    const url = `${ORIGIN}/data/umamusume/${manifestKey}.${hash}.json`;
    await sleep(180);
    payloads[localKey] = await fetchJson(url);
    console.log(`  ✓ ${manifestKey}: ${asArray(payloads[localKey]).length.toLocaleString()} records`);
  }

  await fs.mkdir(RAW_DIR, { recursive: true });
  for (const [manifestKey, localKey] of DOCUMENTS) {
    await fs.writeFile(path.join(RAW_DIR, `${manifestKey}.json`), JSON.stringify(payloads[localKey]), 'utf8');
  }

  const rawCards = asArray(payloads.characterCards);
  const rawCharacters = asArray(payloads.characters);
  const rawSkills = asArray(payloads.skills);
  if (rawCards.length < 100 || rawCharacters.length < 50 || rawSkills.length < 500) {
    throw new Error(`Unexpected GameTora source sizes (cards=${rawCards.length}, characters=${rawCharacters.length}, skills=${rawSkills.length}).`);
  }

  const charById = new Map(rawCharacters.map(row => [keyOf(row.char_id ?? row.id), row]));
  const cardById = new Map(rawCards.map(card => [keyOf(card.card_id), card]));
  const skillsByCardId = new Map();
  const evolutionRows = rawSkills.filter(isEvolutionSkill);
  let evolutionSkillsWithoutOwners = 0;
  const ownerCardIdsNotFound = new Set();

  for (const skill of evolutionRows) {
    const ownerIds = getEvolutionOwnerCardIds(skill);
    if (!ownerIds.length) {
      evolutionSkillsWithoutOwners += 1;
      continue;
    }
    for (const ownerId of ownerIds) {
      if (!cardById.has(ownerId)) {
        ownerCardIdsNotFound.add(ownerId);
        continue;
      }
      if (!skillsByCardId.has(ownerId)) skillsByCardId.set(ownerId, []);
      const list = skillsByCardId.get(ownerId);
      if (!list.some(existing => keyOf(existing.id) === keyOf(skill.id))) list.push(skill);
    }
  }

  const cardsWithMappings = [...skillsByCardId.keys()].map(cardId => cardById.get(cardId));
  console.log(`Found ${evolutionRows.length} Evolution Skill records (GameTora rarity=6).`);
  console.log(`Mapped ${cardsWithMappings.length} character/outfit cards from skill owner IDs.`);
  if (evolutionSkillsWithoutOwners) console.warn(`  ! ${evolutionSkillsWithoutOwners} Evolution Skill records had no owner-card ID.`);
  if (ownerCardIdsNotFound.size) console.warn(`  ! ${ownerCardIdsNotFound.size} owner-card IDs were not present in character-cards.`);
  if (cardsWithMappings.length < 40) {
    const sample = evolutionRows.slice(0, 8).map(skill => ({
      id: skill.id,
      rarity: skill.rarity,
      name_en: skill.name_en,
      char: skill.char,
      locKeys: Object.keys(skill.loc || {}),
      locJaChar: skill.loc?.ja?.char,
      locEnChar: skill.loc?.en?.char,
    }));
    const diagnosticPath = path.join(ROOT, 'data', 'gametora-evolution-schema-diagnostic.json');
    await fs.mkdir(path.dirname(diagnosticPath), { recursive: true });
    await fs.writeFile(diagnosticPath, JSON.stringify({
      createdAt: new Date().toISOString(),
      counts: { cards: rawCards.length, characters: rawCharacters.length, skills: rawSkills.length, evolutionSkills: evolutionRows.length, mappedCards: cardsWithMappings.length },
      characterCardKeys: Object.keys(rawCards[0] || {}),
      skillKeys: Object.keys(rawSkills[0] || {}),
      evolutionSkillSamples: sample,
    }, null, 2), 'utf8');
    throw new Error(`Only ${cardsWithMappings.length} character/outfit cards were mapped from GameTora rarity=6 skill owner IDs. Diagnostic: ${diagnosticPath}`);
  }

  const releaseCache = await readReleaseCache();
  console.log(`Verifying Japanese release dates for ${cardsWithMappings.length} Evolution Skill owners...`);
  let checked = 0;
  const datedCards = await mapLimit(cardsWithMappings, 4, async card => {
    const base = charById.get(keyOf(card.char_id)) || {};
    const character = characterNameFor(card, base);
    const release = await getJpReleaseDate(card, character, releaseCache, refreshDates);
    checked += 1;
    if (checked % 25 === 0 || checked === cardsWithMappings.length) console.log(`  checked ${checked}/${cardsWithMappings.length}`);
    return { card, character, release };
  });
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.writeFile(RELEASE_CACHE_FILE, JSON.stringify(releaseCache, null, 2), 'utf8');

  const included = datedCards.filter(row => row.release.date && row.release.date >= START_DATE && row.release.date <= CUTOFF_DATE);
  const endpointRows = ENDPOINTS.map(endpoint => {
    const row = included.find(item => Number(item.card.card_id) === endpoint.cardId);
    if (!row) throw new Error(`Cutoff character not found in the selected JP date range: ${endpoint.character} Summer (${endpoint.cardId}).`);
    const skillCount = (skillsByCardId.get(String(endpoint.cardId)) || []).length;
    if (!skillCount) throw new Error(`${endpoint.character} Summer (${endpoint.cardId}) has no Evolution Skills mapped from GameTora skill owner IDs.`);
    return { ...endpoint, row };
  });
  if (included.length < 40) throw new Error(`Only ${included.length} Evolution Skill owners fall within the JP release range; refusing a partial import.`);

  const output = [];
  const characters = [];
  const endpointSummaries = [];
  const ownerCardsWithoutNames = [];
  const missingSkillIds = [];
  const seen = new Set();

  for (const row of included) {
    const card = row.card;
    const cardId = Number(card.card_id);
    const charId = Number(card.char_id);
    const outfit = displayOutfit(card, cardId);
    const allValid = skillsByCardId.get(String(cardId)) || [];
    // Keep the original two Evolution Skills for each outfit. Later GameTora
    // additions use alternate slot suffixes (121/221/311).
    const valid = allValid.length > 2
      ? allValid.filter(skill => ['111', '211'].includes(keyOf(skill.id).slice(-3)))
      : allValid;
    const unnamed = valid.filter(skill => !skillName(skill));
    for (const skill of unnamed) missingSkillIds.push({ cardId, character: row.character, outfit, skillId: keyOf(skill.id) });
    const namedSkills = valid.filter(skill => skillName(skill));
    if (!namedSkills.length) continue;

    let portrait;
    try { portrait = await ensurePortrait(charId, cardId); }
    catch (error) {
      portrait = `${ORIGIN}/images/umamusume/characters/thumb/chara_stand_${charId}_${cardId}.png`;
      console.warn(`  ! portrait ${cardId}: ${error.message}`);
    }

    const profileUrl = `${ORIGIN}/umamusume/characters/${cardSlug(card, row.character)}`;
    characters.push({ id: String(cardId), cardId, charId, name: row.character, outfit, releaseDate: row.release.date, image: portrait, profileUrl });

    for (const skill of namedSkills) {
      const skillId = keyOf(skill.id);
      const uniqueId = `${cardId}-${skillId}`;
      if (seen.has(uniqueId)) continue;
      seen.add(uniqueId);
      const previousRawSkill = skill.pre_evo?.old ? rawSkills.find(item => keyOf(item.id) === keyOf(skill.pre_evo.old)) : null;
      output.push({
        id: uniqueId,
        skillIconId: Number(skill.iconid) || null,
        skillIcon: skill.iconid ? `/assets/skills/${Number(skill.iconid)}.png` : null,
        previousSkillIconId: Number(previousRawSkill?.iconid) || null,
        previousSkillIcon: previousRawSkill?.iconid ? `/assets/skills/${Number(previousRawSkill.iconid)}.png` : null,
        gameSkillId: Number(skill.id),
        evolutionReleaseDate: null,
        character: row.character,
        outfit,
        characterCardId: cardId,
        name: skillName(skill),
        previousSkill: previousRawSkill ? skillName(previousRawSkill) : null,
        previousDescription: previousRawSkill ? getEnglishSkillDescription(previousRawSkill) || null : null,
        previousEffects: summarizeSkillEffects(previousRawSkill),
        evolutionEffects: summarizeSkillEffects(skill),
        previousTechnicalConditions: summarizeTechnicalConditions(previousRawSkill),
        evolutionTechnicalConditions: summarizeTechnicalConditions(skill),
        portrait,
        profileUrl,
        releaseDate: row.release.date,
        source: `${ORIGIN}/umamusume/characters/${cardSlug(card, row.character)}`,
      });
    }
  }

  console.log('Reading per-skill upcoming evolution dates from GameTora character pages...');
  const scheduleByCard = new Map();
  await mapLimit([...new Set(output.map(skill => skill.characterCardId))], 3, async cardId => {
    const card = cardById.get(keyOf(cardId));
    const base = charById.get(keyOf(card?.char_id)) || {};
    const character = characterNameFor(card || {}, base);
    const url = `${ORIGIN}/umamusume/characters/${cardSlug(card || {}, character)}`;
    try { scheduleByCard.set(cardId, await fetchHtml(url)); }
    catch (error) { console.warn(`  ! release schedule ${cardId}: ${error.message}`); scheduleByCard.set(cardId, null); }
  });
  for (const skill of output) {
    const html = scheduleByCard.get(skill.characterCardId);
    const pageDetails = html ? parseEvolutionPageDetails(html, skill.name) : { releaseDate: null, description: null };
    skill.evolutionReleaseDate = pageDetails.releaseDate || null;
    
  }

  for (const endpoint of endpointRows) {
    const cardId = Number(endpoint.row.card.card_id);
    const names = output.filter(skill => skill.characterCardId === cardId).map(skill => skill.name);
    endpointSummaries.push({ cardId, character: endpoint.character, outfit: endpoint.outfit, skills: names });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: 'GameTora public static JSON',
    mappingMethod: 'skills.rarity=6 + skills.char[] → character-cards.card_id',
    jpReleaseStart: START_DATE,
    jpReleaseCutoff: CUTOFF_DATE,
    totalCharacterCards: rawCards.length,
    evolutionSkillRecords: evolutionRows.length,
    evolutionSkillsWithoutOwners,
    ownerCardIdsNotFound: [...ownerCardIdsNotFound],
    cardsWithEvolutionSkills: cardsWithMappings.length,
    inScopeCharacterOutfitsWithEvolutionSkills: characters.length,
    evolutionSkillCount: output.length,
    missingSkillIds,
    ownersSkippedForMissingSkillNames: ownerCardsWithoutNames,
    endpoints: endpointSummaries,
  };
  const reportPath = path.join(ROOT, 'data', 'gametora-evolution-sync-report.json');
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

  if (missingSkillIds.length) throw new Error(`${missingSkillIds.length} Evolution Skills have no English display name. See ${reportPath}.`);
  if (endpointSummaries.some(endpoint => endpoint.skills.length === 0)) {
    const details = endpointSummaries.filter(endpoint => endpoint.skills.length === 0)
      .map(endpoint => `${endpoint.character} (${endpoint.cardId})`).join('; ');
    throw new Error(`No Evolution Skills were mapped to cutoff characters: ${details}. See ${reportPath}.`);
  }
  if (characters.length < 40 || output.length < 80) {
    throw new Error(`Partial import detected (owners=${characters.length}, Evolution Skills=${output.length}). Old database was not overwritten.`);
  }

  output.sort((a, b) => a.character.localeCompare(b.character) || a.outfit.localeCompare(b.outfit) || a.name.localeCompare(b.name));
  characters.sort((a, b) => a.name.localeCompare(b.name) || a.outfit.localeCompare(b.outfit));
  const metadata = {
    source: 'GameTora',
    importSchemaVersion: IMPORT_SCHEMA_VERSION,
    sourceUrl: `${ORIGIN}/umamusume/characters`,
    manifestUrl: MANIFEST_URL,
    syncedAt: new Date().toISOString(),
    server: 'Global / EN effects; JP outfit-release dates',
    jpReleaseStart: START_DATE,
    jpReleaseCutoff: CUTOFF_DATE,
    mappingMethod: 'skills.rarity=6 + skills.char[] → character-cards.card_id',
    effectsSource: 'GameTora loc.en.condition_groups; shared skill groups as fallback',
    characterOutfitCount: characters.length,
    evolutionSkillCount: output.length,
    endpoints: endpointSummaries,
  };
  const grandmasterCharacters = characters.filter(character => GRANDMASTER_CARD_IDS.has(Number(character.cardId)));
  const grandmasterSkills = output.filter(skill => GRANDMASTER_CARD_IDS.has(Number(skill.characterCardId)));
  if (grandmasterCharacters.length !== 21 || grandmasterSkills.length < 42) throw new Error(`Grand Masters catalog incomplete (outfits=${grandmasterCharacters.length}, skills=${grandmasterSkills.length}).`);
  const grandmasterMetadata = { source: 'GameTora', sourceUrl: `${ORIGIN}/umamusume/characters`, server: 'Global', scenario: 'Grand Masters', releaseStart: '2023-02-24', releaseEndExclusive: '2023-08-24', characterOutfitCount: grandmasterCharacters.length, evolutionSkillCount: grandmasterSkills.length, excludedUpcomingSkillCount: 0, syncedAt: new Date().toISOString() };
  const generatedGrandmasterJs = [
    '// Generated from all GameTora Grand Masters outfits and their Evolution Skills.',
    `export const sourceUrl = ${JSON.stringify(grandmasterMetadata.sourceUrl)};`,
    `export const metadata = ${JSON.stringify(grandmasterMetadata, null, 2)};`,
    `export const characters = ${JSON.stringify(grandmasterCharacters, null, 2)};`,
    `export const skills = ${JSON.stringify(grandmasterSkills, null, 2)};`,
    '',
  ].join('\n');
  const generatedJs = [
    '// Generated from GameTora skills (rarity=6 Evolution Skills) and their owner card IDs. Do not hand-edit.',
    `export const sourceUrl = ${JSON.stringify(metadata.sourceUrl)};`,
    `export const manifestUrl = ${JSON.stringify(MANIFEST_URL)};`,
    `export const cutoff = ${JSON.stringify(`JP initial roster (${START_DATE}) → Summer Agnes Tachyon + Summer Silence Suzuka (${CUTOFF_DATE}), inclusive`)};`,
    `export const metadata = ${JSON.stringify(metadata, null, 2)};`,
    `export const characters = ${JSON.stringify(characters, null, 2)};`,
    `export const skills = ${JSON.stringify(output, null, 2)};`,
    '',
  ].join('\n');
  const jsonPath = path.join(PUBLIC_DIR, 'game-tora-evolution-skills.json');
  const syncReportPath = path.join(PUBLIC_DIR, 'game-tora-sync-report.json');
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(PUBLIC_DIR, { recursive: true });
  const pending = [
    [generatedJsPath, generatedJs],
    [path.join(DATA_DIR, 'grandmaster-skills.js'), generatedGrandmasterJs],
    [path.join(PUBLIC_DIR, 'grandmaster-evolution-skills.json'), JSON.stringify({ metadata: grandmasterMetadata, characters: grandmasterCharacters, skills: grandmasterSkills }, null, 2)],
    [jsonPath, JSON.stringify({ metadata, characters, skills: output }, null, 2)],
    [syncReportPath, JSON.stringify(report, null, 2)],
  ];
  for (const [file, content] of pending) await fs.writeFile(`${file}.tmp`, content, 'utf8');
  for (const [file] of pending) await fs.rename(`${file}.tmp`, file);

  console.log('\nGameTora Evolution Skill sync completed.');
  console.log(`  JP character/outfit cards with Evolution Skills: ${characters.length}`);
  console.log(`  Evolution Skills imported: ${output.length}`);
  console.log(`  Summer Agnes Tachyon: ${endpointSummaries.find(item => item.cardId === 103202).skills.join(' · ')}`);
  console.log(`  Summer Silence Suzuka: ${endpointSummaries.find(item => item.cardId === 100202).skills.join(' · ')}`);
  console.log(`  Report: ${reportPath}`);
}

main().catch(error => {
  console.error('\nGAMETORA EVOLUTION SKILL SYNC FAILED');
  console.error(error?.stack || error);
  console.error('The existing database was not overwritten.');
  process.exitCode = 1;
});
