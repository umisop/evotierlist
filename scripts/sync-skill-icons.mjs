import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { skills } from '../src/data/skills.js';
import { skills as grandmasterSkills } from '../src/data/grandmaster-skills.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'public', 'assets', 'skills');
const ids = [...new Set([...skills, ...grandmasterSkills].flatMap(skill => [skill.skillIconId, skill.previousSkillIconId]).filter(Number.isFinite))].sort((a,b) => a-b);

await fs.mkdir(outDir, { recursive: true });
for (const id of ids) {
  const target = path.join(outDir, `${id}.png`);
  try { if ((await fs.stat(target)).size > 250) continue; } catch {}
  const response = await fetch(`https://media.gametora.com/umamusume/skills/icon/${id}.png`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') || '';
  if (!response.ok || !type.includes('image') || bytes.length < 250) throw new Error(`Invalid GameTora skill icon ${id}: ${response.status}, ${type}, ${bytes.length} bytes`);
  await fs.writeFile(target, bytes);
  console.log(`Downloaded skill icon ${id}.png`);
}
console.log(`GameTora skill icons ready: ${ids.length}`);
