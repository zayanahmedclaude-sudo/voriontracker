#!/usr/bin/env node
// Builds a signed Windows release of the Tauri agent:
//   1. embeds server endpoints from the repository .env files (like
//      generate-embedded-config.cjs did for Electron)
//   2. publishes and signs VorionSupervisor.exe
//   3. builds the signed NSIS installer and updater signature
//   4. writes HourKeeprTrackerSetup.exe (+ the legacy VorionTrackerSetup.exe
//      name), latest.json and latest.yml for GitHub Releases
//      (VorionDevTeam/tracker-download)
//
// Signing: VORION_SIGN_PASSWORD for the PFX, or the Vorion Systems
// certificate installed in the Windows store (see sign-file.ps1). The updater
// key has no password. Optional: VORION_SIGN_PFX, TAURI_SIGNING_PRIVATE_KEY(_PATH)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --fast: local test installer. Uses the release-fast Cargo profile (all CPU
// cores, no LTO), allows an unsigned build, and writes no update manifests so
// it can never be published to the fleet by mistake.
const fast = process.argv.includes('--fast');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..');
const run = (cmd, args, opts = {}) => {
  const useShell = process.platform === 'win32';
  // Under a shell, the shell re-splits the joined command on spaces, so any
  // arg containing a space (paths like "…\Vorion Tracker\…") must be quoted.
  const q = (a) => (useShell && /[\s&|<>^"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const r = spawnSync(q(cmd), args.map(q), { stdio: 'inherit', shell: useShell, windowsVerbatimArguments: false, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status})`);
};

function parseEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

const env = Object.assign({}, ...[path.join(root, '.env.local'), path.join(root, '.env'), path.join(repo, '.env.local'), path.join(repo, '.env')].map(parseEnv).reverse());
const embed = {
  VORION_EMBED_WORKTRACK_SERVER: env.WORKTRACK_SERVER || '',
  VORION_EMBED_SOCKET_SERVER_URL: env.SOCKET_SERVER_URL || env.NEXT_PUBLIC_SOCKET_SERVER_URL || '',
  VORION_EMBED_LIVEKIT_URL: env.LIVEKIT_URL || '',
  VORION_EMBED_LOCAL_TEST_SERVER_URL: env.LOCAL_TEST_SERVER_URL || 'http://localhost:3000',
  VORION_EMBED_VORION_LOCAL_TEST: env.VORION_LOCAL_TEST || '',
  VORION_EMBED_ALLOWED_UPLOAD_DOMAINS: env.ALLOWED_UPLOAD_DOMAINS || '',
};
for (const [k, v] of Object.entries(embed)) if (!v) delete embed[k];
console.log('[build] embedded config:', Object.keys(embed));
// VORION_LOCAL_TEST points the packaged agent at localhost before the
// release-build URL checks run; it must never reach the fleet.
if (!fast && String(embed.VORION_EMBED_VORION_LOCAL_TEST || '').toLowerCase() === 'true') {
  throw new Error('[build] VORION_LOCAL_TEST=true is set in an .env file. Remove it, or use --fast for a local test installer.');
}

// Updater signing key (minisign). Generated once with: npx tauri signer generate -w ../VorionSign/updater.key
const keyPath = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || path.join(repo, 'VorionSign', 'updater.key');
const tauriEnv = { ...process.env, ...embed };
if (fast && !process.env.VORION_SIGN_PASSWORD) {
  process.env.VORION_ALLOW_UNSIGNED = '1';
  tauriEnv.VORION_ALLOW_UNSIGNED = '1';
  console.warn('[build] FAST TEST BUILD: unsigned, not for distribution.');
}
if (!tauriEnv.TAURI_SIGNING_PRIVATE_KEY && fs.existsSync(keyPath)) tauriEnv.TAURI_SIGNING_PRIVATE_KEY = fs.readFileSync(keyPath, 'utf8');
// updater.key was generated without a password; an unset variable would make
// the Tauri CLI stop and prompt for one.
if (tauriEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) tauriEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '';

// 1. Supervisor
const sup = path.join(root, 'supervisor');
const supOut = path.join(sup, 'publish');
run('dotnet', ['publish', path.join(sup, 'VorionSupervisor.csproj'), '--configfile', path.join(sup, 'NuGet.Config'), '-c', 'Release', '-o', supOut], {
  env: { ...process.env, DOTNET_CLI_HOME: path.join(root, '.dotnet-home') },
});
const resDir = path.join(root, 'src-tauri', 'resources');
fs.mkdirSync(resDir, { recursive: true });
fs.copyFileSync(path.join(supOut, 'VorionSupervisor.exe'), path.join(resDir, 'VorionSupervisor.exe'));
fs.copyFileSync(path.join(repo, 'VorionSign', 'VorionPublic.cer'), path.join(resDir, 'VorionPublic.cer'));
run('powershell', ['-NoProfile', '-NonInteractive', '-File', path.join(root, 'scripts', 'sign-file.ps1'), path.join(resDir, 'VorionSupervisor.exe')]);

// 2. App + installer (Tauri signs the binary and installer via signCommand)
run('npx', ['tauri', 'build', '--bundles', 'nsis', ...(fast ? ['--', '--profile', 'release-fast'] : [])], { cwd: root, env: tauriEnv });

// 3. Updater manifest
const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
// Matches src-tauri/.cargo/config.toml (short path avoids MAX_PATH issues).
const nsisDir = `C:/vorion-build/target/${fast ? 'release-fast' : 'release'}/bundle/nsis`;
// The output folder keeps installers from earlier builds (other versions, and
// the pre-rename "Vorion Tracker_…" name): take exactly this build's.
const bundleName = `${conf.productName}_${conf.version}_x64-setup.exe`;
if (fast) {
  const setup = fs.existsSync(path.join(nsisDir, bundleName)) ? bundleName : null;
  if (!setup) throw new Error(`No installer ${bundleName} in ${nsisDir}`);
  fs.copyFileSync(path.join(nsisDir, setup), path.join(nsisDir, 'HourKeeprTrackerSetup-TEST.exe'));
  console.log(`\n[build] Test installer: ${nsisDir}/HourKeeprTrackerSetup-TEST.exe\n(No latest.json/latest.yml written: test builds are not for release.)`);
  process.exit(0);
}
const installer = fs.existsSync(path.join(nsisDir, bundleName)) ? bundleName : null;
const sigFile = installer && path.join(nsisDir, `${installer}.sig`);
if (!installer || !fs.existsSync(sigFile)) throw new Error('Installer or updater signature missing; is TAURI_SIGNING_PRIVATE_KEY set?');
const publishedName = 'HourKeeprTrackerSetup.exe';
// Same installer under the pre-rename name: download links that end in
// /releases/latest/download/VorionTrackerSetup.exe (the Deploy page's
// NEXT_PUBLIC_AGENT_WINDOWS_DOWNLOAD_URL, older docs) keep working.
const legacyName = 'VorionTrackerSetup.exe';
fs.copyFileSync(path.join(nsisDir, installer), path.join(nsisDir, publishedName));
fs.copyFileSync(path.join(nsisDir, installer), path.join(nsisDir, legacyName));
const manifest = {
  version: conf.version,
  notes: `HourKeepr Tracker ${conf.version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature: fs.readFileSync(sigFile, 'utf8').trim(),
      url: `https://github.com/VorionDevTeam/tracker-download/releases/download/v${conf.version}/${publishedName}`,
    },
  },
};
fs.writeFileSync(path.join(nsisDir, 'latest.json'), JSON.stringify(manifest, null, 2));

// 4. Migration: Electron agents (electron-updater) read latest.yml from the
// same release and run the installer with /S --updated. Pointing it at the
// Tauri installer upgrades the fleet in place; enrollment is preserved by the
// installer hooks.
const { createHash } = await import('node:crypto');
const bytes = fs.readFileSync(path.join(nsisDir, publishedName));
const sha512 = createHash('sha512').update(bytes).digest('base64');
const yml = [
  `version: ${conf.version}`,
  'files:',
  `  - url: ${publishedName}`,
  `    sha512: ${sha512}`,
  `    size: ${bytes.length}`,
  `path: ${publishedName}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  '',
].join('\n');
fs.writeFileSync(path.join(nsisDir, 'latest.yml'), yml);
console.log(`\n[build] Release files in ${nsisDir}:\n  ${publishedName}\n  ${legacyName}  (same file, keeps old download links working)\n  latest.json  (Tauri updater)\n  latest.yml   (lets existing Electron agents migrate)\nUpload all four to the GitHub release tagged v${conf.version}.`);
