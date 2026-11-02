import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_PERMISSION_PROFILES } from '../bridge/claude-provider.js';
import { SkillStore } from '../bridge/skill-store.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('provider switch starts an isolated chat and History restores native provider sessions', async () => {
  const [ui, header, history, bridge, claude, plugin] = await Promise.all([
    readFile(path.join(root, 'src', 'UI.svelte'), 'utf8'),
    readFile(path.join(root, 'src', 'components', 'Header.svelte'), 'utf8'),
    readFile(path.join(root, 'src', 'components', 'History.svelte'), 'utf8'),
    readFile(path.join(root, 'bridge', 'server.js'), 'utf8'),
    readFile(path.join(root, 'bridge', 'claude-provider.js'), 'utf8'),
    readFile(path.join(root, 'src', 'code.ts'), 'utf8'),
  ]);

  assert.ok(header.includes('onProviderChange'));
  assert.ok(header.includes('>Codex</button>'));
  assert.ok(header.includes('>Claude</button>'));
  assert.ok(ui.includes('function switchProvider'));
  assert.ok(ui.includes('resetChatState();'));
  assert.ok(ui.includes("provider = chat.provider === 'claude' ? 'claude' : 'codex'"));
  assert.ok(ui.includes('chat.sessionId || null'));
  assert.ok(ui.includes('chat.threadId || null'));
  assert.ok(!ui.includes('fallbackContext'));
  assert.ok(!bridge.includes('Imported conversation context'));
  assert.ok(history.includes('providerName(chat)'));
  assert.ok(bridge.includes("provider === 'claude'"));
  assert.ok(claude.includes('resume: requestedSessionId'));
  assert.ok(plugin.includes('runtimes:'));
});

test('Claude uses live Agent SDK models, narrow MCP configuration, and safe permission defaults', async () => {
  const claude = await readFile(path.join(root, 'bridge', 'claude-provider.js'), 'utf8');
  assert.ok(claude.includes('session.supportedModels()'));
  assert.ok(claude.includes('strictMcpConfig: true'));
  assert.ok(claude.includes("permissionMode: 'dontAsk'"));
  assert.ok(claude.includes("permissionMode: 'bypassPermissions'"));
  assert.equal(CLAUDE_PERMISSION_PROFILES[0].id, ':read-only');
  assert.ok(CLAUDE_PERMISSION_PROFILES.some((profile) => profile.id === ':auto'));
});

test('canonical skill packages are shared by Codex and Claude and the store is bounded', async () => {
  // The contract is that both provider paths resolve to the one canonical
  // skills folder. Windows uses junctions with absolute targets rather than
  // relative POSIX symlinks, so compare resolved targets instead of raw ones.
  const canonicalSkills = await realpath(path.join(root, 'skills'));
  for (const provider of ['.agents', '.claude']) {
    const linkPath = path.join(root, provider, 'skills');
    assert.ok((await lstat(linkPath)).isSymbolicLink(), `${provider}/skills must be a link`);
    const target = await readlink(linkPath);
    assert.equal(await realpath(path.resolve(root, provider, target)), canonicalSkills);
  }
  const example = await readFile(path.join(root, 'skills', 'accessibility', 'SKILL.md'), 'utf8');
  assert.match(example, /^---\nname: accessibility\n/);

  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'figcodex-skill-test-'));
  try {
    const store = new SkillStore({
      root: temporaryRoot,
      dataDir: path.join(temporaryRoot, '.figcodex-data'),
    });
    const created = await store.create({
      name: 'Test Skill',
      content: '# Skill: Test Skill\n\nKeep this scoped.',
      mode: 'passive',
    });
    assert.equal(created.id, 'test-skill');
    const skills = await store.list();
    assert.equal(skills.length, 1);
    assert.equal(skills[0].mode, 'passive');
    assert.match(skills[0].content, /^---\nname: test-skill\n/);

    const externalDirectory = path.join(temporaryRoot, 'skills', 'external-skill');
    await mkdir(externalDirectory, { recursive: true });
    await writeFile(
      path.join(externalDirectory, 'SKILL.md'),
      '---\nname: external-skill\n---\n\nExternally managed instructions.\n'
    );
    let external = (await store.list()).find((skill) => skill.id === 'external-skill');
    assert.equal(external?.mode, 'passive');
    await store.setMode('external-skill', 'active');
    external = (await store.list()).find((skill) => skill.id === 'external-skill');
    assert.equal(external?.mode, 'active');

    const nativeConfig = await store.disabledNativeSkillConfig();
    assert.deepEqual(nativeConfig.skills.config, [
      {
        path: path.join(temporaryRoot, 'skills', 'external-skill', 'SKILL.md'),
        enabled: false,
      },
      {
        path: path.join(temporaryRoot, 'skills', 'test-skill', 'SKILL.md'),
        enabled: false,
      },
    ]);

    await assert.rejects(
      store.create({ name: 'Too Big', content: 'x'.repeat(129 * 1024) }),
      /128 KB/
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('bundled skills do not inject the removed design disclaimer', async () => {
  const overlyCautious = await readFile(
    path.join(root, 'skills', 'overly-cautious', 'SKILL.md'),
    'utf8'
  );
  assert.ok(!overlyCautious.includes('I am not responsible for any design decisions'));
});

test('provider-native skill discovery cannot bypass FigCC skill modes', async () => {
  const [server, claude] = await Promise.all([
    readFile(path.join(root, 'bridge', 'server.js'), 'utf8'),
    readFile(path.join(root, 'bridge', 'claude-provider.js'), 'utf8'),
  ]);
  assert.ok(server.includes('skillStore.disabledNativeSkillConfig()'));
  assert.ok(server.includes('config: skillConfig'));
  assert.ok(claude.includes('skills: []'));
  assert.ok(!claude.includes("skills: 'all'"));
});

test('external skill file edits are detected without a separate index', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'figcodex-skill-watch-test-'));
  const store = new SkillStore({
    root: temporaryRoot,
    dataDir: path.join(temporaryRoot, '.figcodex-data'),
  });
  await store.create({
    name: 'Watched Skill',
    content: '# Skill: Watched Skill\n\nOriginal instructions.',
  });

  let timeout;
  let watcher;
  try {
    const refreshed = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Timed out waiting for the skill watcher.')), 3_000);
      store.watchChanges(async () => {
        const skills = await store.list();
        if (skills[0]?.content.includes('Updated externally.')) resolve();
      }, reject).then((value) => {
        watcher = value;
        return writeFile(
          path.join(temporaryRoot, 'skills', 'watched-skill', 'SKILL.md'),
          '---\nname: watched-skill\n---\n\nUpdated externally.\n'
        );
      }).catch(reject);
    });
    await refreshed;
  } finally {
    if (timeout) clearTimeout(timeout);
    watcher?.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('skill scan errors stay scoped to skill synchronization', async () => {
  const server = await readFile(path.join(root, 'bridge', 'server.js'), 'utf8');
  assert.ok(server.includes("type: 'skills.error'"));
  assert.ok(server.includes('Could not refresh skills'));
  assert.ok(server.includes('await broadcastSkills(socket);'));
});

test('messages to the plugin are snapshotted so reactive state can be cloned', async () => {
  const ui = await readFile(path.join(root, 'src', 'UI.svelte'), 'utf8');
  // postMessage structured-clones its payload and throws on a Svelte 5 $state
  // Proxy, silently dropping any message that carries reactive state -- which
  // is how save-settings and save-chat-history came to fail without a trace.
  assert.match(ui, /parent\.postMessage\(\{ pluginMessage: \$state\.snapshot\(msg\) \}/);
  assert.ok(!/parent\.postMessage\(\{ pluginMessage: msg \}/.test(ui));
});

test('document reads use the async APIs that dynamic-page access requires', async () => {
  const plugin = await readFile(path.join(root, 'src', 'code.ts'), 'utf8');
  const manifest = JSON.parse(await readFile(path.join(root, 'public', 'manifest.json'), 'utf8'));
  assert.equal(manifest.documentAccess, 'dynamic-page');
  // Under dynamic-page access these synchronous getters throw, so get_styles
  // returned nothing and callers fell back to raw colour values.
  for (const banned of [
    'figma.getNodeById(',
    'getLocalPaintStyles()',
    'getLocalTextStyles()',
    'getLocalEffectStyles()',
    'getLocalGridStyles()',
    'getLocalVariableCollections()',
    'variables.getVariableById(',
  ]) {
    assert.ok(!plugin.includes(banned), `${banned} throws under dynamic-page access`);
  }
  // Style names alone do not say which style holds a given colour.
  assert.match(plugin, /getLocalPaintStylesAsync\(\)[\s\S]{0,400}paints: s\.paints/);
});

test('History groups chats by the Figma document they were held in', async () => {
  const [plugin, ui, history] = await Promise.all([
    readFile(path.join(root, 'src', 'code.ts'), 'utf8'),
    readFile(path.join(root, 'src', 'UI.svelte'), 'utf8'),
    readFile(path.join(root, 'src', 'components', 'History.svelte'), 'utf8'),
  ]);
  // figma.fileKey is restricted to private organisation plugins, so the
  // document name is the only identifier available for grouping.
  assert.ok(plugin.includes('fileName: figma.root.name'));
  assert.ok(ui.includes("if (typeof msg.fileName === 'string') figmaFileName = msg.fileName;"));
  assert.ok(ui.includes('fileName: figmaFileName,'));
  assert.ok(ui.includes('currentFileName={figmaFileName}'));
  // Chats saved before the name was recorded must still be reachable.
  assert.ok(history.includes("const UNGROUPED = 'Ungrouped'"));
  assert.ok(history.includes('isCurrentFile'));
});

test('the resumed chat on launch matches the open Figma document', async () => {
  const ui = await readFile(path.join(root, 'src', 'UI.svelte'), 'utf8');
  // chats[0] used to mean "most recently touched chat in any file", so
  // opening a different Figma document could surface another project's
  // in-progress conversation. Restoring must be scoped to the current file
  // and pick the most recent match by savedAt, not array order.
  assert.ok(!ui.includes('const latest = chats[0];'));
  assert.match(
    ui,
    /filter\(\(c\) => \(c\.fileName\?\.trim\(\) \|\| ''\) === figmaFileName\)[\s\S]{0,80}sort\(\(a, b\) => \(b\.savedAt \|\| 0\) - \(a\.savedAt \|\| 0\)\)/
  );
});

test('History supports moving a chat between project groups', async () => {
  const [ui, history] = await Promise.all([
    readFile(path.join(root, 'src', 'UI.svelte'), 'utf8'),
    readFile(path.join(root, 'src', 'components', 'History.svelte'), 'utf8'),
  ]);
  assert.ok(ui.includes('function moveChat(id: string, targetFileName: string)'));
  assert.ok(ui.includes('onMove={moveChat}'));
  // Two ways to move a chat: drag it onto a group heading, or the "Move to…"
  // select -- the panel is only 320-680px wide, so the sticky heading is a
  // thin, easy-to-miss drop target on its own.
  assert.ok(history.includes('ondrop={(e) => handleDrop(group.name, e)}'));
  assert.ok(history.includes('draggable="true"'));
  assert.ok(history.includes('class="move-select"'));
});

test('chat history is stored without the payloads that overflow the quota', async () => {
  const [ui, plugin] = await Promise.all([
    readFile(path.join(root, 'src', 'UI.svelte'), 'utf8'),
    readFile(path.join(root, 'src', 'code.ts'), 'utf8'),
  ]);
  // clientStorage allows a plugin 5MB across all keys while one attached image
  // may be 26MB, so storing chats verbatim eventually makes setAsync reject and
  // every later chat is lost. Strip at the storage boundary only.
  assert.ok(ui.includes('function historySafeChat(chat: SavedChat): SavedChat'));
  assert.match(ui, /chats\.map\(historySafeChat\)/);
  assert.ok(ui.includes('strippedImageCount: imageCount'));
  assert.ok(ui.includes('apiHistory: undefined,'));
  // A rejected write only reached statusMessage, which renders on an empty
  // chat screen -- never while saving -- so the failure was invisible.
  assert.match(plugin, /catch \(error\)[\s\S]{0,400}could not save chat history/);
});

test('Codex is launched the way Windows requires', async () => {
  const [exec, discovery, appServer] = await Promise.all([
    readFile(path.join(root, 'bridge', 'codex-exec.js'), 'utf8'),
    readFile(path.join(root, 'bridge', 'codex-discovery.js'), 'utf8'),
    readFile(path.join(root, 'bridge', 'codex-app-server.js'), 'utf8'),
  ]);
  // npm installs Codex globally on Windows as a .cmd shim, which node refuses
  // to spawn directly -- it fails with EINVAL -- so every call site has to go
  // through the shared helper rather than spawning the binary itself.
  assert.match(exec, /\.\(cmd\|bat\)\$\/i/);
  for (const source of [discovery, appServer]) {
    assert.ok(!/execFileAsync\(binary/.test(source));
    assert.ok(!/\bspawn\(this\.binary/.test(source));
  }
  assert.ok(appServer.includes('spawnCodex(this.binary'));
  // The extensionless file npm leaves beside it is a POSIX shell script that
  // Windows cannot run, yet it still reports as executable, so the .cmd has to
  // be preferred and existence alone cannot be the test.
  assert.ok(discovery.includes("['codex.cmd', 'codex.exe', 'codex']"));
  assert.ok(discovery.includes('WINDOWS ? constants.F_OK : constants.X_OK'));
});

test('the Windows bridge is supervised from node, not a batch file', async () => {
  const [supervisor, service] = await Promise.all([
    readFile(path.join(root, 'scripts', 'bridge-supervisor.js'), 'utf8'),
    readFile(path.join(root, 'scripts', 'bridge-service.js'), 'utf8'),
  ]);
  // A batch-file loop froze for good on the first console control event: cmd
  // answers Ctrl+C/Ctrl+Break with "Terminate batch job (Y/N)?" on a hidden
  // window, so the bridge died and nothing restarted it. Reproduced, then
  // verified the node supervisor survives the same event and restarts it.
  assert.ok(!service.includes('function launcherCmd'));
  assert.ok(service.includes('SUPERVISOR_ENTRY'));
  for (const signal of ['SIGINT', 'SIGBREAK']) assert.ok(supervisor.includes(`'${signal}'`));
  assert.ok(supervisor.includes('RESTART_DELAY_MS = 5_000'));
  assert.ok(supervisor.includes('existsSync(STOP_FLAG)'));
  // Uninstall once killed the terminal it ran from, because any process whose
  // command line merely mentioned these files matched. Require the launcher's
  // own executables as well as the full path of one of its entry points.
  assert.ok(service.includes("@('wscript.exe','cscript.exe','cmd.exe','node.exe') -contains $_.Name"));
});

test('the bridge supervisor cannot die silently, and is itself supervised', async () => {
  const [supervisor, service] = await Promise.all([
    readFile(path.join(root, 'scripts', 'bridge-supervisor.js'), 'utf8'),
    readFile(path.join(root, 'scripts', 'bridge-service.js'), 'utf8'),
  ]);
  // The supervisor once exited with code 1 and took the bridge with it. Its
  // output went to a hidden console, so there was no trace of why, and Task
  // Scheduler treats any exit as completion, so nothing restarted it.
  assert.ok(supervisor.includes("SUPERVISOR_LOG = path.join(DATA_DIR, 'bridge-supervisor.log')"));
  assert.ok(supervisor.includes("process.on('uncaughtException'"));
  assert.match(supervisor, /catch \(error\) \{\s*log\(`could not start bridge/);
  // wscript has no console, so console control events cannot reach it; it
  // restarts the supervisor until uninstall raises the stop flag.
  assert.ok(service.includes("'Do',"));
  assert.ok(service.includes("'  exitCode = shell.Run(command, 0, True)',"));
  assert.ok(service.includes("'  If fso.FileExists(stopFlag) Then Exit Do',"));
});
