#!/usr/bin/env node
/**
 * patch-gradle-signing.mjs — make `assembleRelease` actually produce a signed APK.
 *
 * ## Why this exists
 *
 * `npx cap add android` writes `android/app/build.gradle` with a `release` build
 * type and **no `signingConfig`** at all. Gradle is happy to run
 * `assembleRelease` in that state and emits `app-release-unsigned.apk`. Our
 * workflow then looked for `app-release.apk`, found nothing, and silently fell
 * back to the debug build — which AGP stamps with `android:testOnly="true"` so
 * Android refuses to install it on a real device without `adb install -t`.
 *
 * So the release step needs two things the template does not provide:
 *
 *   1. a `signingConfigs.release` block that reads the keystore path and the
 *      three credentials from the environment, and
 *   2. `buildTypes.release.signingConfig = signingConfigs.release`
 *
 * The block is only emitted when the keystore path is present in the
 * environment, so a plain local `./gradlew assembleDebug` (or any build without
 * credentials) keeps working exactly as Capacitor shipped it.
 *
 * ## Version metadata
 *
 * `versionCode`/`versionName` come from the template as `1` / `"1.0"`. The
 * download manifest promises `10036` / `1.0.0`. When `APEX_VERSION_CODE` and
 * `APEX_VERSION_NAME` are set they are applied here, so the APK's own
 * `AndroidManifest` matches what the web app reports.
 *
 * Usage:
 *   APEX_KEYSTORE_PATH=/tmp/apex.jks APEX_KEYSTORE_PASSWORD=… \
 *   APEX_KEY_ALIAS=… APEX_KEY_PASSWORD=… APEX_VERSION_CODE=10036 \
 *   node tools/patch-gradle-signing.mjs android/app/build.gradle
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

const target = process.argv[2]
if (!target) {
  console.error('✖ usage: node tools/patch-gradle-signing.mjs <android/app/build.gradle>')
  process.exit(1)
}

const keystorePath = process.env.APEX_KEYSTORE_PATH ?? ''
const storePassword = process.env.APEX_KEYSTORE_PASSWORD ?? ''
const keyAlias = process.env.APEX_KEY_ALIAS ?? ''
const keyPassword = process.env.APEX_KEY_PASSWORD ?? ''

const source = await fs.readFile(target, 'utf8')

function escapeGroovy(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')
}

const lines = []

if (keystorePath) {
  if (!storePassword || !keyAlias || !keyPassword) {
    console.error('✖ a keystore path was given without store/key credentials')
    process.exit(1)
  }
  lines.push('', '    signingConfigs {', '        release {')
  lines.push(`            storeFile file("${escapeGroovy(path.resolve(keystorePath))}")`)
  lines.push(`            storePassword "${escapeGroovy(storePassword)}"`)
  lines.push(`            keyAlias "${escapeGroovy(keyAlias)}"`)
  lines.push(`            keyPassword "${escapeGroovy(keyPassword)}"`)
  lines.push('        }', '    }')
}

const versionCode = process.env.APEX_VERSION_CODE ?? ''
const versionName = process.env.APEX_VERSION_NAME ?? ''

if (lines.length === 0 && !versionCode && !versionName) {
  console.log('• no signing credentials or version overrides — template left untouched')
  process.exit(0)
}

let patched = source

// 1. inject the signingConfigs block right after `android {`
if (lines.length > 0) {
  if (/signingConfigs\s*\{/.test(patched)) {
    console.log('• signingConfigs already present — not adding a second block')
  } else {
    const androidOpen = /^android\s*\{$/m.exec(patched)
    if (!androidOpen) {
      console.error('✖ could not find an `android {` block to patch')
      process.exit(1)
    }
    const insertAt = androidOpen.index + androidOpen[0].length
    patched = patched.slice(0, insertAt) + '\n' + lines.join('\n') + patched.slice(insertAt)
  }

  // 2. point the release build type at it
  const releaseBlock = /(buildTypes\s*\{[\s\S]*?release\s*\{)([\s\S]*?)(\n\s*\})/m
  const match = releaseBlock.exec(patched)
  if (!match) {
    console.error('✖ could not find `buildTypes { release { … } }` to attach signing')
    process.exit(1)
  }
  if (/signingConfig\s/.test(match[2])) {
    console.log('• release build type already has a signingConfig')
  } else {
    patched =
      patched.slice(0, match.index + match[1].length) +
      match[2] +
      '\n            signingConfig signingConfigs.release' +
      patched.slice(match.index + match[1].length + match[2].length)
  }
}

// 3. version metadata, so the APK agrees with the download manifest
if (versionCode) {
  if (/versionCode\s+\d+/.test(patched)) {
    patched = patched.replace(/versionCode\s+\d+/, `versionCode ${Number(versionCode)}`)
  }
}
if (versionName) {
  if (/versionName\s+"[^"]*"/.test(patched)) {
    patched = patched.replace(/versionName\s+"[^"]*"/, `versionName "${escapeGroovy(versionName)}"`)
  }
}

await fs.writeFile(target, patched, 'utf8')

const applied = []
if (keystorePath) applied.push('release signing config')
if (versionCode) applied.push(`versionCode ${versionCode}`)
if (versionName) applied.push(`versionName ${versionName}`)
console.log(`✔ ${path.basename(target)}: ${applied.join(', ')}`)

// Fail loudly rather than shipping an unsigned release: if we were asked to sign,
// the file must now contain both halves of the contract.
if (keystorePath) {
  const check = await fs.readFile(target, 'utf8')
  if (!/signingConfigs\s*\{/.test(check) || !/signingConfig\s+signingConfigs\.release/.test(check)) {
    console.error('✖ signing was requested but the patch did not take — refusing to continue')
    process.exit(1)
  }
}
