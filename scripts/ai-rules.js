'use strict';

// Writes the short rules every AI coding agent reads, each in the file its tool looks for, from one
// text: .github/copilot-instructions.md. AGENTS.md (Codex, Jules, Devin, Amp, opencode and most
// others) and CLAUDE.md are written by hand: the full rules.
//
//   node scripts/ai-rules.js           write them
//   node scripts/ai-rules.js --check   exit 1 when one is out of date

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOURCE = '.github/copilot-instructions.md';
const NOTE = `<!-- Made by scripts/ai-rules.js from ${SOURCE}: edit that, then run \`pnpm run ai-rules\`. -->\n\n`;

// [file, the tool that reads it, front matter]
const TARGETS = [
  ['GEMINI.md', 'Gemini CLI'],
  ['QWEN.md', 'Qwen Code'],
  ['CONVENTIONS.md', 'Aider, through .aider.conf.yml'],
  ['.cursorrules', 'Cursor (older)'],
  [
    '.cursor/rules/msm.mdc',
    'Cursor; Grok Build reads it too',
    '---\ndescription: Minecraft Server Manager rules for AI assistants\nalwaysApply: true\n---\n\n',
  ],
  ['.grok/rules/msm.md', 'Grok Build'],
  ['.windsurfrules', 'Windsurf (older)'],
  ['.windsurf/rules/msm.md', 'Windsurf', '---\ntrigger: always_on\n---\n\n'],
  ['.clinerules', 'Cline'],
  ['.roo/rules/msm.md', 'Roo Code'],
  ['.continue/rules/msm.md', 'Continue', '---\nname: Minecraft Server Manager rules\nalwaysApply: true\n---\n\n'],
  ['.junie/guidelines.md', 'JetBrains Junie'],
  ['.amazonq/rules/msm.md', 'Amazon Q Developer'],
  ['.kiro/steering/msm.md', 'Kiro', '---\ninclusion: always\n---\n\n'],
  ['.rules', 'Zed'],
  ['.augment-guidelines', 'Augment'],
  ['.trae/rules/project_rules.md', 'Trae'],
  ['.openhands/microagents/repo.md', 'OpenHands'],
];

const AIDER = [
  '.aider.conf.yml',
  "# Aider reads the project's rules for AI assistants (scripts/ai-rules.js).\nread: [AGENTS.md, CONVENTIONS.md]\n",
];

/** Every generated file as [path, content]. */
function render(source) {
  const files = TARGETS.map(([file, , front = '']) => {
    // The source sits one folder down (.github/), so its links start with "../".
    const up = '../'.repeat(file.split('/').length - 1);
    return [file, front + NOTE + source.replaceAll('](../', `](${up}`)];
  });
  return [...files, AIDER];
}

/** The generated files that are missing or differ from what the source gives. */
function outOfDate(root = ROOT) {
  const source = fs.readFileSync(path.join(root, SOURCE), 'utf8');
  return render(source)
    .filter(([file, want]) => {
      const abs = path.join(root, file);
      return !fs.existsSync(abs) || fs.readFileSync(abs, 'utf8') !== want;
    })
    .map(([file]) => file);
}

function main() {
  if (process.argv.includes('--check')) {
    const stale = outOfDate();
    if (stale.length) {
      console.error(`Out of date: ${stale.join(', ')}. Run "pnpm run ai-rules" and commit them.`);
      process.exitCode = 1;
      return;
    }
    console.log("Every AI assistant's rules file is up to date.");
    return;
  }
  const files = render(fs.readFileSync(path.join(ROOT, SOURCE), 'utf8'));
  for (const [file, content] of files) {
    const abs = path.join(ROOT, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  console.log(`Wrote ${files.length} files.`);
}

module.exports = { TARGETS, SOURCE, render, outOfDate };

if (require.main === module) main();
