plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "ai.nodemode.formrec"
    compileSdk = 35

    defaultConfig {
        // The companion keeps its Kotlin package but has its own id: FormREC for Android (../../android) is ai.nodemode.formrec.
        applicationId = "ai.nodemode.formrec.companion"
        // Android 10: the foreground service rules for MediaProjection (a service of type mediaProjection) start here.
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "0.5.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true }
    testOptions {
        unitTests {
            // Robolectric reads the merged manifest and resources.
            isIncludeAndroidResources = true
            all {
                it.maxHeapSize = "768m"
                // The JDK's HttpURLConnection drops the Origin header unless told otherwise; Android's (OkHttp) sends it.
                // The server refuses a POST without its own Origin, so the JVM tests need it sent.
                it.jvmArgs("-Dsun.net.http.allowRestrictedHeaders=true")
            }
        }
    }
    sourceSets["main"].java.srcDir("src/main/kotlin")
    sourceSets["test"].java.srcDir("src/test/kotlin")
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime)
    implementation(libs.androidx.lifecycle.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.work.runtime)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.play.services.code.scanner)
    testImplementation(libs.junit)
    // Robolectric gives the JVM a real Context, notifications and file system; android-json is org.json for plain JVM tests.
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.androidx.work.testing)
    testImplementation(libs.android.json)
}
