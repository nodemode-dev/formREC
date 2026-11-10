// FormRec for Android: records the screen with MediaProjection and sends it to the paired FormRec over the local network.
// Not kept in the repository: the Gradle wrapper jar. Run `gradle wrapper` once in this folder (apps/mobile-api.md, 6).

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
