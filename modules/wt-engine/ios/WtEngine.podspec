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
  s.source_files = 'WtEngine/**/*.swift', 'WtEngineCore/Sources/**/*.swift'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
