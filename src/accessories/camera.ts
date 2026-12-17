import { spawn, ChildProcess } from 'child_process';
import { createSocket } from 'dgram';
import {
  CameraStreamingDelegate,
  PlatformAccessory,
  PrepareStreamCallback,
  PrepareStreamRequest,
  SnapshotRequest,
  SnapshotRequestCallback,
  StreamingRequest,
  StreamRequestCallback,
} from 'homebridge';
import { PetkitBridgePlatform } from '../platform';

interface ActiveSession {
  address: string;
  videoPort: number;
  ssrc: number;
  videoSRTP: string; // base64 key+salt
  audioPort: number;
  audioSSRC: number;
  audioSRTP: string; // base64 key+salt
  process?: ChildProcess;
  audioProcess?: ChildProcess;
}

/** Reserves a free UDP port by binding to 0 and releasing it. */
function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    socket.on('error', reject);
    socket.bind(0, () => {
      const port = (socket.address() as { port: number }).port;
      socket.close(() => resolve(port));
    });
  });
}

/** Serve a cached frame instead of re-fetching, if it is younger than this. */
const SNAPSHOT_FRESH_MS = 10_000;
/** Beyond this age a cached frame is too stale to use as a fallback. */
const SNAPSHOT_STALE_MS = 5 * 60_000;
/** Kept below the Home app's own snapshot timeout so we can fall back in time. */
const SNAPSHOT_TIMEOUT_MS = 5_000;

/**
 * Native HomeKit camera for a camera-equipped PetKit device.
 * Media path: bridge (WHEP) -> go2rtc (RTSP) -> ffmpeg -> HomeKit (SRTP).
 * The RTSP stream is auto-registered on go2rtc by the platform; snapshots
 * come from go2rtc's frame endpoint (no ffmpeg involved).
 * Video is passed through (or transcoded, see cameraVcodec). When
 * cameraAudio is enabled, the device's G.711 audio is transcoded to AAC-ELD
 * or Opus for HomeKit. No HKSV.
 */
export class CameraAccessory implements CameraStreamingDelegate {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly rtspUrl: string;
  private readonly snapshotUrl: string;
  private lastFrame: Buffer | null = null;
  private lastFrameAt = 0;
  private snapshotWarned = false;
  private inFlight: Promise<Buffer> | null = null;

  constructor(
    private readonly platform: PetkitBridgePlatform,
    private readonly accessory: PlatformAccessory,
    streamName: string,
  ) {
    const { Service, Characteristic } = platform;
    const hap = platform.api.hap;
    const device = accessory.context.device;

    this.rtspUrl = `${platform.go2rtcRtspBase}/${streamName}`;
    this.snapshotUrl =
      `${platform.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(streamName)}`;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'PetKit (via petkit-bridge)')
      .setCharacteristic(Characteristic.Model, 'camera')
      .setCharacteristic(Characteristic.SerialNumber, String(device.id));

    const controller = new hap.CameraController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1920, 1080, 30],
            [1280, 720, 30],
            [1024, 576, 30],
            [640, 360, 30],
            [480, 270, 30],
            [320, 240, 15],
          ],
          codec: {
            profiles: [
              hap.H264Profile.BASELINE,
              hap.H264Profile.MAIN,
              hap.H264Profile.HIGH,
            ],
            levels: [
              hap.H264Level.LEVEL3_1,
              hap.H264Level.LEVEL3_2,
              hap.H264Level.LEVEL4_0,
            ],
          },
        },
        ...(platform.cameraAudio === 'off'
          ? {}
          : {
              audio: {
                twoWayAudio: false,
                codecs: [
                  {
                    type: platform.cameraAudio === 'opus'
                      ? hap.AudioStreamingCodecType.OPUS
                      : hap.AudioStreamingCodecType.AAC_ELD,
                    samplerate: hap.AudioStreamingSamplerate.KHZ_16,
                  },
                ],
              },
            }),
      },
    });
    accessory.configureController(controller);
  }

  /** Fetch one frame from go2rtc, coalescing concurrent requests. */
  private fetchFrame(): Promise<Buffer> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = (async () => {
      const res = await fetch(this.snapshotUrl, {
        signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`frame endpoint -> HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    })();
    return this.inFlight.finally(() => {
      this.inFlight = null;
    });
  }

  async handleSnapshotRequest(
    _request: SnapshotRequest,
    callback: SnapshotRequestCallback,
  ): Promise<void> {
    const age = Date.now() - this.lastFrameAt;

    // The Home app refreshes tiles often. A recent frame is good enough and
    // avoids waking the device's stream for every single refresh.
    if (this.lastFrame && age < SNAPSHOT_FRESH_MS) {
      callback(undefined, this.lastFrame);
      return;
    }

    try {
      const frame = await this.fetchFrame();
      this.lastFrame = frame;
      this.lastFrameAt = Date.now();
      this.snapshotWarned = false;
      callback(undefined, frame);
    } catch (err) {
      // Falling back to the previous frame keeps the tile alive while the
      // camera stream is still waking up (it can take several seconds).
      if (this.lastFrame && age < SNAPSHOT_STALE_MS) {
        this.platform.log.debug(
          '[%s] snapshot failed (%s), serving the previous frame',
          this.accessory.displayName,
          String(err),
        );
        callback(undefined, this.lastFrame);
        return;
      }
      if (!this.snapshotWarned) {
        this.snapshotWarned = true;
        this.platform.log.warn(
          '[%s] cannot fetch a snapshot from go2rtc (%s). Check that go2rtc is '
            + 'running at %s and that the camera stream is registered.',
          this.accessory.displayName,
          String(err),
          this.platform.go2rtcUrl,
        );
      }
      callback(err as Error);
    }
  }

  async prepareStream(
    request: PrepareStreamRequest,
    callback: PrepareStreamCallback,
  ): Promise<void> {
    const hap = this.platform.api.hap;
    try {
      const returnPort = await reservePort();
      const audioReturnPort = await reservePort();
      const ssrc = hap.CameraController.generateSynchronisationSource();
      const audioSSRC = hap.CameraController.generateSynchronisationSource();
      const video = request.video;
      const audio = request.audio;
      this.sessions.set(request.sessionID, {
        address: request.targetAddress,
        videoPort: video.port,
        ssrc,
        videoSRTP: Buffer.concat([video.srtp_key, video.srtp_salt]).toString('base64'),
        audioPort: audio.port,
        audioSSRC,
        audioSRTP: Buffer.concat([audio.srtp_key, audio.srtp_salt]).toString('base64'),
      });
      callback(undefined, {
        video: {
          port: returnPort,
          ssrc,
          srtp_key: video.srtp_key,
          srtp_salt: video.srtp_salt,
        },
        audio: {
          port: audioReturnPort,
          ssrc: audioSSRC,
          srtp_key: audio.srtp_key,
          srtp_salt: audio.srtp_salt,
        },
      });
    } catch (err) {
      callback(err as Error);
    }
  }

  handleStreamRequest(
    request: StreamingRequest,
    callback: StreamRequestCallback,
  ): void {
    const session = this.sessions.get(request.sessionID);
    switch (request.type) {
      case 'start': {
        if (!session) {
          callback(new Error('unknown session'));
          return;
        }
        const v = request.video;
        const vcodec = this.platform.cameraVcodec;
        const encode =
          vcodec === 'copy'
            ? ['-codec:v', 'copy']
            : [
                '-codec:v', vcodec,
                '-pix_fmt', 'yuv420p',
                '-preset', 'ultrafast',
                '-tune', 'zerolatency',
                '-filter:v', `scale=${v.width}:-2`,
                '-b:v', `${v.max_bit_rate}k`,
              ];
        const a = request.audio;
        const audioMode = this.platform.cameraAudio;
        const wantAudio = audioMode !== 'off';
        // HomeKit tells us the codec/sample rate it negotiated; the source is
        // G.711 8 kHz mono, so we upsample to what was requested (16 kHz).
        const audioEncode = !wantAudio
          ? []
          : a.codec === 'OPUS'
            ? ['-codec:a', 'libopus', '-application', 'lowdelay']
            : ['-codec:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header'];
        const audioArgs = !wantAudio
          ? []
          : [
              '-hide_banner', '-loglevel', 'error',
              '-rtsp_transport', 'tcp',
              '-i', this.rtspUrl,
              '-vn', '-sn', '-dn',
              ...audioEncode,
              '-ac', String(a.channel ?? 1),
              '-ar', `${a.sample_rate}k`,
              '-b:a', `${a.max_bit_rate}k`,
              '-payload_type', String(a.pt),
              '-ssrc', String(session.audioSSRC),
              '-f', 'rtp',
              '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
              '-srtp_out_params', session.audioSRTP,
              `srtp://${session.address}:${session.audioPort}` +
                `?rtcpport=${session.audioPort}&pkt_size=188`,
            ];
        const args = [
          '-hide_banner', '-loglevel', 'error',
          '-rtsp_transport', 'tcp',
          '-i', this.rtspUrl,
          '-an', '-sn', '-dn',
          ...encode,
          '-payload_type', String(v.pt),
          '-ssrc', String(session.ssrc),
          '-f', 'rtp',
          '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
          '-srtp_out_params', session.videoSRTP,
          `srtp://${session.address}:${session.videoPort}` +
            `?rtcpport=${session.videoPort}&pkt_size=1316`,
        ];
        this.platform.log.info(
          '[%s] starting stream (%dx%d, %s, audio: %s)',
          this.accessory.displayName, v.width, v.height, vcodec,
          wantAudio ? `${a.codec} ${a.sample_rate}kHz` : 'off',
        );
        const proc = spawn(this.platform.ffmpegPath, args);
        proc.stderr?.on('data', (d: Buffer) => {
          // ffmpeg runs with -loglevel error, so anything here is a real
          // problem: log it where the user can see it without debug mode.
          this.platform.log.warn('[%s] ffmpeg: %s',
            this.accessory.displayName, d.toString().trim());
        });
        proc.on('error', (err) => {
          this.platform.log.error(
            '[%s] ffmpeg failed to start (%s). Check that ffmpeg is installed ' +
              'and that "ffmpegPath" is correct.',
            this.accessory.displayName, String(err),
          );
        });
        proc.on('exit', (code, signal) => {
          if (code !== null && code !== 0 && signal !== 'SIGKILL') {
            this.platform.log.warn(
              '[%s] ffmpeg exited unexpectedly (code %s)',
              this.accessory.displayName, String(code),
            );
          }
        });
        session.process = proc;

        // Audio runs as its own ffmpeg process on purpose: sharing one
        // process with the video means a stalling audio track blocks the
        // video output too. go2rtc multiplexes both RTSP clients onto a
        // single upstream session, so this does not open a second WHEP
        // session towards the device.
        if (wantAudio) {
          const aproc = spawn(this.platform.ffmpegPath, audioArgs);
          aproc.stderr?.on('data', (d: Buffer) => {
            this.platform.log.warn('[%s] ffmpeg (audio): %s',
              this.accessory.displayName, d.toString().trim());
          });
          aproc.on('error', (err) => {
            this.platform.log.error('[%s] audio ffmpeg failed to start (%s)',
              this.accessory.displayName, String(err));
          });
          aproc.on('exit', (code, signal) => {
            if (code !== null && code !== 0 && signal !== 'SIGKILL') {
              this.platform.log.warn('[%s] audio ffmpeg exited (code %s)',
                this.accessory.displayName, String(code));
            }
          });
          session.audioProcess = aproc;
        }
        callback();
        break;
      }
      case 'stop': {
        session?.process?.kill('SIGKILL');
        session?.audioProcess?.kill('SIGKILL');
        this.sessions.delete(request.sessionID);
        this.platform.log.info('[%s] stream stopped', this.accessory.displayName);
        callback();
        break;
      }
      case 'reconfigure':
      default:
        // Reconfiguration is not supported: keep the original parameters.
        callback();
        break;
    }
  }
}
