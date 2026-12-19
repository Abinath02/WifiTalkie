require 'fileutils'

# RNNoise and its weights live once in the repository, with the Android sources. A pod can only
# use files below its own folder, so they are copied here on every `pod install` (not in git).
rnnoise = File.join(__dir__, 'Rnnoise')
android = File.join(__dir__, '..', 'android', 'src', 'main')
FileUtils.rm_rf(rnnoise)
FileUtils.mkdir_p(rnnoise)
FileUtils.cp_r(File.join(android, 'cpp', 'rnnoise', '.'), rnnoise)
FileUtils.cp(Dir[File.join(android, 'assets', 'rnnoise', '*.bin')], rnnoise)

# The web console's page, shared with the laptop hub, as android/build.gradle copies it.
web = File.join(__dir__, 'ConsoleWeb')
root = File.join(__dir__, '..', '..', '..')
FileUtils.rm_rf(web)
FileUtils.mkdir_p(File.join(web, 'vendor'))
FileUtils.cp_r(File.join(root, 'hub', 'web', '.'), web)
FileUtils.cp(File.join(root, 'node_modules', 'qrcode-generator', 'qrcode.js'), File.join(web, 'vendor'))

Pod::Spec.new do |s|
  s.name           = 'WtEngine'
  s.version        = '1.0.0'
  s.summary        = 'WifiTalkie engine: LAN voice, floor control and encrypted links'
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.author         = 'WifiTalkie'
  s.homepage       = 'https://github.com/Abinath02/WifiTalkie'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { :git => 'https://github.com/Abinath02/WifiTalkie.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # The platform-free core is also a Swift package of its own (tested without a Mac). Here its
  # sources are compiled into this pod, so the app has no second dependency manager.
  s.source_files = 'WtEngine/**/*.{swift,h,c}', 'WtEngineCore/Sources/**/*.swift',
                   'Rnnoise/include/*.h', 'Rnnoise/src/*.{h,c}'
  s.public_header_files = 'WtEngine/Audio/WtRnnoise.h'
  s.resources = 'Rnnoise/*.bin', 'ConsoleWeb'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
    # RNNoise writes #include "stdlib.h". Xcode's header map ignores case and would answer with
    # folly's Stdlib.h from another pod.
    'USE_HEADERMAP' => 'NO',
    # As in android/src/main/cpp/CMakeLists.txt.
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) USE_WEIGHTS_FILE=1 DISABLE_DEBUG_FLOAT=1 RNNOISE_BUILD=1',
    'HEADER_SEARCH_PATHS' => '$(inherited) "$(PODS_TARGET_SRCROOT)/Rnnoise/include" "$(PODS_TARGET_SRCROOT)/Rnnoise/src"'
  }
end
