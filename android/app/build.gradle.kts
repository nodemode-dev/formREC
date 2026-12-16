import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val repoRoot: File = rootDir.parentFile
val tauriVersion = (JsonSlurper().parse(File(repoRoot, "src-tauri/tauri.conf.json")) as Map<*, *>)["version"] as String
val appVersion = (findProperty("formrecVersion") as String?)?.takeIf { it.isNotBlank() } ?: tauriVersion
val numbers = appVersion.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 } + listOf(0, 0, 0)
val stagedAssets = File(rootDir, "staged/assets")
val keystore = System.getenv("FORMAI_ANDROID_KEYSTORE")?.takeIf { it.isNotBlank() && File(it).isFile }

android {
    namespace = "ai.nodemode.formrec"
    compileSdk = 35

    defaultConfig {
        applicationId = "ai.nodemode.formrec"
        minSdk = 34
        targetSdk = 35
        versionCode = numbers[0] * 1_000_000 + numbers[1] * 1_000 + numbers[2]
        versionName = appVersion
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = File(keystore)
                storePassword = System.getenv("FORMAI_ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("FORMAI_ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("FORMAI_ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (keystore != null) "release" else "debug")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets {
        getByName("main") {
            assets.srcDirs(stagedAssets)
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
}
