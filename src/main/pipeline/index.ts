export {
  chunkWavBuffer,
  computeRms,
  detectSpeechSpans,
  encodeWavPcm16,
  getAudioMimeType,
  parseWavBuffer,
  prepareAudioChunks,
  resampleMonoLinear,
  type AudioChunk,
  type ParsedWavAudio,
  type SpeechSpan,
  type VadOptions,
  type WavChunkOptions
} from './wav-chunker'

export {
  applyCorpusCorrections,
  applyCorpusCorrectionsToText,
  computeTextSimilarity,
  isPromptEcho,
  mergeAndPostProcessTranscript,
  stripWhisperArtifacts,
  suppressCrossTrackBleed,
  type CrossTrackDedupOptions,
  type PostProcessOptions,
  type RawAsrSegment
} from './transcript-postprocess'

export {
  AsrClient,
  isAbortError,
  isGeminiTranscribeModel,
  isLocalEndpointUrl,
  mapLanguageToBcp47,
  normalizeGeminiModelId,
  parseAsrModelListResponse,
  resolveAsrEndpoint,
  resolveGeminiApiBase,
  resolveGeminiGenerateContentEndpoint,
  resolveGeminiInteractionsEndpoint,
  resolveGeminiModelsEndpoint,
  resolveOpenAiModelsEndpoint,
  type AsrClientOptions,
  type AsrModelListClientOptions,
  type AsrRequestConfig,
  type AsrTestClientOptions,
  type FetchLike
} from './asr-client'

export {
  AiClient,
  looksAbruptlyTruncated,
  parseAiModelListResponse,
  resolveAnthropicMessagesEndpoint,
  resolveAnthropicModelsEndpoint,
  resolveGeminiChatEndpoint,
  resolveOpenAiChatEndpoint,
  type AiChatMessage,
  type AiChatRequest,
  type AiClientOptions,
  type AiCompletionResult,
  type AiModelListClientOptions,
  type AiStreamCallbacks,
  type AiTestClientOptions
} from './ai-client'

export {
  extractFallbackTopicFromSummary,
  formatTranscriptForLlm,
  mergeContinuationText,
  parseSelectedTemplateId,
  PipelineManager,
  renderSummaryUserPrompt,
  sanitizeGeneratedTopic,
  selectTemplateByHeuristic,
  splitTranscriptForMapReduce,
  type PipelineManagerDeps
} from './pipeline-manager'
