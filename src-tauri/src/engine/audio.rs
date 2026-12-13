use super::probe::Probe;
use super::OutputFormat;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub(crate) const SUPPORTED_BITRATES: &[u32] = &[32, 48, 64, 96, 128, 192, 256, 320];
const HIGH_QUALITY_EXTENSIONS: &[&str] = &["ape", "flac", "wav", "ogg"];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AudioSettingMode {
    #[default]
    Adaptive,
    Manual,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChannelMode {
    Mono,
    #[default]
    Stereo,
}

impl ChannelMode {
    pub(crate) fn count(self) -> u32 {
        match self {
            Self::Mono => 1,
            Self::Stereo => 2,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum QualityGoal {
    SmallerFiles,
    #[default]
    Balanced,
    HigherQuality,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LossyProtection {
    #[default]
    CapToSource,
    AllowTarget,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HighQualityMode {
    #[default]
    FullProfile,
    ConservativeSpeech,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdaptivePolicy {
    #[serde(default)]
    pub quality_goal: QualityGoal,
    #[serde(default)]
    pub missing_metadata_fallback: ChannelMode,
    #[serde(default)]
    pub lossy_source_protection: LossyProtection,
    #[serde(default)]
    pub max_bitrate: Option<u32>,
    #[serde(default)]
    pub max_sample_rate: Option<u32>,
    #[serde(default)]
    pub high_quality_source_handling: HighQualityMode,
}

impl Default for AdaptivePolicy {
    fn default() -> Self {
        Self {
            quality_goal: QualityGoal::Balanced,
            missing_metadata_fallback: ChannelMode::Stereo,
            lossy_source_protection: LossyProtection::CapToSource,
            max_bitrate: None,
            max_sample_rate: None,
            high_quality_source_handling: HighQualityMode::FullProfile,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualSettings {
    #[serde(default = "default_mono")]
    pub channel_mode: ChannelMode,
    #[serde(default = "default_bitrate")]
    pub bitrate: u32,
    #[serde(default = "default_sample_rate")]
    pub sample_rate: u32,
}

fn default_mono() -> ChannelMode {
    ChannelMode::Mono
}

fn default_bitrate() -> u32 {
    64
}

fn default_sample_rate() -> u32 {
    22_050
}

impl Default for ManualSettings {
    fn default() -> Self {
        Self {
            channel_mode: ChannelMode::Mono,
            bitrate: 64,
            sample_rate: 22_050,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioProfile {
    #[serde(default)]
    pub mode: AudioSettingMode,
    #[serde(default)]
    pub adaptive: AdaptivePolicy,
    #[serde(default)]
    pub manual: ManualSettings,
    #[serde(default)]
    pub fast_mode: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedAudioSettings {
    pub channels: u32,
    pub bitrate: u32,
    pub sample_rate: u32,
    pub fast_mode: bool,
}

impl ResolvedAudioSettings {
    pub(crate) fn bytes_per_frame(self) -> u64 {
        u64::from(self.channels) * 2
    }

    pub(crate) fn estimated_output_bytes(self, seconds: f64) -> u64 {
        let output_bytes_per_second = u64::from(self.bitrate) * 1_000 / 8;
        (seconds * output_bytes_per_second as f64).ceil() as u64
    }
}

pub(crate) fn profile_from_legacy_quality(quality: &str, fast_mode: bool) -> Result<AudioProfile, String> {
    let mut profile = AudioProfile {
        fast_mode,
        ..AudioProfile::default()
    };
    match quality {
        "Adaptive · Balanced" | "" => {
            profile.mode = AudioSettingMode::Adaptive;
            profile.adaptive.quality_goal = QualityGoal::Balanced;
        }
        "Adaptive · High" => {
            profile.mode = AudioSettingMode::Adaptive;
            profile.adaptive.quality_goal = QualityGoal::HigherQuality;
        }
        "Adaptive · Smaller" => {
            profile.mode = AudioSettingMode::Adaptive;
            profile.adaptive.quality_goal = QualityGoal::SmallerFiles;
        }
        "Mono · 64 kbps" => {
            profile.mode = AudioSettingMode::Manual;
            profile.manual = ManualSettings {
                channel_mode: ChannelMode::Mono,
                bitrate: 64,
                sample_rate: 22_050,
            };
        }
        "Stereo · 96 kbps" => {
            profile.mode = AudioSettingMode::Manual;
            profile.manual = ManualSettings {
                channel_mode: ChannelMode::Stereo,
                bitrate: 96,
                sample_rate: 44_100,
            };
        }
        _ => return Err(format!("Unknown quality setting: {quality}")),
    }
    Ok(profile)
}

pub(crate) fn resolve(
    profile: Option<&AudioProfile>,
    legacy_quality: &str,
    legacy_fast_mode: bool,
    inputs: &[PathBuf],
    sources: &[Probe],
) -> Result<ResolvedAudioSettings, String> {
    let owned;
    let profile = match profile {
        Some(explicit) => explicit,
        None => {
            owned = profile_from_legacy_quality(legacy_quality, legacy_fast_mode)?;
            &owned
        }
    };
    let fast_mode = profile.fast_mode || legacy_fast_mode;

    if profile.mode == AudioSettingMode::Manual {
        let bitrate = profile.manual.bitrate.clamp(32, 320);
        let sample_rate = profile.manual.sample_rate.clamp(8_000, 96_000);
        return Ok(ResolvedAudioSettings {
            channels: profile.manual.channel_mode.count(),
            bitrate,
            sample_rate,
            fast_mode,
        });
    }

    let (channel_mode, mut bitrate, mut sample_rate) =
        resolve_adaptive_ceilings(&profile.adaptive, inputs, sources);

    if profile.adaptive.lossy_source_protection == LossyProtection::CapToSource {
        bitrate = apply_lossy_source_bitrate_cap(inputs, sources, bitrate);
    }

    if let Some(max_bitrate) = profile.adaptive.max_bitrate {
        bitrate = supported_bitrate_at_or_below(bitrate.min(max_bitrate));
    }

    if let Some(min_source_rate) = sources.iter().filter_map(Probe::sample_rate_hz).min() {
        sample_rate = sample_rate.min(min_source_rate);
    }

    Ok(ResolvedAudioSettings {
        channels: channel_mode.count(),
        bitrate,
        sample_rate,
        fast_mode,
    })
}

/// True when Adaptive mode would not improve the audio and all inputs can be
/// losslessly remuxed/concatenated into the requested output format.
pub(crate) fn should_keep_source_audio(
    profile: &AudioProfile,
    format: OutputFormat,
    inputs: &[PathBuf],
    sources: &[Probe],
) -> bool {
    if profile.mode != AudioSettingMode::Adaptive
        || profile.adaptive.lossy_source_protection != LossyProtection::CapToSource
        || inputs.is_empty()
        || inputs.len() != sources.len()
    {
        return false;
    }

    let (channel_mode, max_bitrate, max_sample_rate) =
        resolve_adaptive_ceilings(&profile.adaptive, inputs, sources);
    let expected_channels = channel_mode.count();

    match format {
        OutputFormat::M4b | OutputFormat::M4a => can_keep_aac_for_m4b(
            inputs,
            sources,
            expected_channels,
            max_bitrate,
            max_sample_rate,
        ),
        OutputFormat::Mp3 => can_keep_mp3_for_mp3(
            inputs,
            sources,
            expected_channels,
            max_bitrate,
            max_sample_rate,
        ),
    }
}

fn can_keep_aac_for_m4b(
    inputs: &[PathBuf],
    sources: &[Probe],
    expected_channels: u32,
    max_bitrate: u32,
    max_sample_rate: u32,
) -> bool {
    let mut shared_sample_rate: Option<u32> = None;
    let mut shared_profile: Option<&str> = None;
    let mut shared_layout: Option<&str> = None;

    for (path, probe) in inputs.iter().zip(sources) {
        if !extension_in(path, &["m4b", "m4a", "mp4"]) || !probe.is_aac() {
            return false;
        }
        let (Some(channels), Some(sample_rate), Some(bitrate_kbps)) = (
            probe.channel_count(),
            probe.sample_rate_hz(),
            probe.effective_bitrate_kbps(),
        ) else {
            return false;
        };
        if channels != expected_channels
            || sample_rate > max_sample_rate
            || bitrate_kbps > f64::from(max_bitrate)
        {
            return false;
        }
        if let Some(prev) = shared_sample_rate {
            if prev != sample_rate {
                return false;
            }
        } else {
            shared_sample_rate = Some(sample_rate);
        }
        if let Some(profile) = probe.audio.profile.as_deref() {
            if let Some(prev) = shared_profile {
                if !prev.eq_ignore_ascii_case(profile) {
                    return false;
                }
            } else {
                shared_profile = Some(profile);
            }
        }
        if let Some(layout) = probe.audio.channel_layout.as_deref() {
            if let Some(prev) = shared_layout {
                if !prev.eq_ignore_ascii_case(layout) {
                    return false;
                }
            } else {
                shared_layout = Some(layout);
            }
        }
    }
    true
}

fn can_keep_mp3_for_mp3(
    inputs: &[PathBuf],
    sources: &[Probe],
    expected_channels: u32,
    max_bitrate: u32,
    max_sample_rate: u32,
) -> bool {
    let mut shared_sample_rate: Option<u32> = None;
    let mut shared_layout: Option<&str> = None;
    let mut shared_stream_bps: Option<Option<&str>> = None;

    for (path, probe) in inputs.iter().zip(sources) {
        if !extension_in(path, &["mp3"]) || !probe.is_mp3() {
            return false;
        }
        let (Some(channels), Some(sample_rate), Some(bitrate_kbps)) = (
            probe.channel_count(),
            probe.sample_rate_hz(),
            probe.effective_bitrate_kbps(),
        ) else {
            return false;
        };
        if channels != expected_channels
            || sample_rate > max_sample_rate
            || bitrate_kbps > f64::from(max_bitrate)
        {
            return false;
        }
        if let Some(prev) = shared_sample_rate {
            if prev != sample_rate {
                return false;
            }
        } else {
            shared_sample_rate = Some(sample_rate);
        }
        if let Some(layout) = probe.audio.channel_layout.as_deref() {
            if let Some(prev) = shared_layout {
                if !prev.eq_ignore_ascii_case(layout) {
                    return false;
                }
            } else {
                shared_layout = Some(layout);
            }
        }
        // Multi-file MP3 stream copy requires matching stream bitrate mode (avoid mixing VBR/CBR).
        if inputs.len() > 1 {
            let current_bps = probe.audio.bit_rate.as_deref();
            if current_bps.is_none() {
                return false;
            }
            if let Some(prev) = shared_stream_bps {
                if prev != current_bps {
                    return false;
                }
            } else {
                shared_stream_bps = Some(current_bps);
            }
        }
    }
    true
}

fn resolve_adaptive_channel_mode(policy: &AdaptivePolicy, sources: &[Probe]) -> ChannelMode {
    let known: Vec<u32> = sources.iter().filter_map(Probe::channel_count).collect();
    let has_unknown = !sources.is_empty() && known.len() != sources.len();
    let has_stereo = known.iter().any(|&count| count > 1);
    let has_mono = known.iter().any(|&count| count == 1);

    if has_stereo {
        return ChannelMode::Stereo;
    }
    if has_mono && !has_unknown {
        return ChannelMode::Mono;
    }
    policy.missing_metadata_fallback
}

fn goal_target(goal: QualityGoal, channel_mode: ChannelMode) -> (u32, u32) {
    match (goal, channel_mode) {
        (QualityGoal::SmallerFiles, ChannelMode::Mono) => (48, 22_050),
        (QualityGoal::SmallerFiles, ChannelMode::Stereo) => (64, 32_000),
        (QualityGoal::Balanced, ChannelMode::Mono) => (64, 22_050),
        (QualityGoal::Balanced, ChannelMode::Stereo) => (96, 44_100),
        (QualityGoal::HigherQuality, ChannelMode::Mono) => (96, 32_000),
        (QualityGoal::HigherQuality, ChannelMode::Stereo) => (128, 44_100),
    }
}

fn resolve_adaptive_ceilings(
    policy: &AdaptivePolicy,
    inputs: &[PathBuf],
    sources: &[Probe],
) -> (ChannelMode, u32, u32) {
    let channel_mode = resolve_adaptive_channel_mode(policy, sources);
    let (mut bitrate, mut sample_rate) = goal_target(policy.quality_goal, channel_mode);

    if policy.high_quality_source_handling == HighQualityMode::ConservativeSpeech
        && is_high_quality_source(inputs)
    {
        (bitrate, sample_rate) = goal_target(QualityGoal::Balanced, channel_mode);
    }

    if let Some(max_bitrate) = policy.max_bitrate {
        bitrate = bitrate.min(max_bitrate);
    }
    if let Some(max_sample_rate) = policy.max_sample_rate {
        sample_rate = sample_rate.min(max_sample_rate);
    }

    (channel_mode, bitrate, sample_rate)
}

fn is_high_quality_source(inputs: &[PathBuf]) -> bool {
    inputs
        .iter()
        .any(|path| extension_in(path, HIGH_QUALITY_EXTENSIONS))
}

fn extension_in(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| allowed.iter().any(|item| ext.eq_ignore_ascii_case(item)))
}

fn apply_lossy_source_bitrate_cap(
    inputs: &[PathBuf],
    sources: &[Probe],
    target_bitrate: u32,
) -> u32 {
    let highest_lossy = inputs
        .iter()
        .zip(sources)
        .filter(|(path, _)| !extension_in(path, HIGH_QUALITY_EXTENSIONS))
        .filter_map(|(_, probe)| probe.effective_bitrate_kbps())
        .fold(None::<f64>, |acc, value| {
            Some(acc.map_or(value, |current| current.max(value)))
        });

    let Some(ceiling) = highest_lossy else {
        return target_bitrate;
    };
    if ceiling >= f64::from(target_bitrate) {
        return target_bitrate;
    }
    snap_bitrate_near(ceiling, target_bitrate)
}

fn snap_bitrate_near(value: f64, allowed_max: u32) -> u32 {
    let lower = SUPPORTED_BITRATES
        .iter()
        .rev()
        .copied()
        .find(|&step| f64::from(step) <= value);
    let upper = SUPPORTED_BITRATES
        .iter()
        .copied()
        .find(|&step| f64::from(step) > value && step <= allowed_max);

    let Some(lower) = lower else {
        return SUPPORTED_BITRATES
            .iter()
            .copied()
            .find(|&step| step <= allowed_max)
            .unwrap_or(32);
    };

    if let Some(upper) = upper {
        if (value - f64::from(lower)) > (f64::from(upper) - value) {
            return upper;
        }
    }

    if lower <= allowed_max {
        lower
    } else {
        supported_bitrate_at_or_below(allowed_max)
    }
}

fn supported_bitrate_at_or_below(target: u32) -> u32 {
    SUPPORTED_BITRATES
        .iter()
        .rev()
        .copied()
        .find(|&step| step <= target)
        .unwrap_or(32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::probe::{Disposition, MediaFormat, MediaStream};

    fn probe(codec: &str, channels: Option<u32>, sample_rate: Option<u32>, kbps: Option<u32>) -> Probe {
        Probe {
            audio: MediaStream {
                index: 0,
                codec_type: Some("audio".into()),
                codec_name: Some(codec.into()),
                profile: Some("LC".into()),
                codec_tag_string: Some("mp4a".into()),
                channels,
                channel_layout: channels.map(|c| if c == 1 { "mono" } else { "stereo" }.into()),
                sample_rate: sample_rate.map(|sr| sr.to_string()),
                bit_rate: kbps.map(|k| (k * 1_000).to_string()),
                duration: Some("600".into()),
                nb_read_packets: None,
                disposition: Disposition::default(),
            },
            cover: None,
            chapters: Vec::new(),
            format: MediaFormat::default(),
            file_size: 0,
        }
    }

    #[test]
    fn adaptive_caps_lossy_bitrate_and_never_upsamples() {
        let inputs = vec![PathBuf::from("book.mp3")];
        // 48 kbps stereo at 22.05 kHz -> Balanced wants 96k/44.1k, should cap to 48k/22.05k
        let sources = vec![probe("mp3", Some(2), Some(22_050), Some(47))];
        let settings = resolve(None, "Adaptive · Balanced", false, &inputs, &sources).unwrap();
        assert_eq!(settings.channels, 2);
        assert_eq!(settings.bitrate, 48); // 47 kbps snaps near 48
        assert_eq!(settings.sample_rate, 22_050);
    }

    #[test]
    fn adaptive_high_quality_conservative_speech_clamps_to_balanced() {
        let inputs = vec![PathBuf::from("master.flac")];
        let sources = vec![probe("flac", Some(2), Some(48_000), Some(800))];
        let profile = AudioProfile {
            mode: AudioSettingMode::Adaptive,
            adaptive: AdaptivePolicy {
                quality_goal: QualityGoal::HigherQuality,
                high_quality_source_handling: HighQualityMode::ConservativeSpeech,
                ..AdaptivePolicy::default()
            },
            ..AudioProfile::default()
        };
        let settings = resolve(Some(&profile), "", false, &inputs, &sources).unwrap();
        assert_eq!(settings.bitrate, 96);
        assert_eq!(settings.sample_rate, 44_100);
    }

    #[test]
    fn adaptive_respects_missing_metadata_fallback_and_ceilings() {
        let inputs = vec![PathBuf::from("unknown.mp3")];
        let sources = vec![probe("mp3", None, Some(44_100), Some(128))];
        let profile = AudioProfile {
            mode: AudioSettingMode::Adaptive,
            adaptive: AdaptivePolicy {
                quality_goal: QualityGoal::HigherQuality,
                missing_metadata_fallback: ChannelMode::Mono,
                max_bitrate: Some(64),
                max_sample_rate: Some(22_050),
                ..AdaptivePolicy::default()
            },
            ..AudioProfile::default()
        };
        let settings = resolve(Some(&profile), "", true, &inputs, &sources).unwrap();
        assert_eq!(settings.channels, 1);
        assert_eq!(settings.bitrate, 64);
        assert_eq!(settings.sample_rate, 22_050);
        assert!(settings.fast_mode);
    }

    #[test]
    fn keep_source_audio_accepts_fitting_mp4_aac_and_single_mp3() {
        let profile = AudioProfile::default();
        let mp4_in = vec![PathBuf::from("lecture.mp4")];
        let mp4_probe = vec![probe("aac", Some(1), Some(22_050), Some(64))];
        assert!(should_keep_source_audio(
            &profile,
            OutputFormat::M4b,
            &mp4_in,
            &mp4_probe
        ));

        let mp3_in = vec![PathBuf::from("chapter.mp3")];
        let mp3_probe = vec![probe("mp3", Some(2), Some(44_100), Some(96))];
        assert!(should_keep_source_audio(
            &profile,
            OutputFormat::Mp3,
            &mp3_in,
            &mp3_probe
        ));

        // Exceeds balanced stereo ceiling (96 kbps) -> must re-encode
        let high_mp3 = vec![probe("mp3", Some(2), Some(44_100), Some(192))];
        assert!(!should_keep_source_audio(
            &profile,
            OutputFormat::Mp3,
            &mp3_in,
            &high_mp3
        ));
    }
}
