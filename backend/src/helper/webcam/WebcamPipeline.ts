import {buildEncoderArgs, VideoEncoder} from "./WebcamEncoders";

export type PipelineOptions = {
    ffmpeg: string;
    // ffmpeg input arguments for the camera (v4l2 in production).
    cameraInput: string[];
    width: number;
    height: number;
    fps: number;
    bitrateKbps: number;
    // PulseAudio source, "" = no audio
    audioSource: string;
    encoder: VideoEncoder;
    // Cloud SRT publish URL (MPEG-TS), used for H.264/H.265. "" = no cloud output.
    publishUrl: string;
    // Cloud RTSP publish URL, used for AV1 (MediaMTX cannot take AV1 in
    // MPEG-TS). "" = no cloud output.
    publishRtspUrl: string;
    // RTSP publish URL of the local MediaMTX. "" = no local output.
    localRtspUrl: string;
};

export function buildCameraInput(devicePath: string, inputFormat: string, size: string, fps: number) {
    return [
        "-f", "v4l2", "-thread_queue_size", "512",
        "-input_format", inputFormat,
        "-video_size", size,
        "-framerate", String(fps),
        "-i", devicePath,
    ];
}

function audioArgs(source: string) {
    return {
        input: source ? ["-f", "pulse", "-thread_queue_size", "512", "-i", source] : [],
        output: source
            ? ["-map", "1:a:0", "-c:a", "libopus", "-b:a", "96k", "-ac", "2", "-ar", "48000", "-af", "aresample=async=1"]
            : [],
    };
}

/** Escapes a URL for the tee muxer's slave list (split on "|", backslash escapes). */
function teeEscape(url: string) {
    return url.replace(/[\\'|]/g, (char) => `\\${char}`);
}

/** The outputs of one pipeline: the cloud relay and/or the local MediaMTX. */
export function buildOutputs(options: Pick<PipelineOptions, "encoder" | "publishUrl" | "publishRtspUrl" | "localRtspUrl">) {
    const av1 = options.encoder.codec === "av1";
    // ffmpeg's AV1 RTP packetizer is still flagged experimental.
    const rtsp = `f=rtsp:rtsp_transport=tcp${av1 ? ":strict=experimental" : ""}`;
    const slaves: string[] = [];

    const cloudUrl = av1 ? options.publishRtspUrl : options.publishUrl;
    if (cloudUrl) {
        // MPEG-TS over SRT; headers are repeated so late readers can start.
        // A failing cloud output ends the process (restart = reconnect).
        slaves.push(`[${av1 ? rtsp : "f=mpegts:mpegts_flags=+resend_headers"}]${teeEscape(cloudUrl)}`);
    }

    if (options.localRtspUrl) {
        // Local MediaMTX not running/installed must not take the cloud stream down.
        slaves.push(`[${rtsp}:onfail=ignore]${teeEscape(options.localRtspUrl)}`);
    }

    return slaves;
}

function outputArgs(options: PipelineOptions) {
    const slaves = buildOutputs(options);
    if (slaves.length === 0) throw new Error("webcam pipeline has no output");

    // One encode, fanned out by the tee muxer.
    return [
        ...(options.encoder.codec === "av1" ? ["-strict", "experimental"] : []),
        "-f", "tee", slaves.join("|"),
    ];
}

/** One ffmpeg process: camera -> encoder -> cloud SRT/RTSP + local RTSP. */
export function buildDirectCommand(options: PipelineOptions) {
    const encoder = buildEncoderArgs(options.encoder, options);
    const audio = audioArgs(options.audioSource);

    return [
        options.ffmpeg,
        "-hide_banner", "-loglevel", "warning",
        ...encoder.global,
        ...options.cameraInput,
        ...audio.input,
        "-map", "0:v:0",
        "-vf", `scale=${options.width}:${options.height},${encoder.filter}`,
        ...encoder.codec,
        ...audio.output,
        ...outputArgs(options),
    ];
}

/**
 * Two ffmpeg processes for the blur worker: camera -> raw BGR frames, and
 * raw BGR frames (stdin) -> encoder -> outputs.
 */
export function buildBlurCommands(options: PipelineOptions) {
    const encoder = buildEncoderArgs(options.encoder, options);
    const audio = audioArgs(options.audioSource);

    return {
        capture: [
            options.ffmpeg,
            "-hide_banner", "-loglevel", "warning",
            ...options.cameraInput,
            "-vf", `scale=${options.width}:${options.height}`,
            // Hand frames on as the camera delivers them. Cameras drop below
            // their nominal rate in low light; constant-rate output would
            // duplicate frames that the detector and encoder then process.
            "-fps_mode", "passthrough",
            "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
        ],
        encode: [
            options.ffmpeg,
            "-hide_banner", "-loglevel", "warning",
            ...encoder.global,
            "-use_wallclock_as_timestamps", "1",
            "-f", "rawvideo", "-pix_fmt", "bgr24",
            "-video_size", `${options.width}x${options.height}`,
            "-framerate", String(options.fps),
            "-i", "pipe:0",
            ...audio.input,
            "-map", "0:v:0",
            "-vf", encoder.filter,
            ...encoder.codec,
            ...audio.output,
            ...outputArgs(options),
        ],
    };
}
