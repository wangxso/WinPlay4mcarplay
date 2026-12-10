'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {fileURLToPath} = require('node:url');
const {FAULT_ACTIONS, strictRuleCodes, loadProfiles, profileCapabilityTags, tagCategory} = require('./coverage-tags.cjs');

const ROOT = path.resolve(__dirname, '../..');
const TIERS = ['L2-mock', 'L2.5-live-wireless', 'L2.5-live-wired'];
const TARGETS = [
  {id: 'protocol', label: 'Protocol', pattern: /(?:^|\/)(?:src|build)\/engine\/protocol\//},
  {id: 'engine-bench', label: 'Engine bench', pattern: /(?:^|\/)(?:src|build)\/engine\/bench\//},
  {id: 'bench-shell', label: 'Bench shell', pattern: /(?:^|\/)src\/bench\//}
];

function readJson(file) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > 64 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function walkFiles(directory, {maxDepth = 12} = {}) {
  const output = [];
  const pending = [{directory, depth: 0}];
  while (pending.length) {
    const {directory: current, depth} = pending.pop();
    let entries;
    try { entries = fs.readdirSync(current, {withFileTypes: true}); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) pending.push({directory: target, depth: depth + 1});
      } else if (entry.isFile() && entry.name.endsWith('.json')) output.push(target);
    }
  }
  return output.sort();
}

function normalizeTier(value) {
  const text = String(value || '');
  if (text === 'L2.5-live-wireless' || text === 'L2.5-wireless') return 'L2.5-live-wireless';
  if (text === 'L2.5-live-wired' || text === 'L2.5-wired') return 'L2.5-live-wired';
  if (text === 'L2-mock') return 'L2-mock';
  return null;
}

function tagValue(tags, prefix) {
  const found = tags.find(tag => tag.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

function unique(values) {
  return [...new Set(values.filter(value => value !== null && value !== undefined && value !== ''))];
}

function discoverRuns(runsDir) {
  const byDirectory = new Map();
  for (const file of walkFiles(runsDir)) {
    const name = path.basename(file);
    if (name !== 'manifest.json' && name !== 'summary.json') continue;
    const directory = path.dirname(file);
    byDirectory.set(directory, true);
  }
  const runs = [];
  for (const directory of [...byDirectory.keys()].sort()) {
    const manifest = readJson(path.join(directory, 'manifest.json')) || {};
    const summary = readJson(path.join(directory, 'summary.json')) || {};
    const conformance = readJson(path.join(directory, 'conformance.json')) || {};
    const tags = unique([
      ...(Array.isArray(manifest.coverageTags) ? manifest.coverageTags : []),
      ...(Array.isArray(summary.coverageTags) ? summary.coverageTags : []),
      ...(Array.isArray(manifest.runner?.coverageTags) ? manifest.runner.coverageTags : []),
      ...(Array.isArray(conformance.coverageTags) ? conformance.coverageTags : [])
    ].map(String));
    const profileId = manifest.profileId || summary.profileId || tagValue(tags, 'profile:') || null;
    const tier = normalizeTier(manifest.evidenceTier || summary.evidenceTier || summary.tier || tagValue(tags, 'tier:'));
    const strictViolations = Array.isArray(conformance.strictViolations) ? conformance.strictViolations : [];
    const strictCodes = unique([
      ...strictViolations.map(item => item?.code),
      ...(Array.isArray(summary.strictViolationCodes) ? summary.strictViolationCodes : [])
    ].map(String));
    runs.push({
      directory,
      runId: manifest.runId || summary.runId || path.basename(directory),
      profileId,
      tier,
      passed: summary.passed === true || (summary.exitCode === 0 && summary.passed !== false),
      outcomeCategory: summary.outcomeCategory || summary.conclusion || null,
      finishedAt: summary.finishedAt || manifest.createdAt || null,
      evidenceTier: manifest.evidenceTier || summary.evidenceTier || null,
      mediaMode: manifest.mediaMode || summary.mediaMode || tagValue(tags, 'media:'),
      strict: manifest.strict === true || summary.strict === true || tags.includes('strict:enabled'),
      tags,
      strictCodes: strictCodes.filter(Boolean),
      directoryRelative: path.relative(runsDir, directory) || '.'
    });
  }
  return runs;
}

function sourcePathFromUrl(value) {
  try {
    if (String(value).startsWith('file://')) return fileURLToPath(value);
  } catch {}
  return String(value || '').replace(/^file:\/\//, '');
}

function displaySource(file) {
  const normalized = file.replace(/\\/g, '/');
  return normalized
    .replace(/\/build\/engine\/protocol\/([^/]+)\.js$/, '/src/engine/protocol/$1.ts')
    .replace(/\/build\/engine\/bench\/([^/]+)\.js$/, '/src/engine/bench/$1.ts');
}

function targetFor(file) {
  const normalized = file.replace(/\\/g, '/');
  return TARGETS.find(target => target.pattern.test(normalized)) || null;
}

function collectV8(runsDir) {
  const scripts = new Map();
  const inputFiles = [];
  for (const file of walkFiles(runsDir)) {
    const document = readJson(file);
    if (!document || !Array.isArray(document.result)) continue;
    inputFiles.push(file);
    for (const script of document.result) {
      const source = sourcePathFromUrl(script.url);
      const target = targetFor(source);
      if (!target) continue;
      const existing = scripts.get(source) || {source, displaySource: displaySource(source), target: target.id, functions: new Map()};
      for (const fn of script.functions || []) {
        const range = fn.ranges?.[0];
        if (!range || !Number.isFinite(range.startOffset) || !Number.isFinite(range.endOffset)) continue;
        const key = `${range.startOffset}:${range.endOffset}`;
        const previous = existing.functions.get(key);
        const count = Number(range.count) || 0;
        existing.functions.set(key, {
          startOffset: range.startOffset,
          endOffset: range.endOffset,
          count: Math.max(previous?.count || 0, count),
          functionName: fn.functionName || previous?.functionName || '(anonymous)'
        });
      }
      scripts.set(source, existing);
    }
  }
  const targetSummaries = TARGETS.map(target => {
    const matching = [...scripts.values()].filter(script => script.target === target.id);
    let functions = 0;
    let functionsCovered = 0;
    for (const script of matching) {
      for (const range of script.functions.values()) {
        functions++;
        if (range.count > 0) functionsCovered++;
      }
    }
    const percent = functions ? Math.round((functionsCovered * 10000) / functions) / 100 : null;
    return {
      id: target.id,
      label: target.label,
      scripts: matching.length,
      functions,
      functionsCovered,
      percent
    };
  });
  const functions = targetSummaries.reduce((sum, target) => sum + target.functions, 0);
  const functionsCovered = targetSummaries.reduce((sum, target) => sum + target.functionsCovered, 0);
  return {
    status: inputFiles.length && functions ? 'available' : 'missing',
    format: 'v8-precise-coverage',
    inputFiles: inputFiles.map(file => path.relative(runsDir, file) || path.basename(file)),
    summary: {
      scripts: scripts.size,
      functions,
      functionsCovered,
      percent: functions ? Math.round((functionsCovered * 10000) / functions) / 100 : null
    },
    targets: targetSummaries,
    scripts: [...scripts.values()].map(script => ({
      source: script.source,
      displaySource: script.displaySource,
      target: script.target,
      functions: script.functions.size,
      functionsCovered: [...script.functions.values()].filter(range => range.count > 0).length
    })),
    warnings: inputFiles.length ? [] : ['no V8 coverage input was found under runs-dir']
  };
}

function buildProfileMatrix(runs, profiles) {
  const matrix = profiles.map(profile => {
    const row = {profileId: profile.id, label: profile.label, tiers: {}};
    for (const tier of TIERS) {
      const matching = runs.filter(run => run.profileId === profile.id && run.tier === tier);
      const passed = matching.filter(run => run.passed).length;
      const failed = matching.length - passed;
      row.tiers[tier] = {
        runs: matching.length,
        passed,
        failed,
        status: !matching.length ? 'missing' : failed ? (passed ? 'mixed' : 'failed') : 'passed',
        lastRunAt: matching.map(run => run.finishedAt).filter(Boolean).sort().at(-1) || null
      };
    }
    return row;
  });
  const tiers = Object.fromEntries(TIERS.map(tier => {
    const rows = matrix.map(row => row.tiers[tier]);
    const covered = rows.filter(row => row.runs > 0).length;
    const passed = rows.filter(row => row.status === 'passed').length;
    return [tier, {
      expectedProfiles: profiles.length,
      coveredProfiles: covered,
      passedProfiles: passed,
      coveragePercent: profiles.length ? Math.round((covered * 10000) / profiles.length) / 100 : 0,
      passPercent: profiles.length ? Math.round((passed * 10000) / profiles.length) / 100 : 0
    }];
  }));
  return {
    expectedProfiles: profiles.map(profile => profile.id),
    tiers,
    matrix,
    l2MockComplete: tiers['L2-mock'].coveragePercent === 100
  };
}

function artifactMatches(document, schema) {
  return document && document.schema === schema;
}

function collectArtifacts(runsDir) {
  const faults = [];
  const strictCases = [];
  for (const file of walkFiles(runsDir)) {
    const document = readJson(file);
    if (!document) continue;
    if (artifactMatches(document, 'winplay-bench-fault-matrix/v1')) {
      for (const result of document.results || []) faults.push({...result, artifact: path.relative(runsDir, file)});
    }
    if (artifactMatches(document, 'winplay-bench-strict-matrix/v1')) {
      for (const item of document.cases || []) strictCases.push({...item, artifact: path.relative(runsDir, file)});
    }
  }
  return {faults, strictCases};
}

function buildFaultStrict(runs, artifacts, expectedStrictCodes) {
  const faultActions = FAULT_ACTIONS.map(action => {
    const expected = artifacts.faults.filter(item => item.action === action);
    const tagRuns = runs.filter(run => run.tags.includes(`fault:${action}`) && run.passed);
    const modes = unique(artifacts.faults.filter(item => item.action === action && item.mode).map(item => item.mode));
    return {
      action,
      covered: expected.some(item => item.passed === true) || tagRuns.length > 0,
      validated: expected.length > 0 && expected.every(item => item.passed === true),
      cases: expected.length + tagRuns.length,
      modes
    };
  });
  const strictRules = expectedStrictCodes.map(code => {
    const cases = artifacts.strictCases.filter(item => item.expectedCode === code || (item.expectedCodes || []).includes(code));
    const observed = artifacts.strictCases.filter(item => (item.observedCodes || []).includes(code));
    const runTriggers = runs.filter(run => run.strictCodes.includes(code));
    return {
      code,
      validated: cases.some(item => item.passed === true),
      triggered: observed.length > 0 || runTriggers.length > 0,
      cases: cases.length,
      runs: runTriggers.length,
      sources: unique([
        ...cases.map(item => item.source),
        ...observed.map(item => item.source),
        ...runTriggers.map(run => `conformance:${run.runId}`)
      ])
    };
  });
  return {
    faultActions,
    strictRules,
    summary: {
      faultActionsExpected: faultActions.length,
      faultActionsValidated: faultActions.filter(item => item.validated).length,
      strictRulesExpected: strictRules.length,
      strictRulesValidated: strictRules.filter(item => item.validated).length,
      strictRulesTriggered: strictRules.filter(item => item.triggered).length
    }
  };
}

function buildCapabilities(runs, profiles) {
  const expected = unique(profiles.flatMap(profile => profileCapabilityTags(profile)));
  const covered = unique(runs.flatMap(run => run.tags.filter(tag => !tag.startsWith('strict-rule:') && !tag.startsWith('fault:'))));
  const all = unique([...expected, ...covered]).sort();
  const tags = all.map(tag => {
    const matching = runs.filter(run => run.tags.includes(tag));
    return {
      tag,
      category: tagCategory(tag),
      expected: expected.includes(tag),
      covered: matching.length > 0,
      passed: matching.some(run => run.passed),
      runs: matching.length
    };
  });
  const expectedTags = tags.filter(item => item.expected);
  return {
    expected: expectedTags.length,
    covered: expectedTags.filter(item => item.covered).length,
    passed: expectedTags.filter(item => item.passed).length,
    coveragePercent: expectedTags.length ? Math.round((expectedTags.filter(item => item.covered).length * 10000) / expectedTags.length) / 100 : 0,
    tags
  };
}

function buildCoverageReport({runsDir, outDir = null}) {
  const resolvedRunsDir = path.resolve(runsDir);
  const runs = discoverRuns(resolvedRunsDir);
  const profiles = loadProfiles(ROOT);
  const codeCoverage = collectV8(resolvedRunsDir);
  const vehicleProfiles = buildProfileMatrix(runs, profiles);
  const capabilities = buildCapabilities(runs, profiles);
  const artifacts = collectArtifacts(resolvedRunsDir);
  const faultsAndStrict = buildFaultStrict(runs, artifacts, strictRuleCodes(ROOT));
  const report = {
    schema: 'winplay-bench-coverage/v1',
    generatedAt: new Date().toISOString(),
    runsDir: resolvedRunsDir,
    runCount: runs.length,
    evidenceTiers: unique(runs.map(run => run.tier)),
    dimensions: {
      codeCoverage: {
        status: codeCoverage.status,
        format: codeCoverage.format,
        inputFiles: codeCoverage.inputFiles,
        summary: codeCoverage.summary,
        targets: codeCoverage.targets,
        warnings: codeCoverage.warnings
      },
      vehicleProfiles: {
        expectedProfiles: vehicleProfiles.expectedProfiles,
        tiers: vehicleProfiles.tiers,
        matrix: vehicleProfiles.matrix
      },
      capabilities,
      faultsAndStrict
    },
    runs: runs.map(run => ({
      runId: run.runId,
      profileId: run.profileId,
      tier: run.tier,
      passed: run.passed,
      outcomeCategory: run.outcomeCategory,
      finishedAt: run.finishedAt,
      mediaMode: run.mediaMode,
      directory: run.directoryRelative
    })),
    requirements: {
      l2MockProfilesComplete: vehicleProfiles.l2MockComplete,
      allFaultActionsValidated: faultsAndStrict.summary.faultActionsValidated === faultsAndStrict.summary.faultActionsExpected,
      allStrictRulesValidated: faultsAndStrict.summary.strictRulesValidated === faultsAndStrict.summary.strictRulesExpected,
      v8CoverageAvailable: codeCoverage.status === 'available'
    }
  };
  return {report, outputDir: outDir ? path.resolve(outDir) : null};
}

function markdownTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.join(' | ')} |`)
  ].join('\n');
}

function renderMarkdown(report) {
  const dims = report.dimensions;
  const vehicleRows = dims.vehicleProfiles.matrix.map(row => [
    row.profileId,
    ...TIERS.map(tier => `${row.tiers[tier].status} (${row.tiers[tier].passed}/${row.tiers[tier].runs})`)
  ]);
  const capabilityRows = dims.capabilities.tags
    .filter(item => item.expected)
    .map(item => [item.tag, item.category, item.covered ? 'yes' : 'no', item.passed ? 'yes' : 'no', String(item.runs)]);
  const faultRows = dims.faultsAndStrict.faultActions.map(item => [
    item.action,
    item.covered ? 'yes' : 'no',
    item.validated ? 'yes' : 'no',
    String(item.cases),
    item.modes.join(', ') || '-'
  ]);
  const strictRows = dims.faultsAndStrict.strictRules.map(item => [
    item.code,
    item.triggered ? 'yes' : 'no',
    item.validated ? 'yes' : 'no',
    String(item.cases)
  ]);
  const targetRows = dims.codeCoverage.targets.map(item => [
    item.id,
    String(item.scripts),
    `${item.functionsCovered}/${item.functions}`,
    item.percent === null ? '-' : `${item.percent}%`
  ]);
  return [
    '# WinPlay Bench Coverage',
    '',
    `- Generated: ${report.generatedAt}`,
    `- Runs directory: \`${report.runsDir}\``,
    `- Runs: ${report.runCount}`,
    `- Evidence tiers: ${report.evidenceTiers.join(', ') || 'none'}`,
    '',
    '## Code coverage',
    '',
    markdownTable(['Target', 'Scripts', 'Functions', 'Covered'], targetRows),
    '',
    `V8 input: ${dims.codeCoverage.status} (${dims.codeCoverage.inputFiles.length} file(s)); overall ${
      dims.codeCoverage.summary.percent === null ? 'n/a' : `${dims.codeCoverage.summary.percent}%`
    }.`,
    '',
    '## Vehicle profile matrix',
    '',
    markdownTable(['Profile', ...TIERS], vehicleRows),
    '',
    `L2 Mock profiles: ${dims.vehicleProfiles.tiers['L2-mock'].passedProfiles}/${dims.vehicleProfiles.tiers['L2-mock'].expectedProfiles} passed.`,
    '',
    '## Protocol / capability tags',
    '',
    markdownTable(['Tag', 'Category', 'Covered', 'Passed', 'Runs'], capabilityRows),
    '',
    `Capability coverage: ${dims.capabilities.covered}/${dims.capabilities.expected} (${dims.capabilities.coveragePercent}%).`,
    '',
    '## Fault model and Strict rules',
    '',
    markdownTable(['Fault action', 'Covered', 'Validated', 'Cases', 'Modes'], faultRows),
    '',
    markdownTable(['Strict rule', 'Triggered', 'Validated', 'Cases'], strictRows),
    '',
    `Fault actions: ${dims.faultsAndStrict.summary.faultActionsValidated}/${dims.faultsAndStrict.summary.faultActionsExpected} validated.`,
    `Strict rules: ${dims.faultsAndStrict.summary.strictRulesValidated}/${dims.faultsAndStrict.summary.strictRulesExpected} validated; ${dims.faultsAndStrict.summary.strictRulesTriggered} observed.`,
    ''
  ].join('\n');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[character]));
}

function htmlTable(headers, rows) {
  return `<table><thead><tr>${headers.map(value => `<th>${escapeHtml(value)}</th>`).join('')}</tr></thead><tbody>${
    rows.map(row => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')
  }</tbody></table>`;
}

function renderHtml(report) {
  const dims = report.dimensions;
  const vehicleRows = dims.vehicleProfiles.matrix.map(row => [
    row.profileId,
    ...TIERS.map(tier => `${row.tiers[tier].status} (${row.tiers[tier].passed}/${row.tiers[tier].runs})`)
  ]);
  const capabilityRows = dims.capabilities.tags.filter(item => item.expected).map(item => [item.tag, item.category, item.covered ? 'yes' : 'no', item.passed ? 'yes' : 'no', item.runs]);
  const faultRows = dims.faultsAndStrict.faultActions.map(item => [item.action, item.covered ? 'yes' : 'no', item.validated ? 'yes' : 'no', item.cases, item.modes.join(', ') || '-']);
  const strictRows = dims.faultsAndStrict.strictRules.map(item => [item.code, item.triggered ? 'yes' : 'no', item.validated ? 'yes' : 'no', item.cases]);
  const targetRows = dims.codeCoverage.targets.map(item => [item.id, item.scripts, `${item.functionsCovered}/${item.functions}`, item.percent === null ? '-' : `${item.percent}%`]);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WinPlay Bench Coverage</title>
<style>
:root{color-scheme:light dark;font-family:ui-sans-serif,system-ui,sans-serif}body{margin:2rem auto;max-width:1200px;padding:0 1rem;line-height:1.45}
table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #8886;padding:.4rem .5rem;text-align:left;vertical-align:top}
th{background:#8882}h1,h2{margin-top:1.6rem}code{background:#8882;padding:.1rem .25rem;border-radius:.2rem}.summary{display:flex;gap:1rem;flex-wrap:wrap}
.summary>div{border:1px solid #8886;border-radius:.5rem;padding:.7rem 1rem;min-width:11rem}
</style></head><body>
<h1>WinPlay Bench Coverage</h1>
<p>Generated ${escapeHtml(report.generatedAt)} from <code>${escapeHtml(report.runsDir)}</code>.</p>
<div class="summary">
<div>Runs<br><strong>${report.runCount}</strong></div>
<div>L2 Mock profiles<br><strong>${dims.vehicleProfiles.tiers['L2-mock'].passedProfiles}/${dims.vehicleProfiles.tiers['L2-mock'].expectedProfiles}</strong></div>
<div>Capabilities<br><strong>${dims.capabilities.covered}/${dims.capabilities.expected}</strong></div>
<div>Strict rules<br><strong>${dims.faultsAndStrict.summary.strictRulesValidated}/${dims.faultsAndStrict.summary.strictRulesExpected}</strong></div>
</div>
<h2>Code coverage</h2>${htmlTable(['Target', 'Scripts', 'Functions', 'Covered'], targetRows)}
<h2>Vehicle profile matrix</h2>${htmlTable(['Profile', ...TIERS], vehicleRows)}
<h2>Protocol / capability tags</h2>${htmlTable(['Tag', 'Category', 'Covered', 'Passed', 'Runs'], capabilityRows)}
<h2>Fault model and Strict rules</h2>
<h3>Fault actions</h3>${htmlTable(['Fault action', 'Covered', 'Validated', 'Cases', 'Modes'], faultRows)}
<h3>Strict rules</h3>${htmlTable(['Strict rule', 'Triggered', 'Validated', 'Cases'], strictRows)}
</body></html>
`;
}

async function coverageCommand(options, io) {
  const runsDir = path.resolve(options.runsDir);
  if (!fs.existsSync(runsDir) || !fs.statSync(runsDir).isDirectory()) {
    io.stdout.write(`${JSON.stringify({schema: 'winplay-bench-coverage-result/v1', ok: false, errorCode: 'RUNS_DIR_MISSING', error: `runs directory does not exist: ${runsDir}`}, null, 2)}\n`);
    return 2;
  }
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, {recursive: true, mode: 0o700});
  const {report} = buildCoverageReport({runsDir, outDir});
  const jsonPath = path.join(outDir, 'coverage-report.json');
  const markdownPath = path.join(outDir, 'coverage-report.md');
  const htmlPath = path.join(outDir, 'coverage-report.html');
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, {mode: 0o600});
  fs.writeFileSync(markdownPath, renderMarkdown(report), {mode: 0o600});
  fs.writeFileSync(htmlPath, renderHtml(report), {mode: 0o600});
  io.stdout.write(`${JSON.stringify({
    schema: 'winplay-bench-coverage-result/v1',
    ok: true,
    runsDir,
    outDir,
    runCount: report.runCount,
    json: jsonPath,
    markdown: markdownPath,
    html: htmlPath,
    requirements: report.requirements
  }, null, 2)}\n`);
  return 0;
}

module.exports = {
  buildCoverageReport,
  coverageCommand,
  discoverRuns,
  renderMarkdown,
  renderHtml,
  collectV8,
  TIERS
};
