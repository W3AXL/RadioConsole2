// audio-pipeline.ts
// Bridges the protobuf AudioFrame stream (see radio_console.proto) to the existing Web Audio graph

import { AudioFrame, AudioCodec, AudioSource } from "../generated/RC2Proto";

const OPUS_FRAME_SAMPLES = 960;         // 20ms @ 48kHz, must match the radio daemon's encoder config
const OPUS_FRAME_DURATION_MS = 20;      // matches the frame sample count above
const MAX_BUFFER_SECONDS = 0.5;         // hard ceiling before the playback ringbuffer starts dropping old audio
const TARGET_BUFFER_SECONDS = 0.15;     // Desired decoder buffer length, beyond this we try to start mitigating the delay
const FORCE_TRIM_BUFFER_SECONDS = 0.35; // Buffer length above which we discard buffered audio straight down to the target, even if it isn't silent
const MAX_DECODE_QUEUE_DEPTH = 50;      // Limit the decoder queue so we don't slowly drift more and more over time

/** Snapshot of the playback ring buffer's live statistics, as reported by PlaybackProcessor.js */
interface RingStats {
    depthMs: number;            // current buffered audio (NaN until the first report arrives)
    underruns: number;          // cumulative underrun events
    trimmedQuietMs: number;     // cumulative audio skipped by silence fast-forwarding
    trimmedForcedMs: number;    // cumulative audio discarded by the forced fallback
    forcedEvents: number;       // cumulative forced-fallback discards
    overflowDroppedMs: number;  // cumulative audio evicted by hitting the hard cap
}

// ---------------------------------------------------------------
//
//  RX audio path (daemon -> console)
//
// ---------------------------------------------------------------

export class RadioAudioReceiver {
    readonly node: AudioWorkletNode;
    private decoder: AudioDecoder | null = null;
    private lastSequence: number | null = null;

    // Current audio pipeline latency stats
    private ring: RingStats = {
        depthMs: NaN,
        underruns: 0,
        trimmedQuietMs: 0,
        trimmedForcedMs: 0,
        forcedEvents: 0,
        overflowDroppedMs: 0
    };

    // Storage for the last ring report
    private lastRingReport: RingStats = { ...this.ring };

    // Additional counters for latency between console & daemon
    private transportBaselineMs = Infinity;
    private transportWindowMinMs = Infinity;
    private transportWindowPeakMs = -Infinity;
    private lastArrivalMs = NaN;
    private maxArrivalGapMs = 0;

    /**
     * Create a new instance of a RadioAudioReceiver, which handles RX audio from a radio daemon
     * @param ctx the Web Audio context
     * @param radioName the name of the radio
     * @param codec the codec being used (always OPUS for now)
     * @param sampleRateHz the samplerate for RX audio
     * @param channels the number of audio channels (should always be 1)
     */
    constructor(private ctx: AudioContext, private radioName: string, codec: AudioCodec, private sampleRateHz: number, private channels: number) {
        // Create a new audio node for connecting to the rest of the console chain
        this.node = new AudioWorkletNode(ctx, "playback-processor", {
            outputChannelCount: [channels],
            processorOptions: { 
                channels,
                maxBufferSeconds: MAX_BUFFER_SECONDS,
                targetBufferSeconds: TARGET_BUFFER_SECONDS,
                forceTrimBufferSeconds: FORCE_TRIM_BUFFER_SECONDS
            },
        });

        // Handle messages from the worklet
        this.node.port.onmessage = (e) => {
            const msg = e.data;
            // Underrun alert
            if (msg.type === "underrun") {
                console.warn(`[${radioName}]: audio playback underrun`);
            }
            else if (msg.type === "recovered") {
                console.debug(`[${radioName}] audio playback recovered`);
            }
            // Latency stats
            else if (msg.type === "stats") {
                const msPerSample = 1000 / msg.sampleRate;
                // Store
                this.ring = {
                    depthMs: msg.available * msPerSample,
                    underruns: msg.underruns,
                    trimmedQuietMs: msg.trimmedQuiet * msPerSample,
                    trimmedForcedMs: msg.trimmedForced * msPerSample,
                    forcedEvents: msg.forcedEvents,
                    overflowDroppedMs: msg.overflowDropped * msPerSample
                };
            }
            // Fallback
            else {
                console.warn(`[${radioName}]: got unknown message from PlaybackProcessor: ${msg.type}`)
            }
        };

        // Right now we only handle OPUS, but could handle others in the future
        if (codec === AudioCodec.OPUS) {
            // Crete an OPUS decoder
            this.decoder = new AudioDecoder({
                output: (audioData) => this._onDecoded(audioData),
                error: (err) => console.error(`[${radioName}]: AudioDecoder error`, err),
            });
            this.decoder.configure({ codec: "opus", sampleRate: sampleRateHz, numberOfChannels: channels });
        }
        // Future codecs could go here
    }

    /**
     * Estimates how much audio is currently "in flight" between the incoming frames and outgoing speaker audio
     */
    getEstimatedAudioBufferMs(): number {
        const queueFrameMs = (this.decoder?.decodeQueueSize ?? 0) * OPUS_FRAME_DURATION_MS;
        const ringBufferMs = Number.isFinite(this.ring.depthMs) ? this.ring.depthMs : TARGET_BUFFER_SECONDS * 1000;
        return queueFrameMs + ringBufferMs;
    }

    /**
     * Record the arrival of an audio evenlope from the daemon
     * 
     * We use this to measure connection latency by detecting increasing/decreasing drift
     * between the daemon's clock and our own
     * 
     * @param daemonTimestampUs the envelope's timestamp
     */
    recordEnvelopeArrival(daemonTimestampUs: bigint): void {
        // Record wall clock time in ms
        const dateNowMs = Date.now();
        // Calculate the raw time difference between the two clocks
        const rawMs = dateNowMs - Number(daemonTimestampUs) / 1000;
        // Store the new difference if it's bigger than the last one
        if (rawMs < this.transportBaselineMs) this.transportBaselineMs = rawMs;
        if (rawMs < this.transportWindowMinMs) this.transportWindowMinMs = rawMs;
        if (rawMs > this.transportWindowPeakMs) this.transportWindowPeakMs = rawMs;
        // Get the console's raw timestamp for arrival calculations
        const nowMs = performance.now();
        // Track the gap between frames
        if (Number.isFinite(this.lastArrivalMs)) {
            this.maxArrivalGapMs = Math.max(this.maxArrivalGapMs, nowMs - this.lastArrivalMs);
        }
        this.lastArrivalMs = nowMs;
    }

    /**
     * Returns a one-line string of the curent audio latency status between console and daemon
     */
    getLatencyReport(): string {
        // Inline formatting functions to format ms and seconds
        const ms = (v: number) => (Number.isFinite(v) ? `${Math.round(v)} ms` : "n/a");
        const sec = (v: number) => `${(v / 1000).toFixed(1)} s`;
 
        const decodeMs = (this.decoder?.decodeQueueSize ?? 0) * OPUS_FRAME_DURATION_MS;
        const ctx = this.ctx as AudioContext & { outputLatency?: number };
        const outputMs = ((ctx.outputLatency ?? 0) + (ctx.baseLatency ?? 0)) * 1000;
 
        const haveTransport = Number.isFinite(this.transportWindowMinMs) && Number.isFinite(this.transportBaselineMs);
        const transportMs = haveTransport ? Math.max(0, this.transportWindowMinMs - this.transportBaselineMs) : NaN;
        const transportPeakMs = haveTransport ? Math.max(0, this.transportWindowPeakMs - this.transportBaselineMs) : NaN;
 
        const r = this.ring;
        const p = this.lastRingReport;
        const total = (Number.isFinite(r.depthMs) ? r.depthMs : 0) + decodeMs + outputMs + (Number.isFinite(transportMs) ? transportMs : 0);
 
        // Prepare the line
        const line =
            `RX latency (console side): ring ${ms(r.depthMs)} ` +
            `[this window: quiet-trimmed ${sec(r.trimmedQuietMs - p.trimmedQuietMs)}, ` +
            `forced-trimmed ${sec(r.trimmedForcedMs - p.trimmedForcedMs)} (${r.forcedEvents - p.forcedEvents}x), ` +
            `cap-dropped ${sec(r.overflowDroppedMs - p.overflowDroppedMs)}, ` +
            `underruns ${r.underruns - p.underruns}], ` +
            `decode ${ms(decodeMs)}, ` +
            `transport +${ms(transportMs)} (peak +${ms(transportPeakMs)}), ` +
            `worst gap ${ms(this.maxArrivalGapMs)}, ` +
            `output ${ms(outputMs)} => ~${ms(total)}`;
 
        // Reset our transport tracking stats
        this.lastRingReport = { ...r };
        this.transportWindowMinMs = Infinity;
        this.transportWindowPeakMs = -Infinity;
        this.maxArrivalGapMs = 0;

        // Return the string
        return line;
    }

    /**
     * Feed a frame of audio from the daemon into the decoder and RX ring buffer
     * @param frame the audio frame received from the daemon
     */
    handleFrame(frame: AudioFrame): void {
        // Check if we're still open, if not do nothing
        if (!this.decoder || this.decoder.state === "closed") {
            return;
        }

        // Fill any sequence gaps
        this._checkSequenceAndFillGaps(frame.sequence);

        switch (frame.codec) {
            case AudioCodec.OPUS: {
                // Check current queue size, don't let it exceed our set maximum
                if (this.decoder!.decodeQueueSize > MAX_DECODE_QUEUE_DEPTH) {
                    console.warn(`[${this.radioName}]: decoder backlog hit max (${this.decoder!.decodeQueueSize}), dropping audio frames`);
                    break;
                }
                // Create a new chunk to decode
                const chunk = new EncodedAudioChunk({
                    type: "key", // Opus packets don't reference each other the way video keyframes/deltas do
                    timestamp: frame.sequence * OPUS_FRAME_DURATION_MS * 1000,
                    data: frame.data,
                });
                this.decoder!.decode(chunk);
                break;
            }
            case AudioCodec.PCM_S16LE:
                this._pushRawSamples([pcmS16leToFloat32(frame.data)]);
                break;
            case AudioCodec.ULAW:
                this._pushRawSamples([ulawToFloat32(frame.data)]);
                break;
            default:
                console.warn(`[${this.radioName}]: unsupported audio codec ${AudioCodec[frame.codec]}`);
        }
    }

    /**
     * Check the current audio frame sequence and fill gaps with silence if we missed any frames
     * @param seq the latest sequence number received from the daemon
     */
    private _checkSequenceAndFillGaps(seq: number): void {
        if (this.lastSequence !== null) {
            // We use >>> 0 to ensure the number always stays positive and valid
            const expected = (this.lastSequence + 1) >>> 0;
            if (seq !== expected) {
                // Count the number of missed frames (and clamp to a positive number with the same trick)
                const missing = (seq - expected) >>> 0;
                // If we missed an unrealistic amount of frames, the daemon likely restarted its sequence
                if (missing > 10_000) {
                    console.warn(`[${this.radioName}]: audio sequence restarted`);
                } else {
                    // Throw a warning
                    console.warn(
                        `[${this.radioName}]: dropped ${missing} audio frame(s) (seq ${expected}..${seq - 1})`
                    );
                    // Fill the gap with silence sized to the missing frames
                    // TODO: In the future, we could use OPUS packet-loss concealment techniques
                    this._pushRawSamples([new Float32Array(missing * OPUS_FRAME_SAMPLES)]);
                }
            }
        }
        this.lastSequence = seq;
    }

    /**
     * Called when audio samples are decoded from the OPUS decoder
     * @param audioData the audio data decoded from the decoder
     */
    private _onDecoded(audioData: AudioData): void {
        // Float array for holding the samples inside the AudioData object
        const channelData: Float32Array[] = [];
        // Copy the data to the new float array
        for (let ch = 0; ch < audioData.numberOfChannels; ch++) {
            const buf = new Float32Array(audioData.numberOfFrames);
            audioData.copyTo(buf, { planeIndex: ch });
            channelData.push(buf);
        }
        // Close out the data
        audioData.close();
        // Push the samples to the node
        this._pushRawSamples(channelData);
    }

    /**
     * Push raw float samples to the RX audio buffer
     * @param channelData the array of float samples to push
     */
    private _pushRawSamples(channelData: Float32Array[]): void {
        this.node.port.postMessage(
            { type: "push", channelData },
            channelData.map((c) => c.buffer)
        );
    }

    /**
     * Called on a radio error, sends a reset to the audio node
     */
    reset(): void {
        this.lastSequence = null;
        this.node.port.postMessage({ type: "reset" });
    }

    /**
     * Called when the radio disconnects, closes the audio node
     */
    close(): void {
        if (this.decoder && this.decoder.state !== "closed") {
            this.decoder.close();
        }
        this.node.disconnect();
    }
}

/**
 * Helper function to convert signed PCM16 little-endian samples to Float32
 * @param data the 8-bit PCM data array, where every 2 bytes represent a signed little-endian PCM16 sample
 * @returns a float32 array of converted samples
 */
function pcmS16leToFloat32(data: Uint8Array): Float32Array {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const out = new Float32Array(data.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
}

/**
 * Convert u-Law samples to float samples
 * @param data the u-law encoded samples
 * @returns a float32 array of converted samples
 */
function ulawToFloat32(data: Uint8Array): Float32Array {
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) {
        let byte = ~data[i] & 0xff;
        const sign = byte & 0x80;
        const exponent = (byte >> 4) & 0x07;
        const mantissa = byte & 0x0f;
        let sample = ((mantissa << 3) + 0x84) << exponent;
        sample -= 0x84;
        out[i] = (sign ? -sample : sample) / 32768;
    }
    return out;
}

// ---------------------------------------------------------------
//
//  Capture path (console -> daemon)
//
// ---------------------------------------------------------------

/**
 * An interface representing an audio destination for sending audio frames to
 */
export interface AudioFrameSink {
    sendAudioFrame(frame: AudioFrame): void;
}

/**
 * Class responsible for distributing out mic audio to the various connected radio daemons
 */
export class MicCaptureManager {
    // The audio node for capturing mic audio
    private node: AudioWorkletNode | null = null;
    // The audio encoder for encoding audio before sending to radio daemons
    private encoder: AudioEncoder | null = null;
    // The outgoing audio frame sequence number
    private sequence = 0;
    // The list of audio endpoints to send outgoing mic audio to
    private targets = new Map<string, AudioFrameSink>(); // radioId -> connection
    // List of audio sequence counters for each target
    private sequences = new Map<string, number>();

    /**
     * Instantiate a new mic capture manager to manage outgoing mic audio
     * @param ctx the Web Audio context
     * @param micSourceNode the audio node providing mic audio to the radios
     */
    constructor(private ctx: AudioContext, private micSourceNode: AudioNode) { }

    /**
     * Ensure that the audio processes and encoders are set up and running
     */
    private _ensureStarted(): void {
        // If the audio node is already created, return
        if (this.node) return;

        // Create a new audio node to connect the incoming mic audio to
        this.node = new AudioWorkletNode(this.ctx, "capture-processor", {
            processorOptions: { frameSize: OPUS_FRAME_SAMPLES },
        });
        this.micSourceNode.connect(this.node);

        // Create a new audio encoder and set up its encoded data and error callbacks
        this.encoder = new AudioEncoder({
            output: (chunk) => this._onEncoded(chunk),
            error: (err) => console.error("MicCaptureManager: AudioEncoder error", err),
        });
        // Configure for OPUS
        // TODO: if we support other codecs in the future, we'll have to handle that here
        this.encoder.configure({
            codec: "opus",
            sampleRate: this.ctx.sampleRate,
            numberOfChannels: 1,
            bitrate: 24000, // fine for voice; tune down further if bandwidth is a concern
        });
        // Handle incoming audio frames
        this.node.port.onmessage = (e) => {
            if (e.data.type === "frame") this._encodeFrame(e.data.samples as Float32Array);
        };
    }

    /**
     * Encode an incoming mic audio frame
     * @param samples the incoming float32 audio samples
     */
    private _encodeFrame(samples: Float32Array): void {
        // Create a new audio data object
        const audioData = new AudioData({
            format: "f32-planar",
            sampleRate: this.ctx.sampleRate,
            numberOfChannels: 1,
            numberOfFrames: samples.length,
            timestamp: (this.sequence * OPUS_FRAME_SAMPLES * 1_000_000) / this.ctx.sampleRate,
            data: new Float32Array(samples),    // we have to convert the shared buffer to a standard buffer here
        });
        // Encode the audio data
        this.encoder!.encode(audioData);
        // Close the audio data frame
        audioData.close();
    }

    /**
     * Callback fired when new encoded audio samples are ready
     * @param chunk the encoded audio chunk
     */
    private _onEncoded(chunk: EncodedAudioChunk): void {
        // Convert the chunk to a raw byte array
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);

        // Create a new audio frame from the encoded data for each radio
        for (const [radioId, sink] of this.targets.entries()) {
            // Per-target sequence
            const seq = this.sequences.get(radioId) ?? 0;
            this.sequences.set(radioId, (seq + 1) >>> 0);
            // Create the audio frame
            const frame: AudioFrame = {
                source: AudioSource.MIC,
                codec: AudioCodec.OPUS,
                sequence: seq,
                sampleRateHz: this.ctx.sampleRate,
                channels: 1,
                data,
            };
            sink.sendAudioFrame(frame);
        }
    }

    /**
     * Add a new daemon endpoint to this mic handler
     * @param radioId the unique ID identifying the radio
     * @param sink the audio sink for this radio
     */
    addTarget(radioId: string, sink: AudioFrameSink): void {
        this._ensureStarted();
        this.targets.set(radioId, sink);
    }

    /**
     * Remove a radio from the list of targets
     * @param radioId the unique ID identifying the radio
     */
    removeTarget(radioId: string): void {
        this.targets.delete(radioId);
        // if we have no more targets, teardown the audio processes and nodes
        if (this.targets.size === 0) this._teardown();
    }

    /**
     * Teardown the audio encoder and node
     */
    private _teardown(): void {
        // Ensure we disconnect the connection on teardown
        if (this.node) {
            this.node.port.onmessage = null;
            this.micSourceNode.disconnect(this.node);
            this.node.disconnect();
        }
        this.encoder?.close();
        this.encoder = null;
        this.node = null;
    }
}