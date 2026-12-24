const fs = require('node:fs')
const path = require('node:path')
const { withGradleProperties, withAndroidManifest, withAppBuildGradle, withDangerousMod, withMainApplication } = require('@expo/config-plugins')

const restrictWebSocketRedirects = `    com.facebook.react.modules.websocket.WebSocketModule.setCustomClientBuilder { builder ->
      builder.followRedirects(false).followSslRedirects(false)
    }`
const nodeStartup = `    if (EvaZeroTierService.inNodeProcess(this)) return
    EvaZeroTier.install(this)`
const nodeSources = `    def evaNode = file("$rootDir/../../../.build/zt/dist")
    tasks.named("preBuild").configure {
        doFirst {
            (project.findProperty("reactNativeArchitectures") ?: "arm64-v8a").split(",").each { arch ->
                if (!new File(evaNode, "jniLibs/" + arch + "/libeva_zt.so").isFile())
                    throw new GradleException("Missing libeva_zt.so for " + arch)
            }
        }
    }
    sourceSets.main.assets.srcDir(new File(evaNode, "assets"))
    sourceSets.main.jniLibs.srcDir(new File(evaNode, "jniLibs"))`

module.exports = function withEvaUpdates(config) {
  config = withGradleProperties(config, config => {
    config.modResults = config.modResults.filter(x => x.key !== 'reactNativeDevServerIp')
    config.modResults.push({type: 'property', key: 'reactNativeDevServerIp', value: '127.0.0.1'})
    return config
  })
  config = withMainApplication(config, config => {
    const source = config.modResults.contents
    if (!source.includes(restrictWebSocketRedirects)) {
      const anchor = '    super.onCreate()'
      if (!source.includes(anchor)) throw new Error('MainApplication startup anchor is missing')
      config.modResults.contents = source.replace(anchor, `${anchor}\n${restrictWebSocketRedirects}`)
    }
    if (!config.modResults.contents.includes(nodeStartup)) {
      config.modResults.contents = config.modResults.contents.replace(restrictWebSocketRedirects, `${nodeStartup}\n${restrictWebSocketRedirects}`)
    }
    return config
  })
  config = withAppBuildGradle(config, config => {
    // The Release is unsigned until the local build script signs a test copy.
    config.modResults.contents = config.modResults.contents.replace(/(release\s*\{[^{}]*?)signingConfig signingConfigs\.debug/, '$1signingConfig null')
    // Use the lightweight verifier directly. Android 8 does not expose Ed25519 through JCA.
    const verifier = 'org.bouncycastle:bcprov-jdk18on:1.79'
    if (!config.modResults.contents.includes(verifier)) {
      config.modResults.contents += '\ndependencies { implementation("' + verifier + '") }\n'
    }
    const marker = '-DCMAKE_OBJECT_PATH_MAX=240'
    if (!config.modResults.contents.includes(marker)) {
      config.modResults.contents = config.modResults.contents.replace('defaultConfig {', `defaultConfig {\n        externalNativeBuild { cmake { arguments "${marker}"; cppFlags("-ffile-prefix-map=" + gradle.gradleUserHomeDir.absolutePath.replace(File.separator, '/') + "=.gradle", "-ffile-prefix-map=" + rootDir.parentFile.parentFile.parentFile.absolutePath.replace(File.separator, '/') + "=.") } }`)
    }
    if (!config.modResults.contents.includes('EVA_CXX_DIR')) {
      config.modResults.contents = config.modResults.contents.replace('android {', 'android {\n    externalNativeBuild { cmake { buildStagingDirectory file(System.getenv("EVA_CXX_DIR") ?: "$rootDir/../../../.build/cxx") } }')
    }
    if (!config.modResults.contents.includes('def evaNode =')) {
      config.modResults.contents = config.modResults.contents.replace('android {', `android {\n${nodeSources}`)
    }
    return config
  })
  config = withAndroidManifest(config, config => {
    const app = config.modResults.manifest.application[0]
    app.service ??= []
    if (!app.service.some(entry => entry.$?.['android:name'] === '.EvaZeroTierService')) {
      app.service.push({ $: { 'android:name': '.EvaZeroTierService', 'android:exported': 'false', 'android:process': ':eva_zt' } })
    }
    app.$['android:allowBackup'] = 'false'
    app.$['android:networkSecurityConfig'] = '@xml/network_security_config'
    app.provider ??= []
    const authority = `${config.android.package}.evaupdates`
    if (!app.provider.some(entry => entry.$?.['android:authorities'] === authority)) {
      app.provider.push({
        $: { 'android:name': 'androidx.core.content.FileProvider', 'android:authorities': authority, 'android:exported': 'false', 'android:grantUriPermissions': 'true' },
        'meta-data': [{ $: { 'android:name': 'android.support.FILE_PROVIDER_PATHS', 'android:resource': '@xml/eva_update_paths' } }],
      })
    }
    return config
  })
  return withDangerousMod(config, ['android', async config => {
    const resources = path.join(config.modRequest.platformProjectRoot, 'app/src/main/res/xml')
    fs.mkdirSync(resources, { recursive: true })
    fs.writeFileSync(path.join(resources, 'eva_update_paths.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<paths><cache-path name="eva_updates" path="eva-updates/" /></paths>\n')
    fs.writeFileSync(path.join(resources, 'network_security_config.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n  <base-config cleartextTrafficPermitted="true">\n    <trust-anchors>\n      <certificates src="system" />\n      <certificates src="user" />\n    </trust-anchors>\n  </base-config>\n</network-security-config>\n')
    const licenses = path.join(config.modRequest.platformProjectRoot, 'app/src/main/assets/licenses')
    fs.mkdirSync(licenses, { recursive: true })
    fs.copyFileSync(path.resolve(__dirname, '../../../LICENSE'), path.join(licenses, 'DSH-Remote-MIT.txt'))
    fs.copyFileSync(path.resolve(__dirname, '../../../licenses/Happier.txt'), path.join(licenses, 'Happier.txt'))
    fs.copyFileSync(path.resolve(__dirname, '../../../licenses/Pixelarticons.txt'), path.join(licenses, 'Pixelarticons.txt'))
    for (const [folder, name] of [['vendor/ds-bot', 'DS-Bot'], ['screens/bot/assets', 'Bot-Assets']]) {
      for (const doc of ['LICENSE', 'NOTICE']) {
        fs.copyFileSync(path.resolve(__dirname, '../../../packages/app-core/src', folder, doc), path.join(licenses, name + '-' + doc + '.txt'))
      }
    }
    return config
  }])
}
