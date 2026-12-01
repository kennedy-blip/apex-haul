#!/usr/bin/env node
/**
 * patch-mainactivity.mjs — register the two hand-written Capacitor plugins
 * inside the `MainActivity` that `npx cap add android` generates.
 *
 * Capacitor's generated activity is an empty `extends BridgeActivity {}`.
 * Annotation scanning is disabled in the release build (ProGuard strips
 * reflectively-loaded classes), so the plugins must be registered explicitly:
 *
 *   registerPlugin(SteeringWheelGyroImuPlugin.class);
 *   registerPlugin(EngineRumbleHapticPlugin.class);
 *
 * The script is idempotent and fails loudly if it cannot find the class, so the
 * release workflow never silently ships an APK without gyro support.
 *
 *   node tools/patch-mainactivity.mjs android/app/src/main/java/com/apexhaul/overland/MainActivity.java
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

const target = process.argv[2]
if (!target) {
  console.error('✖ usage: node tools/patch-mainactivity.mjs <MainActivity.java>')
  process.exit(2)
}

const REGISTRATION = `package ai.arena.apexhaul;

import com.getcapacitor.BridgeActivity;

/**
 * The single Activity hosting the Capacitor WebView.
 *
 * <p>The two hand-written plugins are registered explicitly rather than through
 * annotation scanning: ProGuard in the release build strips reflectively-looked-up
 * classes, and a missing gyro plugin on a shipped APK is a support ticket nobody
 * can reproduce.
 */
public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(android.os.Bundle savedInstanceState) {
        // Registered before super.onCreate so the bridge finds them at startup.
        registerPlugin(SteeringWheelGyroImuPlugin.class);
        registerPlugin(EngineRumbleHapticPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`

const source = await fs.readFile(target, 'utf8').catch(() => null)
if (source === null) {
  console.error(`✖ ${target} does not exist — run \`npx cap add android\` first`)
  process.exit(1)
}

const alreadyRegistered = source.includes('registerPlugin(SteeringWheelGyroImuPlugin.class)')

// Keep whatever package the generated activity declares, and place the plugins
// in that package by copying the plugin sources next to it.
const pkg = source.match(/^package\s+([\w.]+);/m)?.[1] ?? 'com.apexhaul.overland'
const pluginDir = path.dirname(target)
const replacements = [['ai.arena.apexhaul', pkg]]
const rewritten = REGISTRATION.replace(/ai\.arena\.apexhaul/g, pkg)

if (alreadyRegistered) {
  console.log(`• ${path.basename(target)} already registers the plugins`)
} else {
  await fs.writeFile(target, rewritten, 'utf8')
  console.log(`✔ registered both plugins in ${path.relative(process.cwd(), target)} (package ${pkg})`)
}

// Copy the plugin sources into the generated package so the imports resolve.
// Resolve the repo root from this script's own location, never from cwd.
//
// The canonical sources live in `native/android-plugins/`, NOT under
// `android/`. `cap add android` deletes the whole generated platform directory,
// so anything the plugins are read from must be outside it — reading from
// `android/.../ai/arena/apexhaul` worked only on machines that happened to keep
// a stale copy around and failed on every clean CI checkout.
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const repoPlugins = path.join(repoRoot, 'native/android-plugins')
for (const name of ['SteeringWheelGyroImuPlugin.java', 'EngineRumbleHapticPlugin.java']) {
  const dest = path.join(pluginDir, name)
  try {
    let text = await fs.readFile(path.join(repoPlugins, name), 'utf8')
    for (const [from, to] of replacements) text = text.split(from).join(to)
    if (path.resolve(dest) !== path.resolve(path.join(repoPlugins, name))) {
      await fs.writeFile(dest, text, 'utf8')
      console.log(`  copied ${name} → ${pkg}`)
    }
  } catch (err) {
    console.error(`  ✖ could not copy ${name}: ${err.message}`)
    process.exitCode = 1
  }
}
