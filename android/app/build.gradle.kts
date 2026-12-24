plugins {
    id("com.android.application")
}

val lensliteUrl = (providers.gradleProperty("lensliteUrl").orNull
    ?: "https://lenslite.kensservices.workers.dev/").trim()

android {
    namespace = "dev.lenslite.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.lenslite.app"
        minSdk = 28
        targetSdk = 35
        versionCode = 1
        versionName = "2.1.0"
        buildConfigField(
            "String",
            "LENSLITE_URL",
            "\"" + lensliteUrl.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
        )
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

configurations.all {
    resolutionStrategy {
        force(
            "androidx.annotation:annotation:1.8.1",
            "androidx.core:core:1.13.1",
            "androidx.lifecycle:lifecycle-runtime:2.7.0",
            "androidx.lifecycle:lifecycle-common:2.7.0",
            "androidx.lifecycle:lifecycle-process:2.7.0",
            "androidx.lifecycle:lifecycle-viewmodel:2.7.0",
            "androidx.lifecycle:lifecycle-viewmodel-savedstate:2.7.0",
            "androidx.lifecycle:lifecycle-livedata:2.7.0",
            "androidx.lifecycle:lifecycle-livedata-core:2.7.0",
            "androidx.arch.core:core-runtime:2.2.0",
            "androidx.tracing:tracing:1.3.0",
            "org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.1",
            "org.jetbrains.kotlinx:kotlinx-coroutines-core:1.7.1"
        )
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity:1.8.1")
    implementation("androidx.fragment:fragment:1.7.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.core:core:1.13.1")
}
