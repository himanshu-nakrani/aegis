export const DOCUMENT_ACCEPT = [
  ".pdf",
  ".docx",
  ".md",
  ".markdown",
  ".txt",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".heic",
  ".heif",
  ".wav",
  ".mp3",
  ".aif",
  ".aiff",
  ".aac",
  ".ogg",
  ".flac",
  ".mp4",
  ".mpeg",
  ".mov",
  ".avi",
  ".flv",
  ".mpg",
  ".webm",
  ".wmv",
  ".3gp",
].join(",");

export const MEDIA_ACCEPT =
  ".png,.jpg,.jpeg,.webp,.heic,.heif,.wav,.mp3,.aif,.aiff,.aac,.ogg,.flac,.mp4,.mpeg,.mov,.avi,.flv,.mpg,.webm,.wmv,.3gp";

export function ingestionSummary(result: {
  media_kind?: string | null;
  processing_model?: string | null;
  truncated?: boolean;
}): string {
  if (!result.media_kind) {
    return result.truncated
      ? "Extracted text reached a parser page/character bound; only the extracted portion was indexed."
      : "Text extracted and indexed. Character offsets refer to the extracted source text.";
  }
  const kind = result.media_kind.charAt(0).toUpperCase() + result.media_kind.slice(1);
  const operation = result.media_kind === "image" ? "described" : "transcribed and described";
  const truncated = result.truncated
    ? " The model output reached its bound; only the generated portion was indexed."
    : "";
  return `${kind} ${operation} by ${result.processing_model || "Gemini"} and indexed as searchable text. Citation character offsets refer to this generated text, not timestamps or byte offsets.${truncated}`;
}

export function sourceProcessing(source: {
  source_mime?: string | null;
  media_kind?: string | null;
  processing?: string | null;
}): string {
  if (source.media_kind) {
    return "Gemini processed media · searchable generated text";
  }
  return "Text extraction · searchable source text";
}
