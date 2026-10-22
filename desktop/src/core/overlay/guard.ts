interface TrackLike {
  isAudioTrack(): boolean;
  isVideoTrack(): boolean;
}

/** The slice of a mediabunny Conversion that decides whether the result is a whole clip. */
export interface ConversionLike {
  isValid: boolean;
  discardedTracks: { track: TrackLike }[];
}

/**
 * A conversion can stay "valid" while it drops a track it cannot encode (e.g. video the encoder refuses at the real size),
 * which would leave an audio-only file. Any dropped audio or video track means: do not use this result.
 */
export function assertWholeClip(conversion: ConversionLike): void {
  if (!conversion.isValid) throw new Error("แปลงวิดีโอนี้ไม่ได้");
  if (conversion.discardedTracks.some((d) => d.track.isVideoTrack())) throw new Error("วิดีโอถูกตัดทิ้ง จึงไม่ใส่ตัวหนังสือ");
  if (conversion.discardedTracks.some((d) => d.track.isAudioTrack())) throw new Error("เสียงจะหายไป จึงไม่ใส่ตัวหนังสือ");
}

/** After the conversion: the output must really hold a video track. */
export function assertHasVideo(outputVideoTracks: number): void {
  if (outputVideoTracks < 1) throw new Error("ไฟล์ผลลัพธ์ไม่มีภาพ");
}
