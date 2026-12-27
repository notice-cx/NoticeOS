import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, prepareProjectContext } from './project-context.mjs';
import { runCommand } from './run-command.mjs';

const STANZA = '- Tasks and asset data come from the `notice` MCP server. Call `get_task_guide` before task work.\n- Never run `bd`, `bv` or `br` in this repository.';
async function fixture(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'noticeos-context-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'asset');
  fs.mkdirSync(repo);
  const sourceRoot = path.join(base, 'noticeos-source');
  fs.mkdirSync(path.join(sourceRoot, 'config'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'config/beads.README.md'), `# Task contract\n<!-- spoke-stanza:begin -->\n${STANZA}\n<!-- spoke-stanza:end -->\n`);
  const env = { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = args => runCommand('git', ['-C', repo, ...args], { cwd: repo, env });
  assert.equal((await git(['init', '--quiet'])).code, 0);
  const calls = [];
  const options = { env, sourceRoot, run: async (binary, args, controls) => {
    calls.push({ binary, args });
    assert.equal(binary, 'git', 'only offline Git reads may run');
    assert.ok(['rev-parse', 'ls-files'].includes(args[2]));
    return runCommand(binary, args, controls);
  } };
  return { base, repo, sourceRoot, git, calls, options, write: (name, text, opts) => fs.writeFileSync(path.join(repo, name), text, opts) };
}

test('check mode changes no files and explicit preparation copies the canonical rules', async t => {
  const f = await fixture(t);
  const before = fs.readdirSync(f.repo);
  const planned = await prepareProjectContext(f.repo, f.options);
  assert.equal(planned.mode, 'check');
  assert.equal(planned.tasks, 'not_checked');
  assert.deepEqual(planned.files, ['AGENTS.md']);
  assert.deepEqual(fs.readdirSync(f.repo), before);
  const prepared = await prepareProjectContext(f.repo, { ...f.options, write: true });
  assert.equal(prepared.mode, 'prepared');
  const agents = fs.readFileSync(path.join(f.repo, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes(STANZA));
  assert.match(agents, /open readback tasks for an active measurement window/u);
  // A pointer to the server's guide, never a path into a Notice checkout a remote agent does not have.
  assert.doesNotMatch(agents, /\]\([^)]*beads\.README\.md\)/u);
  assert.equal(fs.existsSync(path.join(f.repo, '.beads')), false);
  assert.equal(fs.existsSync(path.join(f.repo, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(f.repo, '.gitignore')), false);
  assert.equal(fs.existsSync(path.join(f.repo, '.beads.gate.lock')), false);
  assert.deepEqual((await prepareProjectContext(f.repo, { ...f.options, write: true })).files, []);
});

test('existing agent instructions and uncommitted work survive preparation byte-for-byte', async t => {
  const f = await fixture(t);
  const agents = '# Owner rules\n\nKeep this product accessible.\n';
  const claude = '# Build commands\n\nRun the local fixture suite.\n';
  f.write('AGENTS.md', agents); f.write('CLAUDE.md', claude);
  f.write('unrelated.txt', 'uncommitted owner work');
  await prepareProjectContext(f.repo, { ...f.options, write: true });
  assert.ok(fs.readFileSync(path.join(f.repo, 'AGENTS.md'), 'utf8').startsWith(agents));
  assert.ok(fs.readFileSync(path.join(f.repo, 'CLAUDE.md'), 'utf8').startsWith(claude));
  assert.equal(fs.readFileSync(path.join(f.repo, 'unrelated.txt'), 'utf8'), 'uncommitted owner work');
  assert.equal(fs.readdirSync(f.repo).some(name => name.includes('.noticeos-')), false);
});

test('existing connection files and ignore rules remain byte-for-byte unchanged', async t => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.repo, '.beads'));
  f.write('.beads/metadata.json', '{"backend":"dolt","dolt_database":"ex_tasks","project_id":"synthetic-original"}');
  f.write('.beads/config.yaml', 'no-git-ops: true\nimport.auto: false\nexport.auto: false\n');
  f.write('.gitignore', '*\n!/.beads/\n');
  const metadata = fs.readFileSync(path.join(f.repo, '.beads/metadata.json'));
  await prepareProjectContext(f.repo, { ...f.options, write: true });
  assert.deepEqual(fs.readFileSync(path.join(f.repo, '.beads/metadata.json')), metadata);
  assert.equal(fs.readFileSync(path.join(f.repo, '.beads/config.yaml'), 'utf8'), 'no-git-ops: true\nimport.auto: false\nexport.auto: false\n');
  assert.equal(fs.readFileSync(path.join(f.repo, '.gitignore'), 'utf8'), '*\n!/.beads/\n');
  assert.equal(fs.existsSync(path.join(f.repo, '.beads.gate.lock')), false);
});

test('tracked task connections are refused before any context write', async t => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.repo, '.beads')); f.write('.beads/metadata.json', 'synthetic tracked connection');
  assert.equal((await f.git(['add', '.beads/metadata.json'])).code, 0);
  await assert.rejects(prepareProjectContext(f.repo, { ...f.options, write: true }));
  assert.equal(fs.existsSync(path.join(f.repo, 'AGENTS.md')), false);
});

test('conflicting or malformed task instruction blocks require review without partial changes', async t => {
  for (const text of ['# Rules\n- `bd ready` against another hub\n', '<!-- spoke-stanza:begin -->old rules', '<!-- noticeos-project:begin -->broken block']) {
    const f = await fixture(t); f.write('CLAUDE.md', text);
    await assert.rejects(prepareProjectContext(f.repo, { ...f.options, write: true }));
    assert.equal(fs.readFileSync(path.join(f.repo, 'CLAUDE.md'), 'utf8'), text);
    assert.equal(fs.existsSync(path.join(f.repo, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(f.repo, '.gitignore')), false);
  }
});

test('aliases, symlink targets and hard links cannot redirect writes or alter another file', async t => {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    for (const link of ['symbolic', 'hard']) {
      const f = await fixture(t);
      const target = path.join(f.base, 'owner-file'); fs.writeFileSync(target, 'preserve owner file', { mode: 0o600 });
      if (link === 'symbolic') fs.symlinkSync(target, path.join(f.repo, name));
      else fs.linkSync(target, path.join(f.repo, name));
      await assert.rejects(prepareProjectContext(f.repo, { ...f.options, write: true }));
      assert.equal(fs.readFileSync(target, 'utf8'), 'preserve owner file');
    }
  }
  const f = await fixture(t); const alias = path.join(f.base, 'alias'); fs.symlinkSync(f.repo, alias);
  await assert.rejects(prepareProjectContext(alias, { ...f.options, write: true }));
});

// The task instructions of every earlier section, as this command wrote them.
const TASK_RULES = subject => `- ${subject} come from the \`noticeos\` MCP server. Call \`get_task_guide\` before task work: it returns the workflow and the rules for filing, claiming and closing a task.
- Never run \`bd\`, \`bv\` or \`br\` in this repository: the MCP tools are the task interface.
- Work only a person can do carries the \`human\` label; a step that must wait for approval uses \`request_human_approval\`.`;
const EARLIER_STANZAS = [TASK_RULES('Tasks and site data'), TASK_RULES('Tasks and asset data'),
  `- Asset data comes from the \`noticeos\` MCP server. Before task work, call its \`get_task_guide\`: it returns this installation's task rules and which MCP server serves its task tools. When it directs you to Ntasks's MCP endpoint, also call \`get_task_guide\` on the \`ntasks\` MCP server and use its task tools. When it says no task service is connected, stop task work and ask the owner to connect one in the Tower. Otherwise use the \`noticeos\` task tools.
- Never run \`bd\`, \`bv\` or \`br\`: the MCP task tools are the task interface. If the server the guide names is missing from your session, ask the owner to connect it.
- Work only a person can do carries the \`human\` label; a step that must wait for approval uses \`request_human_approval\`.`];
EARLIER_STANZAS.push(EARLIER_STANZAS.at(-1).replaceAll('`noticeos`', '`notice`'));
/** Every earlier section called the product by its previous name. */
const underEarlierName = text => text.replace('## Notice project context', '## NoticeOS project context')
  .replace('connected in Notice.', 'connected in NoticeOS.');

test('an earlier section is brought up to date and the rest of each file stays as it was', async t => {
  for (const earlier of EARLIER_STANZAS) {
    const f = await fixture(t);
    const contract = path.join(f.sourceRoot, 'config/beads.README.md');
    const current = fs.readFileSync(contract, 'utf8');
    f.write('AGENTS.md', '# Owner rules\n\nKeep this product accessible.\n', { mode: 0o600 });
    f.write('CLAUDE.md', '# Build commands\n');
    fs.writeFileSync(contract, current.replace(STANZA, () => earlier));
    await prepareProjectContext(f.repo, { ...f.options, write: true });
    const names = ['AGENTS.md', 'CLAUDE.md'];
    const read = name => fs.readFileSync(path.join(f.repo, name), 'utf8');
    for (const name of names) fs.appendFileSync(path.join(f.repo, name), '\nOwner text after the section, with no final newline');
    const brought = names.map(name => read(name).replace(earlier, () => STANZA));
    for (const name of names) f.write(name, underEarlierName(read(name)));
    const before = names.map(read);
    fs.writeFileSync(contract, current);
    assert.deepEqual((await prepareProjectContext(f.repo, f.options)).files, names);
    assert.deepEqual(names.map(read), before, 'a check writes nothing');
    await prepareProjectContext(f.repo, { ...f.options, write: true });
    assert.deepEqual(names.map(read), brought);
    assert.equal(fs.statSync(path.join(f.repo, 'AGENTS.md')).mode & 0o777, 0o600);
    assert.deepEqual((await prepareProjectContext(f.repo, { ...f.options, write: true })).files, []);
  }
});

test('an earlier section with one edited word is refused with the file and the next step', async t => {
  const f = await fixture(t);
  const contract = path.join(f.sourceRoot, 'config/beads.README.md');
  const current = fs.readFileSync(contract, 'utf8');
  fs.writeFileSync(contract, current.replace(STANZA, () => EARLIER_STANZAS.at(-1)));
  await prepareProjectContext(f.repo, { ...f.options, write: true });
  fs.writeFileSync(contract, current);
  const file = path.join(f.repo, 'AGENTS.md');
  const edited = underEarlierName(fs.readFileSync(file, 'utf8')).replace('stop task work', 'pause task work');
  fs.writeFileSync(file, edited);
  f.write('CLAUDE.md', '# Build commands\n');
  let output = ''; const sink = { write: text => { output += text; } };
  assert.equal(await main(['--repo', f.repo, '--write'], { ...f.options, out: sink, err: sink }), 1);
  assert.match(output, /^Project context refused\. AGENTS\.md holds a Notice section .*Move your own lines out of it, delete the rest/u);
  assert.equal(output.includes('pause task work'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  assert.equal(fs.readFileSync(path.join(f.repo, 'CLAUDE.md'), 'utf8'), '# Build commands\n');
});

test('a changed managed section is refused', async t => {
  const f = await fixture(t);
  await prepareProjectContext(f.repo, { ...f.options, write: true });
  const file = path.join(f.repo, 'AGENTS.md');
  const changed = fs.readFileSync(file, 'utf8').replace('Production reads and writes', 'Owner changed this rule: production reads and writes');
  fs.writeFileSync(file, changed);
  await assert.rejects(prepareProjectContext(f.repo, { ...f.options, write: true }));
  assert.equal(fs.readFileSync(file, 'utf8'), changed);

});

test('CLI requires an explicit check or write and never prints file contents or creates a connection', async t => {
  const f = await fixture(t); f.write('AGENTS.md', 'private owner instruction');
  let output = ''; const sink = { write: text => { output += text; } };
  assert.equal(await main(['--repo', f.repo], { ...f.options, out: sink, err: sink }), 1);
  assert.equal(await main(['--repo', f.repo, '--check'], { ...f.options, out: sink, err: sink }), 0);
  assert.equal(output.includes('private owner instruction'), false);
  assert.equal(fs.readFileSync(path.join(f.repo, 'AGENTS.md'), 'utf8'), 'private owner instruction');
  assert.equal(fs.existsSync(path.join(f.repo, '.beads')), false);
});
