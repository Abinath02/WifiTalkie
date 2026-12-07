# Windows Android Build Recipe (`MAX_PATH` Workaround)

## Why This Is Needed

On Windows, `:app:buildCMakeDebug[arm64-v8a]` (and release CMake builds) can fail inside Ninja when creating deep codegen object directories:

```text
safeareacontext_autolinked_build/CMakeFiles/react_codegen_safeareacontext.dir/C_/dev/wt/node_modules/react-native-safe-area-context/android/build/generated/source/codegen/jni/react/renderer/components/safeareacontext
```

Even with the repo at a short path (`C:\dev\wt`), the full `.cxx` staging path + generated object path reaches roughly **268 characters**, exceeding the Windows 260-character `MAX_PATH` limit used by the bundled Ninja binary.

## Why `subst X: C:\dev\wt` Does Not Work

Mapping the repository root to a virtual drive (`subst X: C:\dev\wt`) and building from `X:\android` fails in `android/settings.gradle`: `expo-modules-autolinking` cannot locate `package.json` when the project root sits directly at a Windows drive root (`X:\`).

## How `scripts/windows/short-cmake.gradle` Fixes It

Without modifying the generated `android/` directory, [`scripts/windows/short-cmake.gradle`](../scripts/windows/short-cmake.gradle) injects two CMake settings into `com.android.application` projects:

- `externalNativeBuild.cmake.buildStagingDirectory = new File("C:/wtx")` — relocates CMake's `.cxx` staging tree to a 6-character root (`C:/wtx`)
- `defaultConfig.externalNativeBuild.cmake.arguments "-DCMAKE_OBJECT_PATH_MAX=200"` — instructs CMake to hash long object paths so Ninja stays well under 260 characters

## Exact Build Commands (Windows PowerShell)

### Option A — Pass `--init-script` directly (no global state)

```powershell
cd C:\dev\wt\android
.\gradlew.bat assembleDebug -PreactNativeArchitectures=arm64-v8a --init-script ..\scripts\windows\short-cmake.gradle --console=plain > build.log 2>&1
```

Inspect the result without flooding the terminal:

```powershell
Get-Content build.log -Tail 40
Select-String -Path build.log -Pattern "FAILED|error:"
```

### Option B — One-time global install into `%USERPROFILE%\.gradle\init.d\`

Install the init script once so Gradle automatically applies it on every Android build:

**PowerShell:**

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gradle\init.d" | Out-Null
Copy-Item "C:\dev\wt\scripts\windows\short-cmake.gradle" "$env:USERPROFILE\.gradle\init.d\short-cmake.gradle" -Force
```

**Command Prompt (`cmd.exe`):**

```cmd
mkdir "%USERPROFILE%\.gradle\init.d" 2>nul
copy /Y "C:\dev\wt\scripts\windows\short-cmake.gradle" "%USERPROFILE%\.gradle\init.d\short-cmake.gradle"
```

Once installed in `%USERPROFILE%\.gradle\init.d\short-cmake.gradle`, the standard build command works without `--init-script`:

```powershell
cd C:\dev\wt\android
.\gradlew.bat assembleDebug -PreactNativeArchitectures=arm64-v8a --console=plain > build.log 2>&1
```
