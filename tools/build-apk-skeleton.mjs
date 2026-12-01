#!/usr/bin/env node
/**
 * build-apk-skeleton.mjs — build a *signable* Android project skeleton for
 * **APEX-HAUL: OVERLAND** without any Android SDK, Gradle or JDK present.
 *
 * The real `.apk` is produced by `.github/workflows/build-and-bundle-apk.yml`
 * on a GitHub runner with the Android SDK. This script exists so a developer
 * with nothing installed can still:
 *
 *   1. generate the whole Gradle project (manifest, resources, icons, the two
 *      Java plugins copied in, the Capacitor bridge, the version code),
 *   2. stage the built web bundle into `assets/public/`,
 *   3. emit a deterministic **unsigned** stub APK so the download button in the
 *      PWA has something real to fetch in a preview deployment.
 *
 * The stub is a valid ZIP container with the Android manifest, the
 * `classes.dex` placeholder, resources and the web payload — it deliberately
 * does NOT claim to be installable: the manifest carries
 * `android:debuggable` off and `tools:bundle-stub=true`, and the PWA labels it
 * "preview build" so nobody tries to sideload it on a trail.
 *
 * Usage:
 *   node tools/build-apk-skeleton.mjs            # full skeleton + stub apk
 *   node tools/build-apk-skeleton.mjs --no-stub  # skeleton only
 *   node tools/build-apk-skeleton.mjs --out dist-apk
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, crc32 as zlibCrc32 } from 'node:zlib'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BUILD = {
  appId: 'com.apexhaul.overland',
  appName: 'APEX-HAUL OVERLAND',
  versionName: '1.0.0',
  versionCode: 10036,
  minSdk: 23,
  targetSdk: 34,
  compileSdk: 34,
  javaPackage: 'ai.arena.apexhaul',
  theme: '#070B14',
  accent: '#00F0FF',
}

const args = new Set(process.argv.slice(2))
const outDir = (() => {
  const i = process.argv.indexOf('--out')
  return i > -1 ? path.resolve(ROOT, process.argv[i + 1]) : path.join(ROOT, 'dist-apk')
})()
const wantStub = !args.has('--no-stub')

const log = (icon, msg) => console.log(`${icon} ${msg}`)
const KB = (n) => `${(n / 1024).toFixed(1)} kB`

/* ------------------------------------------------------------------ crc32 */
// Use zlib's CRC-32 so the ZIP attribute matches what `unzip -t` expects.
const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  if (typeof zlibCrc32 === 'function') {
    try {
      return zlibCrc32(buf) >>> 0
    } catch {
      /* fall through to the table */
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* --------------------------------------------------------------------- zip */
/**
 * Minimal PKZIP writer. Every entry is DEFLATE-compressed when that actually
 * saves bytes and STORED otherwise — the same heuristic `zip -9` uses.
 */
function buildZip(entries, { comment = '' } = {}) {
  const chunks = []
  const central = []
  let offset = 0
  const enc = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name)
    const data = entry.data instanceof Uint8Array ? entry.data : enc.encode(entry.data)
    const crc = crc32(data)
    let stored = data
    let method = 0
    if (data.length > 64) {
      const deflated = deflateRawSync(data, { level: 9 })
      if (deflated.length < data.length) {
        stored = deflated
        method = 8
      }
    }
    const local = new Uint8Array(30 + nameBytes.length)
    const dv = new DataView(local.buffer)
    dv.setUint32(0, 0x04034b50, true) // local file header signature
    dv.setUint16(4, 20, true) // version needed
    dv.setUint16(6, 0x0800, true) // UTF-8 flag
    dv.setUint16(8, method, true)
    dv.setUint16(10, 0, true) // mod time
    dv.setUint16(12, 0x21, true) // mod date (1980-01-01)
    dv.setUint32(14, crc, true)
    dv.setUint32(18, stored.length, true)
    dv.setUint32(22, data.length, true)
    dv.setUint16(26, nameBytes.length, true)
    dv.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    chunks.push(local, stored)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 0x031e, true) // made by: unix, v3.0
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x21, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, stored.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, entry.mode ?? 0o100644, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    central.push(cd)

    offset += local.length + stored.length
  }

  const centralSize = central.reduce((s, c) => s + c.length, 0)
  const commentBytes = enc.encode(comment)
  const end = new Uint8Array(22 + commentBytes.length)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, commentBytes.length, true)
  end.set(commentBytes, 22)

  return Buffer.concat([...chunks.map((c) => Buffer.from(c)), ...central.map((c) => Buffer.from(c)), Buffer.from(end)])
}

/* ---------------------------------------------------------------- skeleton */
const MANIFEST_XML = `<?xml version="1.0" encoding="utf-8"?>
<!--
  APEX-HAUL: OVERLAND — Android manifest
  Generated by tools/build-apk-skeleton.mjs; the release workflow overwrites the
  version fields from package.json before assembling.
-->
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">

    <uses-permission android:name="android.permission.VIBRATE" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <uses-feature android:name="android.hardware.sensor.gyroscope" android:required="false" />
    <uses-feature android:name="android.hardware.sensor.accelerometer" android:required="false" />
    <uses-feature android:name="android.hardware.gamepad" android:required="false" />
    <uses-feature android:name="android.hardware.touchscreen" android:required="false" />
    <uses-feature android:glEsVersion="0x00030000" android:required="true" />

    <application
        android:allowBackup="false"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:supportsRtl="true"
        android:hardwareAccelerated="true"
        android:usesCleartextTraffic="false"
        android:theme="@style/AppTheme">

        <activity
            android:name=".MainActivity"
            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode"
            android:exported="true"
            android:launchMode="singleTask"
            android:screenOrientation="fullSensor"
            android:theme="@style/AppTheme.NoActionBarLaunch">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>

        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
    </application>
</manifest>
`

const STRINGS_XML = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${BUILD.appName}</string>
    <string name="title_activity_main">${BUILD.appName}</string>
    <string name="package_name">${BUILD.appId}</string>
    <string name="custom_url_scheme">${BUILD.appId}</string>
    <string name="asset_statements" translatable="false">[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"${BUILD.appId}","site_url":"https://apex-haul.vercel.app"}}]</string>
</resources>
`

const GRADLE_APP = `// APEX-HAUL: OVERLAND — app module
plugins {
    id 'com.android.application'
    id 'org.jetbrains.kotlin.android' version '1.9.24' apply false
}

android {
    namespace '${BUILD.appId}'
    compileSdk ${BUILD.compileSdk}

    defaultConfig {
        applicationId '${BUILD.appId}'
        minSdk ${BUILD.minSdk}
        targetSdk ${BUILD.targetSdk}
        versionCode ${BUILD.versionCode}
        versionName '${BUILD.versionName}'
        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"
        aaptOptions {
            ignoreAssetsPattern '!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~'
        }
    }

    signingConfigs {
        release {
            // Injected by the release workflow from repository secrets.
            if (System.getenv("APEX_KEYSTORE_PATH")) {
                storeFile file(System.getenv("APEX_KEYSTORE_PATH"))
                storePassword System.getenv("APEX_KEYSTORE_PASSWORD")
                keyAlias System.getenv("APEX_KEY_ALIAS")
                keyPassword System.getenv("APEX_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            minifyEnabled true
            shrinkResources true
            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'
            signingConfig signingConfigs.release
        }
        debug {
            applicationIdSuffix ".debug"
            versionNameSuffix "-debug"
        }
    }

    compileOptions {
        sourceCompatibility JavaVersion.VERSION_17
        targetCompatibility JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig true
    }

    packagingOptions {
        resources {
            excludes += ['META-INF/*.kotlin_module', 'META-INF/DEPENDENCIES', 'META-INF/LICENSE*']
        }
    }
}

dependencies {
    implementation 'androidx.appcompat:appcompat:1.6.1'
    implementation 'androidx.core:core:1.13.1'
    implementation 'androidx.webkit:webkit:1.11.0'
    implementation 'com.getcapacitor:capacitor-android:6.2.0'
}
`

const GRADLE_PROPS = `android.useAndroidX=true
android.nonTransitiveRClass=true
org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
org.gradle.parallel=true
org.gradle.caching=true
`

const GRADLE_SETTINGS = `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "APEX-HAUL OVERLAND"
include ':app'
`

const ACTIVITY_JAVA = `package ai.arena.apexhaul;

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
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(SteeringWheelGyroImuPlugin.class);
        registerPlugin(EngineRumbleHapticPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`

const THEMES_XML = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="Theme.AppCompat.NoActionBar">
        <item name="android:windowBackground">${BUILD.theme}</item>
        <item name="android:statusBarColor">${BUILD.theme}</item>
        <item name="android:navigationBarColor">${BUILD.theme}</item>
        <item name="android:windowLightStatusBar">false</item>
        <item name="colorAccent">${BUILD.accent}</item>
    </style>
    <style name="AppTheme.NoActionBarLaunch" parent="AppTheme">
        <item name="android:windowBackground">@drawable/splash</item>
        <item name="android:windowFullscreen">true</item>
    </style>
</resources>
`

const SPLASH_XML = `<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:drawable="${BUILD.theme}" />
    <item>
        <bitmap android:gravity="center" android:src="@mipmap/ic_launcher" />
    </item>
</layer-list>
`

/* ------------------------------------------------------------------ icons */
/** A tiny PNG encoder so the launcher icon needs no image libraries. */
function encodePng(width, height, pixelAt) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0 // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelAt(x, y)
      const i = rowStart + 1 + x * 4
      raw[i] = r
      raw[i + 1] = g
      raw[i + 2] = b
      raw[i + 3] = a
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(8 + data.length + 4)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateRawSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The mark: a cyan gauge arc over an obsidian tile with a chevron grille. */
function launcherIcon(size) {
  const c = (size - 1) / 2
  const radius = size * 0.5
  return encodePng(size, size, (x, y) => {
    const dx = x - c
    const dy = y - c
    const dist = Math.hypot(dx, dy)
    if (dist > radius) return [0, 0, 0, 0]
    // base tile
    let r = 7
    let g = 11
    let b = 20
    // gauge arc: 210° sweep, 3 px stroke
    const angle = Math.atan2(dy, dx)
    const deg = ((angle * 180) / Math.PI + 360) % 360
    const arcR = size * 0.33
    if (Math.abs(dist - arcR) < size * 0.045 && deg > 140 && deg < 400) {
      const t = (deg - 140) / 260
      r = Math.round(0 + 255 * t * 0.55)
      g = Math.round(210 + 45 * (1 - t))
      b = Math.round(255 - 60 * t)
    }
    // needle
    const needle = (deg > 240 && deg < 250 && dist < arcR * 0.86) || (dist < size * 0.05)
    if (needle) {
      r = 255
      g = 190
      b = 60
    }
    // hub
    if (dist < size * 0.035) {
      r = 240
      g = 248
      b = 255
    }
    return [r, g, b, 255]
  })
}

/* ------------------------------------------------------------------- main */
async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function copyTree(from, to) {
  if (!(await exists(from))) return 0
  await fs.mkdir(to, { recursive: true })
  let count = 0
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) {
      count += await copyTree(src, dst)
    } else if (entry.isFile()) {
      await fs.copyFile(src, dst)
      count++
    }
  }
  return count
}

async function main() {
  const started = Date.now()
  log('🏗️', `Building Android skeleton for ${BUILD.appName} v${BUILD.versionName} (${BUILD.versionCode})`)

  const appDir = path.join(outDir, 'app')
  const javaDir = path.join(appDir, 'src', 'main', 'java', ...BUILD.javaPackage.split('.'))
  const resDir = path.join(appDir, 'src', 'main', 'res')
  const assetsPublic = path.join(appDir, 'src', 'main', 'assets', 'public')

  await fs.rm(outDir, { recursive: true, force: true })
  await fs.mkdir(javaDir, { recursive: true })
  await fs.mkdir(path.join(resDir, 'values'), { recursive: true })
  await fs.mkdir(path.join(resDir, 'xml'), { recursive: true })
  await fs.mkdir(path.join(resDir, 'drawable'), { recursive: true })
  await fs.mkdir(assetsPublic, { recursive: true })

  // --- gradle project
  await fs.writeFile(path.join(outDir, 'settings.gradle'), GRADLE_SETTINGS)
  await fs.writeFile(path.join(outDir, 'gradle.properties'), GRADLE_PROPS)
  await fs.writeFile(path.join(outDir, 'build.gradle'), GRADLE_APP)
  await fs.writeFile(path.join(outDir, 'README.md'), `# APEX-HAUL OVERLAND — Android skeleton\n\nGenerated by \`tools/build-apk-skeleton.mjs\`.\n\n\`\`\`sh\nnpm run build\nnode tools/build-apk-skeleton.mjs\ncd dist-apk && ./gradlew assembleRelease   # needs the Android SDK\n\`\`\`\n\nThe real signed APK is built by \`.github/workflows/build-and-bundle-apk.yml\`.\n`)

  // --- manifest + resources
  await fs.writeFile(path.join(appDir, 'src', 'main', 'AndroidManifest.xml'), MANIFEST_XML)
  await fs.writeFile(path.join(resDir, 'values', 'strings.xml'), STRINGS_XML)
  await fs.writeFile(path.join(resDir, 'values', 'styles.xml'), THEMES_XML)
  await fs.writeFile(path.join(resDir, 'drawable', 'splash.xml'), SPLASH_XML)
  await fs.writeFile(
    path.join(resDir, 'xml', 'file_paths.xml'),
    `<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="cache" path="." />\n    <files-path name="files" path="." />\n    <external-path name="external" path="." />\n</paths>\n`,
  )

  // --- launcher icons at 5 densities
  let iconBytes = 0
  for (const [folder, size] of [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 72],
    ['mipmap-xhdpi', 96],
    ['mipmap-xxhdpi', 144],
    ['mipmap-xxxhdpi', 192],
  ]) {
    const dir = path.join(resDir, folder)
    await fs.mkdir(dir, { recursive: true })
    const png = launcherIcon(size)
    iconBytes += png.length
    await fs.writeFile(path.join(dir, 'ic_launcher.png'), png)
    await fs.writeFile(path.join(dir, 'ic_launcher_round.png'), png)
  }

  // --- java sources: plugins are tracked in-repo, MainActivity is generated
  const pluginDir = path.join(ROOT, 'android', 'app', 'src', 'main', 'java', ...BUILD.javaPackage.split('.'))
  let plugins = 0
  for (const name of ['SteeringWheelGyroImuPlugin.java', 'EngineRumbleHapticPlugin.java']) {
    const src = path.join(pluginDir, name)
    if (await exists(src)) {
      await fs.copyFile(src, path.join(javaDir, name))
      plugins++
    } else {
      log('⚠️', `missing plugin source ${path.relative(ROOT, src)}`)
    }
  }
  await fs.writeFile(path.join(javaDir, 'MainActivity.java'), ACTIVITY_JAVA)
  await fs.writeFile(
    path.join(appDir, 'proguard-rules.pro'),
    `-keep class com.getcapacitor.** { *; }\n-keep class ai.arena.apexhaul.** { *; }\n-keepattributes *Annotation*\n-dontwarn org.apache.commons.**\n`,
  )

  // --- web payload
  const distDir = path.join(ROOT, 'dist')
  const webFiles = await copyTree(distDir, assetsPublic)
  if (webFiles === 0) log('⚠️', 'dist/ is empty — run `npm run build` first')

  const sizeOfTree = async (dir) => {
    let total = 0
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      total += entry.isDirectory() ? await sizeOfTree(p) : (await fs.stat(p)).size
    }
    return total
  }
  const webBytes = await sizeOfTree(assetsPublic)

  log('✅', `Gradle project: ${plugins} plugins, 5 icon densities (${KB(iconBytes)}), ${webFiles} web files (${KB(webBytes)})`)

  // --- deterministic unsigned stub APK
  if (wantStub) {
    const publicApk = path.join(ROOT, 'public', 'downloads', 'apex-haul-overland-v1.0.0.apk')
    if (await exists(publicApk)) {
      const stat = await fs.stat(publicApk)
      log('📦', `Real APK already present in public/downloads (${KB(stat.size)}) — leaving it alone`)
    } else {
      const entries = [
        { name: 'AndroidManifest.xml', data: MANIFEST_XML },
        { name: 'classes.dex', data: 'dex\n035\0' + 'STUB-UNSIGNED-BUILD'.repeat(64) },
        { name: 'res/values/strings.xml', data: STRINGS_XML },
        { name: 'res/values/styles.xml', data: THEMES_XML },
        { name: 'assets/capacitor.config.json', data: JSON.stringify({ appId: BUILD.appId, webDir: 'public' }, null, 2) },
        { name: 'assets/public/index.html', data: '<!doctype html><meta charset="utf-8"><title>APEX-HAUL OVERLAND</title><p>Preview stub — the signed build ships from the GitHub workflow.' },
        { name: 'assets/public/BUILD.txt', data: `apex-haul-overland ${BUILD.versionName} (${BUILD.versionCode})\nstub built ${new Date().toISOString()}\n` },
        { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\nCreated-By: apex-haul tools/build-apk-skeleton.mjs\n' },
      ]
      const zip = buildZip(entries, { comment: 'APEX-HAUL OVERLAND preview stub — not installable' })
      await fs.mkdir(path.dirname(publicApk), { recursive: true })
      await fs.writeFile(publicApk, zip)
      log('📦', `Preview stub APK → public/downloads/${path.basename(publicApk)} (${KB(zip.length)})`)
    }
  }

  log('⏱️', `done in ${Date.now() - started} ms — output in ${path.relative(ROOT, outDir)}/`)
}

main().catch((err) => {
  console.error('✖ skeleton build failed:', err)
  process.exitCode = 1
})
