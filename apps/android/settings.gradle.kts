// FormRec for Android: records the screen with MediaProjection and sends it to the paired FormRec over the local network.
// Build with the wrapper in this folder: ./gradlew :app:assembleDebug (apps/android/README.md).

pluginManagement {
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

rootProject.name = "FormRec"
include(":app")
