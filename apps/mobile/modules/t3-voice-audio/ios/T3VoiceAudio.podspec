Pod::Spec.new do |s|
  s.name           = 'T3VoiceAudio'
  s.version        = '1.0.0'
  s.summary        = 'Microphone, speech playback and headset buttons for fwai voice mode.'
  s.description    = 'One always-running AVAudioEngine for the voice tab, ported from VoicePilot.'
  s.author         = 'fwai'
  s.homepage       = 'https://github.com/dobig/fwai_code'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
