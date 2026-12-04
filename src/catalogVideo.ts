import {
  BlobSource, BufferTarget, Conversion, EncodedPacketSink, Input, MATROSKA, MP4, Mp4OutputFormat,
  Output, QTFF, Quality, WEBM,
} from "mediabunny";

const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const TARGET_VIDEO_BYTES = 14 * 1024 * 1024;
const AUDIO_BITRATE = 96_000;

class CatalogVideoError extends Error {}

export async function prepareCatalogVideo(file: File, onProgress: (progress: number) => void): Promise<File> {
  if (!file.size) throw new CatalogVideoError("Não foi possível ler o vídeo. Selecione o arquivo novamente.");

  const input = new Input({ formats: [MP4, QTFF, WEBM, MATROSKA], source: new BlobSource(file) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new CatalogVideoError("O arquivo selecionado não contém um vídeo reconhecido.");
    const audio = await input.getPrimaryAudioTrack();
    const audioCodec = audio ? await audio.getCodec() : null;
    const videoCodec = await video.getCodec();
    const videoCodecString = videoCodec === "avc" ? await video.getCodecParameterString() : "";
    if (file.size <= MAX_VIDEO_BYTES && await input.getFormat() === MP4 &&
        /^avc[13]\.(42|4d)/i.test(videoCodecString ?? "") && (!audio || audioCodec === "aac") &&
        (await input.getVideoTracks()).length === 1 && (await input.getAudioTracks()).length <= 1) {
      return new File([file], "video.mp4", { type: "video/mp4" });
    }

    const tracks = audio ? [video, audio] : [video];
    const duration = await input.computeDuration(tracks) - await input.getFirstTimestamp(tracks);
    if (!Number.isFinite(duration) || duration <= 0) throw new CatalogVideoError("Não foi possível identificar a duração do vídeo.");

    const [width, height] = await Promise.all([video.getDisplayWidth(), video.getDisplayHeight()]);
    if (!width || !height) throw new CatalogVideoError("Não foi possível identificar o tamanho do vídeo.");
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const outputWidth = Math.max(2, Math.floor(width * scale / 2) * 2);
    const outputHeight = Math.max(2, Math.floor(height * scale / 2) * 2);
    const audioBitrate = audio
      ? audioCodec === "aac" ? (await audio.computePacketStats()).averageBitrate : AUDIO_BITRATE
      : 0;
    let bitrate = Math.min(4_000_000, Math.floor(TARGET_VIDEO_BYTES * 8 / duration - audioBitrate));
    if (!Number.isFinite(bitrate) || bitrate < 100_000)
      throw new CatalogVideoError("Este vídeo é longo demais para caber em 16 MB. Envie uma versão mais curta.");

    for (let attempt = 0; attempt < 2; attempt++) {
      const target = new BufferTarget();
      const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
      const conversion = await Conversion.init({
        input, output, tracks: "primary", showWarnings: false,
        video: {
          codec: "avc", quality: new Quality({ bitrate }), width: outputWidth, height: outputHeight,
          fit: "contain", allowTransformationMetadata: false, forceTranscode: true,
        },
        audio: audioCodec === "aac" ? { codec: "aac" } : { codec: "aac", quality: new Quality({ bitrate: AUDIO_BITRATE }) },
      });
      if (!conversion.isValid || !conversion.utilizedTracks.some((track) => track.id === video.id) ||
          (audio && !conversion.utilizedTracks.some((track) => track.id === audio.id))) {
        const reasons = conversion.discardedTracks.map(({ reason }) => reason).join(", ");
        console.error("catalog_video_conversion_unavailable", { reasons });
        throw new CatalogVideoError("Este navegador não conseguiu converter o vídeo preservando o áudio. Atualize o iPhone ou tente outro aparelho.");
      }
      conversion.onProgress = (progress) => onProgress(Math.max(0, Math.min(100, Math.round(progress * 100))));
      await conversion.execute();
      if (!target.buffer) throw new CatalogVideoError("A conversão não gerou um vídeo. Tente novamente.");
      if (target.buffer.byteLength <= MAX_VIDEO_BYTES) {
        const result = new File([target.buffer], "video.mp4", { type: "video/mp4" });
        const converted = new Input({ formats: [MP4], source: new BlobSource(result) });
        try {
          const outputVideo = await converted.getPrimaryVideoTrack();
          const outputAudio = await converted.getPrimaryAudioTrack();
          if (!outputVideo || await outputVideo.getCodec() !== "avc" ||
              (audio && (!outputAudio || await outputAudio.getCodec() !== "aac")))
            throw new CatalogVideoError("A conversão não preservou o vídeo e o áudio. Tente outro aparelho.");
          if (/^avc[13]\.64/i.test(await outputVideo.getCodecParameterString() ?? "")) {
            let lastTimestamp = -Infinity;
            for await (const packet of new EncodedPacketSink(outputVideo).packets(undefined, undefined, { metadataOnly: true })) {
              if (packet.timestamp < lastTimestamp)
                throw new CatalogVideoError("O vídeo convertido não é compatível com todos os celulares. Tente pelo iPhone.");
              lastTimestamp = packet.timestamp;
            }
          }
        } finally {
          converted.dispose();
        }
        return result;
      }
      bitrate = Math.floor(bitrate * MAX_VIDEO_BYTES / target.buffer.byteLength * 0.8);
      if (bitrate < 100_000) break;
    }
    throw new CatalogVideoError("O vídeo não coube em 16 MB após a conversão. Envie uma versão mais curta.");
  } catch (error) {
    if (error instanceof CatalogVideoError) throw error;
    console.error("catalog_video_conversion_failed", error);
    throw new CatalogVideoError("Não foi possível preparar este vídeo no aparelho. Tente novamente ou use um vídeo em outro formato.");
  } finally {
    input.dispose();
  }
}
