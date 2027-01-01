// Measures how well a local Ollama model files documents with Tagvico's own
// prompt and its own reading of the answer: sender, type, date, and whether the
// title and the tags are in the language of the document.
//
//   pnpm build:backend
//   node scripts/benchmark-filing.mjs [--model qwen3.5:4b] [--runs 2]
//     [--set tuning|held-back|all] [--only <id>,<id>] [--url http://127.0.0.1:11434]
//     [--app <built checkout>] [--output <file>] [--quiet]
//   node scripts/benchmark-filing.mjs --score <file>   counts a saved run again
//
// Settings such as CUSTOM_PROMPT are read from the environment, so their effect
// can be measured too. Paperless is not needed. The documents are made up, see
// benchmark-filing-documents.mjs. This is slow without a graphics card and its
// numbers move between runs, so it is not part of the tests: use several runs.
//
// The language check knows the words of the document itself and those in
// benchmark-filing-words.mjs. A title or tag with any other word is counted as
// "to check" and printed with a "?" for a person. An answer without a title, a tag
// or a type counts as "missing", never as right.
//
// Every answer is saved at once. The same command with the same --output goes on
// after the last saved one.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DOCUMENTS } from './benchmark-filing-documents.mjs';
import { WORDS } from './benchmark-filing-words.mjs';

const { values: options } = parseArgs({
  options: {
    model: { type: 'string', default: 'qwen3.5:4b' },
    url: { type: 'string', default: 'http://127.0.0.1:11434' },
    runs: { type: 'string', default: '2' },
    set: { type: 'string', default: 'tuning' },
    only: { type: 'string' },
    app: { type: 'string', default: '.' },
    output: { type: 'string' },
    score: { type: 'string' },
    quiet: { type: 'boolean', default: false }
  }
});

/** What a document type may be called. The first kind that fits an answer counts. */
const KINDS = [
  ['reminder', /mahn|erinnerung|reminder|overdue|demand|rappel|sollecito/],
  ['policy', /polic|polizza|versicherung|insurance|assurance|assicuraz|certificate/],
  ['tax', /steuer|veranlagung|\btax|assessment|fiscal|imp[oô]t|impost|tassazione|contribu/],
  ['offer', /offert|angebot|quote|quotation|estimate|devis|preventivo|kostenvoranschlag/],
  ['invoice', /rechnung|invoice|\bbill|facture|fattura|bolletta|receipt|ricevuta|conto|richiesta di (acconto|pagamento)/],
  ['contract', /vertrag|contract|contrat|agreement|\bbail\b|lease/],
  ['letter', /brief|letter|lettre|lettera|mitteilung|information|notice|avis|circulaire|circolare|einladung|invitation|convocation|schul|school|scolaire|communication|anmeldung|rundschreiben|renouvellement|correspond/]
];

// Models also write tags such as "IncomeTax" and "Energy_Bill".
const words = (text) => String(text || '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/\p{L}{3,}/gu) || [];
const plain = (text) => String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Whether a German word such as "Mietzinsverzug" is made of known ones. */
const isCompound = (word, known) => known(word) || Array.from(word, (_, end) => end).some((end) => end >= 3 && known(word.slice(0, end))
  && ['', 's', 'n', 'en', 'es'].some((joint) => word.startsWith(joint, end) && word.length - end - joint.length >= 3 && isCompound(word.slice(end + joint.length), known)));

/**
 * "yes", "no", "check" when a word is unknown, or "missing" when there is no word
 * at all, as in an empty title or "2026". Names of the sender have no language.
 */
function inLanguage(text, document) {
  if (!words(text).length) return 'missing';
  const own = new Set([...words(document.text), ...document.sender.flatMap(words)]);
  let unknown = false;
  for (const word of words(text)) {
    const known = (part) => own.has(part) || WORDS[document.language].has(part);
    if (known(word)) continue;
    if (Object.values(WORDS).some((list) => list.has(word))) return 'no';
    if (document.language === 'de' && isCompound(word, known)) continue;
    unknown = true;
  }
  return unknown ? 'check' : 'yes';
}

function score(document, answer, readDate) {
  if (!answer) return { readable: false, sender: false, type: false, date: false, title: 'missing', tags: 'missing', typeLanguage: 'missing', language: false };
  const sender = plain(answer.correspondent);
  const kind = KINDS.find(([, pattern]) => pattern.test(words(answer.document_type).join(' ')))?.[0];
  const tags = (answer.tags || []).map((tag) => inLanguage(tag, document)).filter((tag) => tag !== 'missing');
  return {
    readable: true,
    sender: document.sender.some((name) => ` ${sender} `.includes(` ${plain(name)} `)),
    type: document.type.includes(kind),
    date: [document.date].flat().includes(readDate(String(answer.document_date || ''))),
    title: inLanguage(answer.title, document),
    tags: ['no', 'check', 'yes'].find((found) => tags.includes(found)) || 'missing',
    typeLanguage: inLanguage(answer.document_type, document),
    language: String(answer.language || '').toLowerCase().startsWith(document.language)
  };
}

const app = path.resolve(options.app);
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-filing-'));
Object.assign(process.env, {
  TAGVICO_DATA_DIR: dataDirectory, AI_PROVIDER: 'ollama', OLLAMA_API_URL: options.url, OLLAMA_MODEL: options.model, AI_MODEL: '',
  PAPERLESS_API_URL: '', PAPERLESS_API_TOKEN: ''
});
process.on('exit', () => fs.rmSync(dataDirectory, { recursive: true, force: true }));
const require = createRequire(path.join(app, 'package.json'));
const { parseLocalizedDate } = require('./dist/services/ocrNormalizer.js');

async function measure(file) {
  const ollama = require('./dist/services/ollamaService.js');
  const { forModel } = require('./dist/services/modelGate.js');
  const only = options.only?.split(',');
  const chosen = DOCUMENTS.filter((entry) => (only ? only.includes(entry.id) : options.set === 'all' || (options.set === 'held-back') === Boolean(entry.heldBack)));
  const quietly = async (work) => {
    const { log, warn } = console;
    console.log = console.warn = () => {};
    try { return await work(); } finally { Object.assign(console, { log, warn }); }
  };
  const report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { model: options.model, app, measuredAt: new Date().toISOString(), results: [] };
  if (report.model !== options.model || report.app !== app) throw new Error(`${file} holds the answers of ${report.model} with ${report.app}. Choose another --output.`);
  const { results } = report;
  // Loads the model and its instructions first, so that the first document is not slower than the others.
  const first = await quietly(() => forModel(() => ollama.analyzeDocument('Test', [], [], [], 'warm-up')));
  if (first.error && first.failure !== 'document') throw new Error(first.error);
  for (let run = 1; run <= Number(options.runs); run += 1) {
    for (const entry of chosen) {
      if (results.some((result) => result.id === entry.id && result.run === run)) continue;
      const started = performance.now();
      const result = await quietly(() => forModel(() => ollama.analyzeDocument(entry.text, [], [], [], entry.id)));
      const seconds = Math.round((performance.now() - started) / 100) / 10;
      // A model that is missing or out of reach is no result. An answer that cannot be read is one.
      if (result.error && result.failure !== 'document') throw new Error(result.error);
      results.push({ id: entry.id, run, seconds, tokens: result.metrics?.completionTokens, answer: result.error ? null : result.document, error: result.error });
      fs.writeFileSync(`${file}.part`, `${JSON.stringify(report, null, 1)}\n`);
      fs.renameSync(`${file}.part`, file);
      process.stderr.write(`run ${run}  ${entry.id}  ${seconds} s\n`);
    }
  }
  return report;
}

let report;
if (options.score) report = JSON.parse(fs.readFileSync(options.score, 'utf8'));
else {
  const file = path.resolve(options.output || path.join('.local', 'benchmarks', 'filing', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  report = await measure(file);
  console.log(`Saved ${file}`);
}

const rows = report.results.map((result) => {
  const document = DOCUMENTS.find((entry) => entry.id === result.id);
  return { ...result, document, score: score(document, result.answer, parseLocalizedDate) };
});
if (!options.quiet) {
  for (const { id, run, answer, error, score: points } of rows) {
    const wrong = Object.entries(points).filter(([, value]) => value === false || (typeof value === 'string' && value !== 'yes')).map(([name, value]) => `${name}${{ check: '?', missing: ' missing' }[value] || ''}`);
    console.log(`${id} #${run}  ${wrong.length ? `WRONG: ${wrong.join(', ')}` : 'ok'}`);
    console.log(answer ? `    ${answer.title} | ${answer.correspondent} | ${answer.document_type} | ${answer.document_date} | ${answer.tags.join(', ') || '(no tags)'}` : `    ${error}`);
  }
}
const count = (list, test) => `${list.filter(test).length}/${list.length}`;
const language = (list, field) => {
  const others = [['check', 'to check'], ['missing', 'missing']]
    .map(([value, name]) => [list.filter((row) => row.score[field] === value).length, name])
    .filter(([found]) => found).map(([found, name]) => `${found} ${name}`);
  return count(list, (row) => row.score[field] === 'yes') + (others.length ? ` (${others.join(', ')})` : '');
};
const summary = (list) => {
  const seconds = list.map((row) => row.seconds).sort((a, b) => a - b);
  const tags = list.flatMap((row) => row.answer?.tags || []);
  return {
    sender: count(list, (row) => row.score.sender), type: count(list, (row) => row.score.type), date: count(list, (row) => row.score.date),
    'title language': language(list, 'title'), 'tags language': language(list, 'tags'), 'type language': language(list, 'typeLanguage'),
    'detected language': count(list, (row) => row.score.language),
    unreadable: count(list, (row) => !row.score.readable), 'tags per document': (tags.length / list.length).toFixed(1),
    'seconds (median)': seconds[Math.floor(seconds.length / 2)], 'seconds (slowest)': seconds.at(-1)
  };
};
const groups = {};
for (const run of new Set(rows.map((row) => row.run))) groups[`run ${run}`] = rows.filter((row) => row.run === run);
for (const code of Object.keys(WORDS)) groups[code] = rows.filter((row) => row.document.language === code);
groups.all = rows;
console.log(`\n${report.model}`);
console.table(Object.fromEntries(Object.entries(groups).filter(([, list]) => list.length).map(([name, list]) => [name, summary(list)])));
