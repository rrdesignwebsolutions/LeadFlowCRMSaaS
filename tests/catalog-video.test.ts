import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  mp4: false,
  videoCodec: "hevc",
  audioCodec: "aac",
  omitAudio: false,
  outputSizes: [1024] as number[],
  executions: 0,
}))

vi.mock("mediabunny", () => {
  const MP4 = {}
  const video = { id: 1, getCodec: async () => state.videoCodec, getCodecParameterString: async () => "avc1.42001f", getDisplayWidth: async () => 720, getDisplayHeight: async () => 1280 }
  const audio = { id: 2, getCodec: async () => state.audioCodec, computePacketStats: async () => ({ averageBitrate: 128_000 }) }
  class Input {
    getPrimaryVideoTrack() { return Promise.resolve(video) }
    getPrimaryAudioTrack() { return Promise.resolve(audio) }
    getVideoTracks() { return Promise.resolve([video]) }
    getAudioTracks() { return Promise.resolve([audio]) }
    getFormat() { return Promise.resolve(state.mp4 ? MP4 : {}) }
    computeDuration() { return Promise.resolve(60) }
    getFirstTimestamp() { return Promise.resolve(0) }
    dispose() {}
  }
  class BufferTarget { buffer: ArrayBuffer | null = null }
  class Output {
    target: BufferTarget
    constructor(options: { target: BufferTarget }) { this.target = options.target }
  }
  class Conversion {
    static async init(options: { output: Output }) {
      return {
        isValid: true,
        utilizedTracks: state.omitAudio ? [video] : [video, audio],
        discardedTracks: state.omitAudio ? [{ reason: "undecodable_source_codec" }] : [],
        onProgress: undefined as ((progress: number) => void) | undefined,
        async execute() {
          options.output.target.buffer = new ArrayBuffer(state.outputSizes[state.executions] ?? 1024)
          state.executions++
          state.videoCodec = "avc"
          this.onProgress?.(1)
        },
      }
    }
  }
  return {
    MP4, QTFF: {}, WEBM: {}, MATROSKA: {}, Input, BufferTarget, Output, Conversion,
    EncodedPacketSink: class {},
    BlobSource: class {}, Mp4OutputFormat: class {}, Quality: class {},
  }
})

import { prepareCatalogVideo } from "../src/catalogVideo"

describe("preparação de vídeo para o catálogo", () => {
  beforeEach(() => {
    state.mp4 = false
    state.videoCodec = "hevc"
    state.audioCodec = "aac"
    state.omitAudio = false
    state.outputSizes = [1024]
    state.executions = 0
  })

  it("preserva um MP4 compatível sem depender de conversão", async () => {
    state.mp4 = true
    state.videoCodec = "avc"
    const original = new File(["video"], "iphone.mp4", { type: "application/octet-stream" })
    const result = await prepareCatalogVideo(original, () => {})
    expect(result.type).toBe("video/mp4")
    expect(await result.text()).toBe("video")
    expect(state.executions).toBe(0)
  })

  it("converte e tenta novamente quando o primeiro resultado ultrapassa 16 MB", async () => {
    state.outputSizes = [16 * 1024 * 1024 + 1, 1024]
    const progress: number[] = []
    const result = await prepareCatalogVideo(new File(["video"], "iphone.mov"), (value) => progress.push(value))
    expect(result.type).toBe("video/mp4")
    expect(result.size).toBe(1024)
    expect(state.executions).toBe(2)
    expect(progress).toContain(100)
  })

  it("não envia um vídeo quando a conversão perderia o áudio", async () => {
    state.omitAudio = true
    await expect(prepareCatalogVideo(new File(["video"], "iphone.mov"), () => {}))
      .rejects.toThrow("não conseguiu converter o vídeo preservando o áudio")
    expect(state.executions).toBe(0)
  })
})
