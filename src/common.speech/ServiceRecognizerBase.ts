// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { ReplayableAudioNode } from "../common.browser/Exports.js";
import { ConnectionOpenResponse } from "../common/ConnectionOpenResponse.js";
import {
    ArgumentNullError,
    AudioSourceEvent,
    AudioStreamNodeDetachedEvent,
    BackgroundEvent,
    ConnectionClosedEvent,
    ConnectionEvent,
    ConnectionMessage,
    ConnectionState,
    createNoDashGuid,
    Deferred,
    EventSource,
    EventType,
    Events,
    IAudioSource,
    IAudioStreamNode,
    ICommitMarker,
    IConnection,
    IDisposable,
    IStreamChunk,
    MessageType,
    ServiceEvent,
    Timeout
} from "../common/Exports.js";
import { AudioStreamFormatImpl } from "../sdk/Audio/AudioStreamFormat.js";
import {
    CancellationErrorCode,
    CancellationReason,
    PropertyId,
    RecognitionEventArgs,
    Recognizer,
    SessionEventArgs,
    SpeechRecognitionResult,
    OutputFormat
} from "../sdk/Exports.js";
import {
    AgentConfig,
    AutoDetectSourceLanguagesOpenRangeOptionName,
    DynamicGrammarBuilder,
    ISpeechConfigAudioDevice,
    ModelNamePropertyName,
    ModelOptionsPropertyName,
    ReconnectContinuationState,
    RequestSession,
    SpeechContext,
    SpeechDetected,
    type,
    OutputFormatPropertyName
} from "./Exports.js";
import {
    AuthInfo,
    IAuthentication,
} from "./IAuthentication.js";
import { IConnectionFactory } from "./IConnectionFactory.js";
import { InlineCommitSender } from "./InlineCommitSender.js";
import { InlineCommitTracker } from "./InlineCommitTracker.js";
import { RecognizerConfig } from "./RecognizerConfig.js";
import { SpeechConnectionMessage } from "./SpeechConnectionMessage.Internal.js";
import { Segmentation, SegmentationMode } from "./ServiceMessages/PhraseDetection/Segmentation.js";
import { CustomLanguageMappingEntry, PhraseDetectionContext, RecognitionMode, SpeechStartEventSensitivity } from "./ServiceMessages/PhraseDetection/PhraseDetectionContext.js";
import { ProfanityHandlingMode } from "./ServiceMessages/PhraseDetection/Enrichment.js";
import { NextAction as NextTranslationAction } from "./ServiceMessages/Translation/OnSuccess.js";
import { Mode } from "./ServiceMessages/Translation/InterimResults.js";
import { LanguageIdDetectionMode, LanguageIdDetectionPriority } from "./ServiceMessages/LanguageId/LanguageIdContext.js";
import { NextAction as NextLangaugeIdAction } from "./ServiceMessages/LanguageId/OnSuccess.js";
import { OnUnknownAction } from "./ServiceMessages/LanguageId/OnUnknown.js";
import { ResultType } from "./ServiceMessages/PhraseOutput/InterimResults.js";
import { PhraseResultOutputType } from "./ServiceMessages/PhraseOutput/PhraseResults.js";
import { NextAction as NextPhraseDetectionAction } from "./ServiceMessages/PhraseDetection/OnSuccess.js";
import { InteractivePunctuationMode } from "./ServiceMessages/PhraseDetection/InteractiveEnrichmentOptions.js";
import { ConversationPunctuationMode } from "./ServiceMessages/PhraseDetection/ConversationEnrichmentOptions.js";
import { DictationPunctuationMode } from "./ServiceMessages/PhraseDetection/DictationEnrichmentOptions.js";
import { DisfluencyMode } from "./ServiceMessages/PhraseDetection/DisfluencyMode.js";

export abstract class ServiceRecognizerBase implements IDisposable {
    private privAuthentication: IAuthentication;
    private privConnectionFactory: IConnectionFactory;

    // A promise for a configured connection.
    // Final audio uses this cache during shutdown; other callers use fetchConnection.
    private privConnectionConfigurationPromise?: Promise<IConnection> = undefined;

    // A promise for a connection, but one that has not had the speech context sent yet.
    // Do not consume directly, call fetchConnection instead.
    private privConnectionPromise?: Promise<IConnection> = undefined;
    private privAuthFetchEventId: string;
    private privIsDisposed: boolean;
    private privAudioUploadWait: Deferred<void>;
    private privStopPromise: Promise<void>;
    private privStopRequested: boolean = false;
    private privMustReportEndOfStream: boolean;
    private privConnectionEvents: EventSource<ConnectionEvent>;
    private privServiceEvents: EventSource<ServiceEvent>;
    private privDynamicGrammar: DynamicGrammarBuilder;
    private privAgentConfig: AgentConfig;
    private privActivityTemplate: string;
    private privSetTimeout: (cb: () => void, delay: number, onError?: (error: Error) => void) => number = setTimeout;
    private privAudioSource: IAudioSource;
    private privIsLiveAudio: boolean = false;
    private privAverageBytesPerMs: number = 0;
    private privEnableReliableReconnect: boolean = false;
    private privContinuationState: ReconnectContinuationState;
    // Inline commit: unacknowledged commits of the current session, and a commit held until
    // the current turn has sent its first audio message (the wave header), which opens the
    // turn for the service.
    private privCommitSender: InlineCommitSender = new InlineCommitSender((): string => this.privRequestSession.requestId);
    protected privSpeechContext: SpeechContext;
    protected privRequestSession: RequestSession;
    protected privConnectionId?: string | null;
    protected privDiarizationSessionId: string;
    protected privRecognizerConfig: RecognizerConfig;
    protected privRecognizer: Recognizer;
    protected privSuccessCallback: (e: SpeechRecognitionResult) => void;
    protected privErrorCallback: (e: string) => void;
    protected privEnableSpeakerId: boolean = false;
    protected privExpectContentAssessmentResponse: boolean = false;

    public constructor(
        authentication: IAuthentication,
        connectionFactory: IConnectionFactory,
        audioSource: IAudioSource,
        recognizerConfig: RecognizerConfig,
        recognizer: Recognizer) {

        if (!authentication) {
            throw new ArgumentNullError("authentication");
        }

        if (!connectionFactory) {
            throw new ArgumentNullError("connectionFactory");
        }

        if (!audioSource) {
            throw new ArgumentNullError("audioSource");
        }

        if (!recognizerConfig) {
            throw new ArgumentNullError("recognizerConfig");
        }

        this.privEnableSpeakerId = recognizerConfig.isSpeakerDiarizationEnabled;
        this.privMustReportEndOfStream = false;
        this.privAuthentication = authentication;
        this.privConnectionFactory = connectionFactory;
        this.privAudioSource = audioSource;
        this.privRecognizerConfig = recognizerConfig;
        this.privIsDisposed = false;
        this.privRecognizer = recognizer;
        this.privRequestSession = new RequestSession(this.privAudioSource.id());
        this.privConnectionEvents = new EventSource<ConnectionEvent>();
        this.privServiceEvents = new EventSource<ServiceEvent>();
        this.privDynamicGrammar = new DynamicGrammarBuilder();
        this.privSpeechContext = new SpeechContext(this.privDynamicGrammar);
        this.privAgentConfig = new AgentConfig();
        // Multi-channel always relies on the continuation/resume protocol, so reliable reconnect
        // is enabled implicitly whenever multi-channel processing is active.
        this.privEnableReliableReconnect =
            this.privRecognizerConfig.parameters.getProperty(PropertyId.Speech_EnableMultiChannelProcessing, "false").toLowerCase() === "true";
        this.privContinuationState = new ReconnectContinuationState();
        const webWorkerLoadType: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.WebWorkerLoadType, "on").toLowerCase();
        const webWorkerScriptUrl: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.WebWorkerScriptUrl, "");
        if (webWorkerLoadType === "on" && typeof (Worker) !== "undefined" && (webWorkerScriptUrl || typeof (Blob) !== "undefined")) {
            this.privSetTimeout = webWorkerScriptUrl ? Timeout.forScriptUrl(webWorkerScriptUrl).setTimeout : Timeout.setTimeout;
        } else {
            if (typeof window !== "undefined") {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                this.privSetTimeout = window.setTimeout.bind(window);
            }
            if (typeof globalThis !== "undefined") {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                this.privSetTimeout = globalThis.setTimeout.bind(globalThis);
            }
        }

        this.connectionEvents.attach((connectionEvent: ConnectionEvent): void => {
            if (connectionEvent.name === "ConnectionClosedEvent") {
                const connectionClosedEvent = connectionEvent as ConnectionClosedEvent;
                if (connectionClosedEvent.statusCode === 1003 ||
                    connectionClosedEvent.statusCode === 1007 ||
                    connectionClosedEvent.statusCode === 1002 ||
                    connectionClosedEvent.statusCode === 4000 ||
                    this.privRequestSession.numConnectionAttempts > this.privRecognizerConfig.maxRetryCount
                ) {
                    void this.cancelRecognitionLocal(CancellationReason.Error,
                        connectionClosedEvent.statusCode === 1007 ? CancellationErrorCode.BadRequestParameters : CancellationErrorCode.ConnectionFailure,
                        `${connectionClosedEvent.reason} websocket error code: ${connectionClosedEvent.statusCode}`);
                }
            }
        });

        if (this.privEnableSpeakerId) {
            this.privDiarizationSessionId = createNoDashGuid();
        }
    }

    protected setTranslationJson(): void {
        const targetLanguages: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_TranslationToLanguages, undefined);
        if (targetLanguages !== undefined) {
            const languages = targetLanguages.split(",");
            const translationVoice: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_TranslationVoice, undefined);
            const categoryId: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_TranslationCategoryId, undefined);

            const action = (translationVoice !== undefined) ? NextTranslationAction.Synthesize : NextTranslationAction.None;

            this.privSpeechContext.getContext().translation = {
                onPassthrough: { action },  // Add onPassthrough with same action
                onSuccess: { action },
                output: {
                    includePassThroughResults: true,  // Explicitly set pass-through results
                    interimResults: { mode: Mode.Always }
                },
                targetLanguages: languages,
            };

            // Add category if specified
            if (categoryId !== undefined) {
                this.privSpeechContext.getContext().translation.category = categoryId;
            }

            if (translationVoice !== undefined) {
                const languageToVoiceMap: { [key: string]: string } = {};
                for (const lang of languages) {
                    languageToVoiceMap[lang] = translationVoice;
                }
                this.privSpeechContext.getContext().synthesis = {
                    defaultVoices: languageToVoiceMap
                };
            }

            // Configure phrase detection for translation
            const phraseDetection = this.privSpeechContext.getContext().phraseDetection || {};
            phraseDetection.onSuccess = { action: NextPhraseDetectionAction.Translate };
            phraseDetection.onInterim = { action: NextPhraseDetectionAction.Translate };
            this.privSpeechContext.getContext().phraseDetection = phraseDetection;
        }
    }

    protected setSpeechSegmentationTimeoutJson(): void {
        const speechSegmentationSilenceTimeoutMs: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.Speech_SegmentationSilenceTimeoutMs, undefined);
        const speechSegmentationMaximumTimeMs: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.Speech_SegmentationMaximumTimeMs, undefined);
        const speechSegmentationStrategy: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.Speech_SegmentationStrategy, undefined);
        const segmentation: Segmentation = {
            mode: SegmentationMode.Normal,
        };

        let configuredSegment = false;

        if (speechSegmentationStrategy !== undefined) {
            configuredSegment = true;
            let segMode: SegmentationMode = SegmentationMode.Normal;
            switch (speechSegmentationStrategy.toLowerCase()) {
                case "default":
                    break;
                case "time":
                    segMode = SegmentationMode.Custom;
                    break;
                case "semantic":
                    segMode = SegmentationMode.Semantic;
                    break;
            }

            segmentation.mode = segMode;
        }

        if (speechSegmentationSilenceTimeoutMs !== undefined) {
            configuredSegment = true;
            const segmentationSilenceTimeoutMs: number = parseInt(speechSegmentationSilenceTimeoutMs, 10);
            segmentation.mode = SegmentationMode.Custom;
            segmentation.segmentationSilenceTimeoutMs = segmentationSilenceTimeoutMs;
        }

        if (speechSegmentationMaximumTimeMs !== undefined) {
            configuredSegment = true;
            const segmentationMaximumTimeMs: number = parseInt(speechSegmentationMaximumTimeMs, 10);
            segmentation.mode = SegmentationMode.Custom;
            segmentation.segmentationForcedTimeoutMs = segmentationMaximumTimeMs;
        }

        if (configuredSegment) {
            const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
            phraseDetection.mode = this.recognitionMode;

            switch (this.recognitionMode) {
                case RecognitionMode.Conversation:
                    phraseDetection.conversation = phraseDetection.conversation ?? { segmentation: {} };
                    phraseDetection.conversation.segmentation = segmentation;

                    break;
                case RecognitionMode.Interactive:
                    phraseDetection.interactive = phraseDetection.interactive ?? { segmentation: {} };
                    phraseDetection.interactive.segmentation = segmentation;
                    break;
                case RecognitionMode.Dictation:
                    phraseDetection.dictation = phraseDetection.dictation ?? {};
                    phraseDetection.dictation.segmentation = segmentation;

                    break;
            }
            this.privSpeechContext.getContext().phraseDetection = phraseDetection;
        }
    }

    protected setLanguageIdJson(): void {
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
        if (this.privRecognizerConfig.autoDetectSourceLanguages !== undefined) {
            const sourceLanguages: string[] = this.privRecognizerConfig.autoDetectSourceLanguages.split(",");

            if (sourceLanguages.length === 1 && sourceLanguages[0] === AutoDetectSourceLanguagesOpenRangeOptionName) {
                sourceLanguages[0] = "UND";
            }

            let speechContextLidMode;
            if (this.privRecognizerConfig.languageIdMode === "Continuous") {
                speechContextLidMode = LanguageIdDetectionMode.DetectContinuous;
            } else {// recognizerConfig.languageIdMode === "AtStart"
                speechContextLidMode = LanguageIdDetectionMode.DetectAtAudioStart;
            }

            this.privSpeechContext.getContext().languageId = {
                languages: sourceLanguages,
                mode: speechContextLidMode,
                onSuccess: { action: NextLangaugeIdAction.Recognize },
                onUnknown: { action: OnUnknownAction.None },
                priority: LanguageIdDetectionPriority.PrioritizeLatency
            };
            this.privSpeechContext.getContext().phraseOutput = {
                interimResults: {
                    resultType: ResultType.Auto
                },
                phraseResults: {
                    resultType: PhraseResultOutputType.Always
                }
            };
            const customModels: CustomLanguageMappingEntry[] = this.privRecognizerConfig.sourceLanguageModels;
            if (customModels !== undefined) {
                phraseDetection.customModels = customModels;
                phraseDetection.onInterim = { action: NextPhraseDetectionAction.None };
                phraseDetection.onSuccess = { action: NextPhraseDetectionAction.None };
            }
        }
        // No longer setting translation-specific configuration here
        // This is now handled in setTranslationJson and setupTranslationWithLanguageId methods

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setModelJson(): void {
        // The model name/options are advanced, service-level properties set via the generic
        // property bag (mirrors the C++ SPEECH-ModelName / SPEECH-ModelOptions properties).
        const modelName: string = this.privRecognizerConfig.parameters.getProperty(ModelNamePropertyName, undefined);
        if (modelName) {
            const modelOptions: string = this.privRecognizerConfig.parameters.getProperty(ModelOptionsPropertyName, undefined);
            this.privSpeechContext.setModel(modelName, modelOptions);
        }
    }

    protected setOutputDetailLevelJson(): void {
        const requestWordLevelTimestamps: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceResponse_RequestWordLevelTimestamps, "false").toLowerCase();
        if (requestWordLevelTimestamps === "true") {
            this.privSpeechContext.setWordLevelTimings();
        } else {
            const outputFormat: string = this.privRecognizerConfig.parameters.getProperty(OutputFormatPropertyName, OutputFormat[OutputFormat.Simple]).toLowerCase();
            if (outputFormat === OutputFormat[OutputFormat.Detailed].toLocaleLowerCase()) {
                this.privSpeechContext.setDetailedOutputFormat();
            }
        }
    }

    protected setSpeechStartEventSensitivityJson(): void {
        const sensitivity: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.Speech_StartEventSensitivity, undefined);

        if (sensitivity !== undefined) {
            let configuredSensitivity = false;
            switch (sensitivity.toLowerCase()) {
                case SpeechStartEventSensitivity.Low:
                case SpeechStartEventSensitivity.Medium:
                case SpeechStartEventSensitivity.High:
                    configuredSensitivity = true;
                    break;
            }

            if (configuredSensitivity) {
                const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
                phraseDetection.voiceOnsetSensitivity = sensitivity.toLowerCase();
                this.privSpeechContext.getContext().phraseDetection = phraseDetection;
            }
        }
    }

    protected setPostProcessingOptionJson(): void {
        const postProcessingOption: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceResponse_PostProcessingOption, undefined);
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
        phraseDetection.enrichment = phraseDetection.enrichment || {};

        // Clear stale postprocessing fields for the current mode before applying new value.
        // This prevents leftover fields when switching between truetext/non-truetext/absent across turns.
        const modeObj = this.recognitionMode === RecognitionMode.Conversation
            ? phraseDetection.enrichment.conversation
            : this.recognitionMode === RecognitionMode.Interactive
                ? phraseDetection.enrichment.interactive
                : phraseDetection.enrichment.dictation;
        if (modeObj) {
            delete modeObj.postprocessingoption;
            delete modeObj.punctuationMode;
            delete modeObj.disfluencyMode;
            delete modeObj.intermediatePunctuationMode;
            delete (modeObj as Record<string, unknown>).intermediatedisfluencymode;
        }

        if (postProcessingOption !== undefined) {
            if (postProcessingOption.toLowerCase() === "truetext") {
                // Client-side expansion for "truetext" - set specific properties
                switch (this.recognitionMode) {
                    case RecognitionMode.Conversation:
                        phraseDetection.enrichment.conversation = phraseDetection.enrichment.conversation || {};
                        phraseDetection.enrichment.conversation.punctuationMode = ConversationPunctuationMode.Implicit;
                        phraseDetection.enrichment.conversation.disfluencyMode = DisfluencyMode.Removed;
                        phraseDetection.enrichment.conversation.intermediatePunctuationMode = ConversationPunctuationMode.Implicit;
                        (phraseDetection.enrichment.conversation as Record<string, unknown>).intermediatedisfluencymode = DisfluencyMode.Removed;
                        break;
                    case RecognitionMode.Interactive:
                        phraseDetection.enrichment.interactive = phraseDetection.enrichment.interactive || {};
                        phraseDetection.enrichment.interactive.punctuationMode = InteractivePunctuationMode.Implicit;
                        phraseDetection.enrichment.interactive.disfluencyMode = DisfluencyMode.Removed;
                        phraseDetection.enrichment.interactive.intermediatePunctuationMode = InteractivePunctuationMode.Implicit;
                        (phraseDetection.enrichment.interactive as Record<string, unknown>).intermediatedisfluencymode = DisfluencyMode.Removed;
                        break;
                    case RecognitionMode.Dictation:
                        phraseDetection.enrichment.dictation = phraseDetection.enrichment.dictation || {};
                        phraseDetection.enrichment.dictation.punctuationMode = DictationPunctuationMode.Implicit;
                        phraseDetection.enrichment.dictation.disfluencyMode = DisfluencyMode.Removed;
                        phraseDetection.enrichment.dictation.intermediatePunctuationMode = DictationPunctuationMode.Implicit;
                        (phraseDetection.enrichment.dictation as Record<string, unknown>).intermediatedisfluencymode = DisfluencyMode.Removed;
                        break;
                }
            } else {
                // Service-side handling for all other strings
                switch (this.recognitionMode) {
                    case RecognitionMode.Conversation:
                        phraseDetection.enrichment.conversation = phraseDetection.enrichment.conversation || {};
                        phraseDetection.enrichment.conversation.postprocessingoption = postProcessingOption;
                        break;
                    case RecognitionMode.Interactive:
                        phraseDetection.enrichment.interactive = phraseDetection.enrichment.interactive || {};
                        phraseDetection.enrichment.interactive.postprocessingoption = postProcessingOption;
                        break;
                    case RecognitionMode.Dictation:
                        phraseDetection.enrichment.dictation = phraseDetection.enrichment.dictation || {};
                        phraseDetection.enrichment.dictation.postprocessingoption = postProcessingOption;
                        break;
                }
            }
        }

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setLanguageJson(): void {
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};

        if (this.privRecognizerConfig.autoDetectSourceLanguages !== undefined) {
            // Auto-detect is configured — language is managed by the language ID subsystem, clear any stale value
            delete phraseDetection.language;
        } else {
            const language: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_RecoLanguage, undefined);
            if (language !== undefined) {
                phraseDetection.language = language;
            } else {
                delete phraseDetection.language;
            }
        }

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setInitialSilenceTimeoutJson(): void {
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
        const value: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, undefined);

        if (value !== undefined) {
            phraseDetection.initialSilenceTimeout = parseInt(value, 10);
        } else {
            delete phraseDetection.initialSilenceTimeout;
        }

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setEndSilenceTimeoutJson(): void {
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
        const value: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs, undefined);

        if (value !== undefined) {
            phraseDetection.trailingSilenceTimeout = parseInt(value, 10);
        } else {
            delete phraseDetection.trailingSilenceTimeout;
        }

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setProfanityOptionJson(): void {
        const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
        const value: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceResponse_ProfanityOption, undefined);

        if (value !== undefined) {
            phraseDetection.enrichment = phraseDetection.enrichment || {};
            phraseDetection.enrichment.profanity = value as ProfanityHandlingMode;
        } else {
            if (phraseDetection.enrichment) {
                delete phraseDetection.enrichment.profanity;
            }
        }

        this.privSpeechContext.getContext().phraseDetection = phraseDetection;
    }

    protected setStableIntermediateThresholdJson(): void {
        const value: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceResponse_StablePartialResultThreshold, undefined);
        // Deep-merge into existing phraseOutput — setLanguageIdJson may have already initialized it
        const phraseOutput = this.privSpeechContext.getContext().phraseOutput || {};

        if (value !== undefined) {
            phraseOutput.interimResults = phraseOutput.interimResults || {};
            phraseOutput.interimResults.stableThreshold = parseInt(value, 10);
        } else {
            if (phraseOutput.interimResults) {
                delete phraseOutput.interimResults.stableThreshold;
            }
        }

        this.privSpeechContext.getContext().phraseOutput = phraseOutput;
    }

    public get isSpeakerDiarizationEnabled(): boolean {
        return this.privEnableSpeakerId;
    }

    public get audioSource(): IAudioSource {
        return this.privAudioSource;
    }

    public get speechContext(): SpeechContext {
        return this.privSpeechContext;
    }

    public get dynamicGrammar(): DynamicGrammarBuilder {
        return this.privDynamicGrammar;
    }

    public get agentConfig(): AgentConfig {
        return this.privAgentConfig;
    }

    public set authentication(auth: IAuthentication) {
        this.privAuthentication = auth;
    }

    public isDisposed(): boolean {
        return this.privIsDisposed;
    }

    public async dispose(reason?: string): Promise<void> {
        this.privStopRequested = true;
        this.privIsDisposed = true;
        this.privAudioUploadWait?.resolve();
        if (this.privConnectionPromise !== undefined) {
            try {
                const connection: IConnection = await this.privConnectionPromise;
                await connection.dispose(reason);
            } catch (error) {
                // The connection is in a bad state. But we're trying to kill it, so...
                return;
            }
        }
    }

    public get connectionEvents(): EventSource<ConnectionEvent> {
        return this.privConnectionEvents;
    }

    public get serviceEvents(): EventSource<ServiceEvent> {
        return this.privServiceEvents;
    }

    public get recognitionMode(): RecognitionMode {
        return this.privRecognizerConfig.recognitionMode;
    }

    protected recognizeOverride: (recoMode: RecognitionMode, sc: (e: SpeechRecognitionResult) => void, ec: (e: string) => void) => Promise<void> = undefined;

    public async recognize(
        recoMode: RecognitionMode,
        successCallback: (e: SpeechRecognitionResult) => void,
        errorCallBack: (e: string) => void,
    ): Promise<void> {

        this.privStopRequested = false;
        if (this.recognizeOverride !== undefined) {
            await this.recognizeOverride(recoMode, successCallback, errorCallBack);
            return;
        }
        // Clear the existing configuration promise to force a re-transmission of config and context.
        this.privConnectionConfigurationPromise = undefined;
        this.privRecognizerConfig.recognitionMode = recoMode;

        if (this.privRecognizerConfig.recognitionEndpointVersion === "2") {
            const phraseDetection: PhraseDetectionContext = this.privSpeechContext.getContext().phraseDetection || {};
            phraseDetection.mode = recoMode;
            this.privSpeechContext.getContext().phraseDetection = phraseDetection;
        }

        // Set language ID (if configured)
        this.setLanguageIdJson();

        // Then set translation (if configured)
        this.setTranslationJson();

        // Configure the integration between language ID and translation (if both are used)
        if (this.privRecognizerConfig.autoDetectSourceLanguages !== undefined &&
            this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_TranslationToLanguages, undefined) !== undefined) {
            this.setupTranslationWithLanguageId();
        }

        this.setLanguageJson();
        this.setInitialSilenceTimeoutJson();
        this.setEndSilenceTimeoutJson();
        this.setSpeechSegmentationTimeoutJson();
        this.setOutputDetailLevelJson();
        this.setSpeechStartEventSensitivityJson();
        this.setProfanityOptionJson();
        this.setPostProcessingOptionJson();
        this.setStableIntermediateThresholdJson();
        this.setModelJson();

        this.privSuccessCallback = successCallback;
        this.privErrorCallback = errorCallBack;

        this.privRequestSession.startNewRecognition();
        const recogNumber: number = this.privRequestSession.recogNumber;
        this.privAudioUploadWait?.resolve();
        this.privCommitSender.reset("start of a new recognition");
        this.privRequestSession.listenForServiceTelemetry(this.privAudioSource.events);

        if (this.privEnableReliableReconnect) {
            this.privContinuationState.reset();
        }

        // Start the connection to the service. The promise this will create is stored and will be used by configureConnection().
        const conPromise: Promise<IConnection> = this.connectImpl();
        let audioNode: ReplayableAudioNode;

        try {
            const audioStreamNode: IAudioStreamNode = await this.audioSource.attach(this.privRequestSession.audioNodeId);
            const format: AudioStreamFormatImpl = await this.audioSource.format;
            const deviceInfo: ISpeechConfigAudioDevice = await this.audioSource.deviceInfo;
            this.privIsLiveAudio = deviceInfo.type && deviceInfo.type === type.Microphones;

            // SeparateChannelProcessing activates per-channel processing and the reliable-reconnect
            // contract service-side.
            if (this.privEnableReliableReconnect) {
                deviceInfo.SeparateChannelProcessing = "true";
            }

            audioNode = new ReplayableAudioNode(audioStreamNode, format.avgBytesPerSec);
            await this.privRequestSession.onAudioSourceAttachCompleted(audioNode, false);
            this.privRecognizerConfig.SpeechServiceConfig.Context.audio = { source: deviceInfo };

        } catch (error) {
            if (this.canCreateConnection(recogNumber, false)) {
                await this.privRequestSession.onStopRecognizing();
            }
            throw error;
        }

        try {
            await conPromise;
        } catch (error) {
            if (this.canCreateConnection(recogNumber, false)) {
                await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.ConnectionFailure, error as string);
            }
            return;
        }
        if (!this.canCreateConnection(recogNumber, false)) {
            return;
        }

        const sessionStartEventArgs: SessionEventArgs = new SessionEventArgs(this.privRequestSession.sessionId);

        if (!!this.privRecognizer.sessionStarted) {
            this.privRecognizer.sessionStarted(this.privRecognizer, sessionStartEventArgs);
        }

        void this.receiveMessage();
        const audioSendPromise = this.sendAudio(audioNode);

        audioSendPromise.catch(async (error: unknown): Promise<void> => {
            if (this.privRequestSession.isRecognizing && this.canCreateConnection(recogNumber, false)) {
                const message: string = error instanceof Error ? error.message : typeof error === "string" ? error : "Audio upload failed.";
                await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.RuntimeError, message);
            }
        });

        return;
    }

    public stopRecognizing(): Promise<void> {
        this.privStopRequested = true;
        if (this.privStopPromise === undefined) {
            // sessionStopped can restart recognition before stop cleanup completes.
            // Every caller must wait for that cleanup before starting another session.
            this.privStopPromise = this.stopRecognizingImpl().finally((): void => {
                try {
                    if (!!this.privSuccessCallback) {
                        this.cancelRecognition(this.privRequestSession.sessionId, this.privRequestSession.requestId,
                            CancellationReason.EndOfStream, CancellationErrorCode.NoError, undefined);
                    }
                } finally {
                    this.privStopPromise = undefined;
                }
            });
        }
        return this.privStopPromise;
    }

    private async stopRecognizingImpl(): Promise<void> {
        if (this.privRequestSession.isRecognizing) {
            let stopFailed: boolean = false;
            try {
                await this.audioSource.turnOff();
                await this.sendFinalAudio();
                await this.privRequestSession.onStopRecognizing();
                this.privAudioUploadWait?.resolve();
                await this.privRequestSession.turnCompletionPromise;
            } catch (error) {
                stopFailed = true;
                throw error;
            } finally {
                const cleanup = async (): Promise<void> => {
                    try {
                        await this.privRequestSession.onStopRecognizing();
                    } finally {
                        try {
                            await this.privRequestSession.dispose();
                        } finally {
                            this.privAudioUploadWait?.resolve();
                            this.privCommitSender.reset("end of recognition");
                        }
                    }
                };
                if (stopFailed) {
                    try {
                        await cleanup();
                    } catch (cleanupError) {
                        Events.instance.onEvent(new BackgroundEvent(`Stop cleanup failed: ${String(cleanupError)}`));
                    }
                } else {
                    await cleanup();
                }
            }
        }
        return;
    }

    public async connect(): Promise<void> {
        await this.connectImpl(true);
        return Promise.resolve();
    }

    public connectAsync(cb?: (result?: any) => void, err?: (result?: any) => void): void {
        this.connectImpl(true).then((): void => {
            try {
                if (!!cb) {
                    cb();
                }
            } catch (e) {
                if (!!err) {
                    err(e);
                }
            }
        }, (reason: any): void => {
            try {
                if (!!err) {
                    err(reason);
                }
                /* eslint-disable no-empty */
            } catch (error) {
            }
        });
    }

    protected disconnectOverride: () => Promise<void> = undefined;

    public async disconnect(): Promise<void> {
        this.privStopRequested = true;
        await this.cancelRecognitionLocal(CancellationReason.Error,
            CancellationErrorCode.NoError,
            "Disconnecting");
        this.privRequestSession.onDisconnected();

        if (this.disconnectOverride !== undefined) {
            await this.disconnectOverride();
        }

        if (this.privConnectionPromise !== undefined) {
            try {
                await (await this.privConnectionPromise).dispose();
            } catch (error) {

            }
        }
        this.privConnectionPromise = undefined;
    }

    // Called when telemetry data is sent to the service.
    // Used for testing Telemetry capture.
    public static telemetryData: (json: string) => void;
    public static telemetryDataEnabled: boolean = true;

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    public sendMessage(message: string): Promise<void> {
        return;
    }

    public async sendNetworkMessage(path: string, payload: string | ArrayBuffer): Promise<void> {
        const type: MessageType = typeof payload === "string" ? MessageType.Text : MessageType.Binary;
        const contentType: string = typeof payload === "string" ? "application/json" : "";

        const connection: IConnection = await this.fetchConnection(true);
        return connection.send(new SpeechConnectionMessage(type, path, this.privRequestSession.requestId, contentType, payload));
    }

    public set activityTemplate(messagePayload: string) {
        this.privActivityTemplate = messagePayload;
    }

    public get activityTemplate(): string {
        return this.privActivityTemplate;
    }

    public set expectContentAssessmentResponse(value: boolean) {
        this.privExpectContentAssessmentResponse = value;
    }

    protected abstract processTypeSpecificMessages(
        connectionMessage: SpeechConnectionMessage,
        successCallback?: (e: SpeechRecognitionResult) => void,
        errorCallBack?: (e: string) => void): Promise<boolean>;

    protected async sendTelemetryData(): Promise<void> {
        const telemetryData = this.privRequestSession.getTelemetry();
        if (ServiceRecognizerBase.telemetryDataEnabled !== true ||
            this.privIsDisposed ||
            null === telemetryData) {
            return;
        }

        if (!!ServiceRecognizerBase.telemetryData) {
            try {
                ServiceRecognizerBase.telemetryData(telemetryData);
                /* eslint-disable no-empty */
            } catch { }
        }

        try {
            const connection: IConnection = await this.fetchConnection();
            await connection.send(new SpeechConnectionMessage(
                MessageType.Text,
                "telemetry",
                this.privRequestSession.requestId,
                "application/json",
                telemetryData));
        } catch {
            // Telemetry is best effort; a closing transport must not stop recognition.
        }
    }

    // Cancels recognition.
    protected abstract cancelRecognition(
        sessionId: string,
        requestId: string,
        cancellationReason: CancellationReason,
        errorCode: CancellationErrorCode,
        error: string): void;

    // Cancels recognition.
    protected async cancelRecognitionLocal(
        cancellationReason: CancellationReason,
        errorCode: CancellationErrorCode,
        error: string): Promise<void> {

        if (!!this.privRequestSession.isRecognizing || !!this.privSuccessCallback) {
            this.privStopRequested = true;
            await this.privRequestSession.onStopRecognizing();
            this.privAudioUploadWait?.resolve();

            this.cancelRecognition(
                this.privRequestSession.sessionId,
                this.privRequestSession.requestId,
                cancellationReason,
                errorCode,
                error);
        }
    }

    protected receiveMessageOverride: () => Promise<void> = undefined;

    protected async receiveMessage(): Promise<void> {
        const recogNumber = this.privRequestSession.recogNumber;
        try {
            if (this.privIsDisposed) {
                // We're done.
                return;
            }

            let connection: IConnection;
            let message: ConnectionMessage;
            try {
                connection = await this.fetchConnection();
                if (this.privIsDisposed || this.privRequestSession.recogNumber !== recogNumber) {
                    return;
                }
                message = await connection.read();
            } catch (error) {
                if (!this.privIsDisposed && this.privStopRequested &&
                    this.privRequestSession.recogNumber === recogNumber) {
                    this.privRequestSession.onDisconnected();
                    return;
                }
                if (connection !== undefined) {
                    return this.recoverReceiveMessage(connection, recogNumber, error);
                }
                if (!this.privIsDisposed && this.privRequestSession.isRecognizing &&
                    this.privRequestSession.recogNumber === recogNumber) {
                    await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.ConnectionFailure, String(error));
                }
                return;
            }

            if (this.privIsDisposed || this.privRequestSession.recogNumber !== recogNumber) {
                return;
            }

            if (this.receiveMessageOverride !== undefined) {
                return await this.receiveMessageOverride();
            }

            // indicates we are draining the queue and it came with no message;
            if (!message) {
                if (this.privStopRequested) {
                    this.privRequestSession.onDisconnected();
                    return;
                }
                return this.receiveMessage();
            }

            const connectionMessage = SpeechConnectionMessage.fromConnectionMessage(message);

            if (connectionMessage.requestId.toLowerCase() === this.privRequestSession.requestId.toLowerCase()) {
                if (this.privEnableReliableReconnect) {
                    // Capture the continuation token + per-stream resume offset (the offset header
                    // is turn-relative and gets rebased onto the session-absolute timeline).
                    this.privContinuationState.updateFromHeaders(
                        connectionMessage.additionalHeaders,
                        this.privRequestSession.currentTurnAudioOffset);

                    // Trim the replay buffer to the service-acknowledged offset so a reconnect
                    // resends only unacknowledged audio.
                    const acknowledgedOffset = this.privContinuationState.streamOffset;
                    if (acknowledgedOffset !== undefined) {
                        this.privRequestSession.onServiceAcknowledgedAudio(acknowledgedOffset);
                    }
                }
                switch (connectionMessage.path.toLowerCase()) {
                    case "turn.start":
                        this.privMustReportEndOfStream = true;
                        this.privRequestSession.onServiceTurnStartResponse();
                        if (this.privEnableReliableReconnect) {
                            // The reliable-reconnect service tag is delivered in the
                            // turn.start body under "$.context.serviceTag" (not a header).
                            let turnStartServiceTag: string | undefined;
                            try {
                                if (connectionMessage.textBody && connectionMessage.textBody.length > 0) {
                                    const turnStartBody = JSON.parse(connectionMessage.textBody) as { context?: { serviceTag?: string } };
                                    turnStartServiceTag = turnStartBody?.context?.serviceTag;
                                }
                            } catch {
                                turnStartServiceTag = undefined;
                            }
                            this.privContinuationState.onTurnStart(turnStartServiceTag);
                        }
                        break;

                    case "speech.startdetected":
                        const speechStartDetected: SpeechDetected = SpeechDetected.fromJSON(connectionMessage.textBody, this.serviceOffsetBase);
                        const speechStartEventArgs = new RecognitionEventArgs(speechStartDetected.Offset, this.privRequestSession.sessionId);
                        if (!!this.privRecognizer.speechStartDetected) {
                            this.privRecognizer.speechStartDetected(this.privRecognizer, speechStartEventArgs);
                        }
                        break;

                    case "speech.enddetected":
                        let json: string;
                        if (connectionMessage.textBody.length > 0) {
                            json = connectionMessage.textBody;
                        } else {
                            // If the request was empty, the JSON returned is empty.
                            json = "{ Offset: 0 }";
                        }
                        const speechStopDetected: SpeechDetected = SpeechDetected.fromJSON(json, this.serviceOffsetBase);
                        const speechStopEventArgs = new RecognitionEventArgs(speechStopDetected.Offset, this.privRequestSession.sessionId);
                        if (!!this.privRecognizer.speechEndDetected) {
                            this.privRecognizer.speechEndDetected(this.privRecognizer, speechStopEventArgs);
                        }
                        break;

                    case "turn.end":
                        this.privCommitSender.onTurnClosed("the turn ended");
                        await this.sendTelemetryData();
                        // Reliable reconnect: turn.end does NOT clear the continuation state; the
                        // token/offset/service tag persist for the session.
                        if (this.privRequestSession.isSpeechEnded && this.privMustReportEndOfStream) {
                            this.privMustReportEndOfStream = false;
                            await this.cancelRecognitionLocal(CancellationReason.EndOfStream, CancellationErrorCode.NoError, undefined);
                        }
                        const sessionStopEventArgs: SessionEventArgs = new SessionEventArgs(this.privRequestSession.sessionId);
                        await this.privRequestSession.onServiceTurnEndResponse(this.privRecognizerConfig.isContinuousRecognition);
                        this.privAudioUploadWait?.resolve();
                        if (!this.privRecognizerConfig.isContinuousRecognition || this.privRequestSession.isSpeechEnded || !this.privRequestSession.isRecognizing) {
                            if (!!this.privRecognizer.sessionStopped) {
                                this.privRecognizer.sessionStopped(this.privRecognizer, sessionStopEventArgs);
                            }
                            return;
                        } else {
                            try {
                                connection = await this.fetchConnection();
                                await this.sendPrePayloadJSON(connection);
                            } catch (error) {
                                return this.recoverReceiveMessage(connection, recogNumber, error);
                            }
                        }
                        break;

                    default:
                        const commitToken: number = InlineCommitSender.tokenFromMessage(connectionMessage);
                        if (!await this.processTypeSpecificMessages(connectionMessage)) {
                            // here are some messages that the derived class has not processed, dispatch them to connect class
                            if (!!this.privServiceEvents) {
                                this.serviceEvents.onEvent(new ServiceEvent(connectionMessage.path.toLowerCase(), connectionMessage.textBody));
                            }
                        }
                        // Inline commit: bookkeeping only; the result has already been delivered.
                        if (commitToken !== 0) {
                            this.privCommitSender.onAcknowledged(commitToken);
                        }
                }
            }
            if (this.privRequestSession.recogNumber === recogNumber) {
                return this.receiveMessage();
            }
        } catch (error) {
            if (!this.privIsDisposed && this.privRequestSession.recogNumber === recogNumber) {
                if (this.privStopRequested) {
                    this.privRequestSession.onDisconnected();
                } else if (this.privRequestSession.isRecognizing) {
                    await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.RuntimeError, String(error));
                }
            }
        }
    }

    private async recoverReceiveMessage(connection: IConnection, recogNumber: number, error: unknown): Promise<void> {
        const isCurrent = (): boolean => !this.privIsDisposed && !this.privStopRequested && this.privRequestSession.isRecognizing &&
            this.privRequestSession.recogNumber === recogNumber;
        if (!isCurrent()) {
            return;
        }
        const stopped = new Deferred<void>();
        const audioNodeId = this.privRequestSession.audioNodeId;
        const listener = this.privAudioSource.events.attach((event: AudioSourceEvent): void => {
            if (event instanceof AudioStreamNodeDetachedEvent && event.audioNodeId === audioNodeId) {
                stopped.resolve();
            }
        });
        try {
            await this.recoverFromConnectionFailure(connection, recogNumber, error, stopped.promise, "Receive message failed");
        } finally {
            await listener.detach();
        }
        if (isCurrent()) {
            return this.receiveMessage();
        }
    }

    private updateSpeakerDiarizationAudioOffset(): void {
        const bytesSent: number = this.privRequestSession.recognitionBytesSent;
        const audioOffsetMs: number = this.privAverageBytesPerMs !== 0 ? bytesSent / this.privAverageBytesPerMs : 0;
        this.privSpeechContext.setSpeakerDiarizationAudioOffsetMs(audioOffsetMs);
    }

    // The stream id tagged onto outgoing audio messages when reliable reconnect is enabled.
    // Undefined disables the X-StreamId header, preserving legacy behavior.
    private get audioStreamId(): string | undefined {
        return this.privEnableReliableReconnect ? this.privContinuationState.defaultStreamId : undefined;
    }

    protected get serviceOffsetBase(): number {
        return this.privEnableReliableReconnect ? 0 : this.privRequestSession.currentTurnAudioOffset;
    }

    // Injects the reliable-reconnect sections into speech.context: the audio.streams marker
    // (always present) and the continuation section (only when resuming an interrupted turn).
    private applyReconnectContinuation(): void {
        const context = this.privSpeechContext.getContext();
        context.audio = this.privContinuationState.buildAudioStreamsMetadata();

        const continuation = this.privContinuationState.buildContinuationContext();
        if (continuation !== undefined) {
            context.continuation = continuation;
        } else {
            delete context.continuation;
        }
    }

    protected sendSpeechContext(connection: IConnection, generateNewRequestId: boolean): Promise<void> {
        if (this.privEnableSpeakerId) {
            this.updateSpeakerDiarizationAudioOffset();
        }

        if (this.privEnableReliableReconnect) {
            this.applyReconnectContinuation();
        }

        const speechContextJson = this.speechContext.toJSON();
        if (generateNewRequestId) {
            // Inline commit: a new request id starts a new turn, which opens with its wave header.
            this.privCommitSender.onNewTurn();
            this.privRequestSession.onSpeechContext();
        }

        if (speechContextJson) {
            return connection.send(new SpeechConnectionMessage(
                MessageType.Text,
                "speech.context",
                this.privRequestSession.requestId,
                "application/json",
                speechContextJson));
        }
        return;
    }

    protected sendPrePayloadJSONOverride: (connection: IConnection) => Promise<void> = undefined;

    protected setupTranslationWithLanguageId(): void {
        const targetLanguages: string = this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_TranslationToLanguages, undefined);
        const hasLanguageId = this.privRecognizerConfig.autoDetectSourceLanguages !== undefined;

        if (targetLanguages !== undefined && hasLanguageId) {
            // Configure phraseOutput for translation + language ID scenario
            this.privSpeechContext.getContext().phraseOutput = {
                interimResults: {
                    resultType: ResultType.None
                },
                phraseResults: {
                    resultType: PhraseResultOutputType.None
                }
            };

            // Handle custom language models and voice mapping
            const translationContext = this.privSpeechContext.getContext().translation;
            if (translationContext) {
                const customModels = this.privRecognizerConfig.sourceLanguageModels;
                if (customModels !== undefined && customModels.length > 0) {
                    const phraseDetection = this.privSpeechContext.getContext().phraseDetection || {};
                    phraseDetection.customModels = customModels;
                    this.privSpeechContext.getContext().phraseDetection = phraseDetection;
                }

                const translationVoice = this.privRecognizerConfig.parameters.getProperty(
                    PropertyId.SpeechServiceConnection_TranslationVoice, undefined);

                if (translationVoice !== undefined) {
                    // Update translation actions for synthesis
                    translationContext.onSuccess = { action: NextTranslationAction.Synthesize };
                    translationContext.onPassthrough = { action: NextTranslationAction.Synthesize };
                }
            }
        }
    }

    protected noOp(): Promise<void> {
        // operation not supported
        return;
    }

    // Encapsulated for derived service recognizers that need to send additional JSON
    protected async sendPrePayloadJSON(connection: IConnection, generateNewRequestId: boolean = true): Promise<void> {
        if (this.sendPrePayloadJSONOverride !== undefined) {
            return this.sendPrePayloadJSONOverride(connection);
        }

        await this.sendSpeechContext(connection, generateNewRequestId);
        await this.sendWaveHeader(connection);
        return;
    }

    protected async sendWaveHeader(connection: IConnection): Promise<void> {
        const format: AudioStreamFormatImpl = await this.audioSource.format;
        // this.writeBufferToConsole(format.header);
        const sendPromise: Promise<void> = connection.send(new SpeechConnectionMessage(
            MessageType.Binary,
            "audio",
            this.privRequestSession.requestId,
            "audio/x-wav",
            format.header,
            this.audioStreamId
        ));

        // Inline commit: the turn is now open; release a commit held until this point. It is
        // queued on the connection after the header.
        this.privCommitSender.onTurnAudioStarted(connection);

        return sendPromise;
    }

    // Inline commit: whether this recognizer type sends commits; others discard them with a
    // log. Enabled for SpeechRecognizer, TranslationRecognizer and ConversationTranscriber.
    protected get supportsInlineCommit(): boolean {
        return false;
    }

    // Inline commit: handles a commit marker read from the audio stream.
    private onCommitMarkerRead(marker: ICommitMarker, connection: IConnection, startRecogNumber: number, offsetBytes: number): void {
        if (marker.discarded) {
            InlineCommitTracker.log(`skipping commit token=${marker.token} discarded at end of audio`, EventType.Debug);
            return;
        }

        // The marker has left the stream, so it belongs to this session whatever happens next.
        marker.delivered = true;

        // Read by this session, but recognition stopped before it was handled (the read was
        // already complete). The session is ending, so the commit is discarded, as a commit
        // still pending at teardown is. Commits not yet read stay in the stream for the next
        // reader; reads still waiting at stop are cancelled (see the push stream's detach).
        if (!this.privRequestSession.isRecognizing || this.privRequestSession.recogNumber !== startRecogNumber) {
            InlineCommitTracker.log(`discarding commit token=${marker.token}: read as recognition stopped`, EventType.Warning);
            return;
        }

        if (!this.supportsInlineCommit) {
            InlineCommitTracker.log(`discarding commit token=${marker.token}: inline commit is not supported by this recognizer type`, EventType.Warning);
            return;
        }

        this.privCommitSender.onCommitRead(connection, marker.token, marker.channelId, offsetBytes);
    }

    protected postConnectImplOverride: (connection: Promise<IConnection>, allowConnectionWhileStopped?: boolean) => Promise<IConnection> = undefined;

    private canCreateConnection(recogNumber: number, allowConnectionWhileStopped: boolean): boolean {
        return !this.privIsDisposed &&
            (allowConnectionWhileStopped || (!this.privStopRequested && this.privRequestSession.recogNumber === recogNumber));
    }

    private reconnect(connectionPromise: Promise<IConnection>, recogNumber: number, allowConnectionWhileStopped: boolean): Promise<IConnection> {
        if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
            return Promise.reject(new Error("Recognition has stopped"));
        }
        if (this.privConnectionPromise !== connectionPromise) {
            return this.connectImpl(allowConnectionWhileStopped);
        }
        this.privConnectionId = null;
        this.privConnectionPromise = undefined;
        return this.connectImpl(allowConnectionWhileStopped);
    }

    // Establishes a websocket connection to the end point.
    protected connectImpl(allowConnectionWhileStopped: boolean = false): Promise<IConnection> {
        const recogNumber: number = this.privRequestSession.recogNumber;
        if (this.privConnectionPromise !== undefined) {
            const connectionPromise: Promise<IConnection> = this.privConnectionPromise;
            return connectionPromise.then((connection: IConnection): IConnection | Promise<IConnection> => {
                if (this.privIsDisposed || (!allowConnectionWhileStopped && this.privRequestSession.recogNumber !== recogNumber)) {
                    throw new Error("Recognition has stopped");
                }
                if (connection.state() === ConnectionState.Disconnected) {
                    return this.reconnect(connectionPromise, recogNumber, allowConnectionWhileStopped);
                }
                return connection;
            }, (): Promise<IConnection> => this.reconnect(connectionPromise, recogNumber, allowConnectionWhileStopped));
        }

        if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
            return Promise.reject(new Error("Recognition has stopped"));
        }
        this.privConnectionPromise = this.retryableConnect(recogNumber, allowConnectionWhileStopped);

        // Attach an empty handler to allow the promise to run in the background while
        // other startup events happen. It'll eventually be awaited on.
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        this.privConnectionPromise.catch((): void => { });

        if (this.postConnectImplOverride !== undefined) {
            return this.postConnectImplOverride(this.privConnectionPromise, allowConnectionWhileStopped);
        }

        return this.privConnectionPromise;
    }

    protected configConnectionOverride: (connection: IConnection) => Promise<IConnection> = undefined;
    protected handleSpeechPhraseMessage: (textBody: string) => Promise<void> = undefined;
    protected handleSpeechHypothesisMessage: (textBody: string) => void = undefined;

    protected sendSpeechServiceConfig(connection: IConnection, requestSession: RequestSession, SpeechServiceConfigJson: string): Promise<void> {
        requestSession.onSpeechContext();
        // filter out anything that is not required for the service to work.
        if (ServiceRecognizerBase.telemetryDataEnabled !== true) {
            const withTelemetry: { context: { system: string } } = JSON.parse(SpeechServiceConfigJson) as { context: { system: string } };

            const replacement: any = {
                context: {
                    system: withTelemetry.context.system,
                },
            };

            SpeechServiceConfigJson = JSON.stringify(replacement);
        }

        if (this.privRecognizerConfig.parameters.getProperty("f0f5debc-f8c9-4892-ac4b-90a7ab359fd2", "false").toLowerCase() === "true") {
            const json: { context: { DisableReferenceChannel: string; MicSpec: string } } = JSON.parse(SpeechServiceConfigJson) as { context: { DisableReferenceChannel: string; MicSpec: string } };
            json.context.DisableReferenceChannel = "True";
            json.context.MicSpec = "1_0_0";
            SpeechServiceConfigJson = JSON.stringify(json);
        }

        if (SpeechServiceConfigJson) {
            return connection.send(new SpeechConnectionMessage(
                MessageType.Text,
                "speech.config",
                requestSession.requestId,
                "application/json",
                SpeechServiceConfigJson));
        }

        return;
    }

    protected async fetchConnection(allowConnectionWhileStopped: boolean = false): Promise<IConnection> {
        const recogNumber: number = this.privRequestSession.recogNumber;
        if (this.privConnectionConfigurationPromise !== undefined) {
            const configurationPromise: Promise<IConnection> = this.privConnectionConfigurationPromise;
            return configurationPromise.then((connection: IConnection): IConnection | Promise<IConnection> => {
                if (this.privIsDisposed || (!allowConnectionWhileStopped && this.privRequestSession.recogNumber !== recogNumber)) {
                    throw new Error("Recognition has stopped");
                }
                if (connection.state() === ConnectionState.Disconnected) {
                    if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                        throw new Error("Recognition has stopped");
                    }
                    if (this.privConnectionConfigurationPromise === configurationPromise) {
                        this.privConnectionConfigurationPromise = undefined;
                    }
                    return this.fetchConnection(allowConnectionWhileStopped);
                }
                return connection;
            }, (error: unknown): Promise<IConnection> => {
                if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                    return Promise.reject(error);
                }
                if (this.privConnectionConfigurationPromise === configurationPromise) {
                    this.privConnectionConfigurationPromise = undefined;
                }
                return this.fetchConnection(allowConnectionWhileStopped);
            });
        }

        if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
            throw new Error("Recognition has stopped");
        }
        this.privConnectionConfigurationPromise = this.configureConnection(allowConnectionWhileStopped);
        return await this.privConnectionConfigurationPromise;
    }

    protected async sendAudio(audioStreamNode: IAudioStreamNode): Promise<void> {
        const startRecogNumber: number = this.privRequestSession.recogNumber;
        this.privAudioUploadWait?.resolve();
        const audioFormat: AudioStreamFormatImpl = await this.audioSource.format;
        this.privAverageBytesPerMs = audioFormat.avgBytesPerSec / 1000;
        // The time we last sent data to the service.
        let nextSendTime: number = Date.now();

        // Max amount to send before we start to throttle
        const fastLaneSizeMs: string = this.privRecognizerConfig.parameters.getProperty("SPEECH-TransmitLengthBeforThrottleMs", "5000");
        const maxSendUnthrottledBytes: number = audioFormat.avgBytesPerSec / 1000 * parseInt(fastLaneSizeMs, 10);

        // Inline commit: byte positions for placing commits come from the replayable node.
        const replayNode: ReplayableAudioNode = audioStreamNode instanceof ReplayableAudioNode ? audioStreamNode : undefined;
        let lastReplaySerial: number = replayNode !== undefined ? replayNode.replaySerial : 0;

        // Inline commit: audio is being replayed (new connection or new turn). Re-place pending
        // commits relative to the replayed audio; those at its start go first. Checked before
        // each read and again after it, because a replay can be requested while a read is
        // waiting for data, and that read then returns replayed audio.
        const handleReplay = (connection: IConnection): void => {
            if (replayNode !== undefined && replayNode.replaySerial !== lastReplaySerial) {
                lastReplaySerial = replayNode.replaySerial;
                this.privCommitSender.onReplay(connection, replayNode.replayStartBytes);
            }
        };

        const readAndUploadCycle = async (): Promise<void> => {
            // Drain buffered audio during turnOff; fetchConnection cannot reconnect after stop.
            if (!this.privIsDisposed &&
                this.privRequestSession.isRecognizing &&
                this.privRequestSession.recogNumber === startRecogNumber) {

                const connection: IConnection = await this.fetchConnection();

                // Recognition may have stopped while connecting. Do not read then: the read would
                // take data meant for the next recognition.
                if (this.privIsDisposed ||
                    !this.privRequestSession.isRecognizing ||
                    this.privRequestSession.recogNumber !== startRecogNumber) {
                    return;
                }

                handleReplay(connection);

                const audioStreamChunk: IStreamChunk<ArrayBuffer> = await audioStreamNode.read();
                if (this.privIsDisposed ||
                    !this.privRequestSession.isRecognizing ||
                    this.privRequestSession.recogNumber !== startRecogNumber) {
                    return;
                }

                handleReplay(connection);

                // Inline commit: a commit marker carries no audio and is not end of stream.
                if (!!audioStreamChunk && !!audioStreamChunk.commit) {
                    this.onCommitMarkerRead(audioStreamChunk.commit, connection, startRecogNumber,
                        replayNode !== undefined ? replayNode.bufferedBytes : 0);
                    return readAndUploadCycle();
                }

                let payload: ArrayBuffer;
                let sendDelay: number;

                if (!audioStreamChunk || audioStreamChunk.isEnd) {
                    payload = null;
                    sendDelay = 0;
                } else {
                    payload = audioStreamChunk.buffer;

                    this.privRequestSession.onAudioSent(payload.byteLength);

                    if (maxSendUnthrottledBytes >= this.privRequestSession.bytesSent) {
                        sendDelay = 0;
                    } else {
                        sendDelay = Math.max(0, nextSendTime - Date.now());
                    }
                }

                if (0 !== sendDelay) {
                    await this.delay(sendDelay);
                }

                if (payload !== null) {
                    nextSendTime = Date.now() + (payload.byteLength * 1000 / (audioFormat.avgBytesPerSec * 2));
                }

                // Are we still alive?
                if (!this.privIsDisposed && (payload !== null || !this.privStopRequested) &&
                    this.privRequestSession.isRecognizing &&
                    this.privRequestSession.recogNumber === startRecogNumber) {
                    if (payload === null && !this.privIsLiveAudio) {
                        this.privRequestSession.onSpeechEnded();
                        const sendPromise: Promise<void> = Promise.resolve().then((): Promise<void> => {
                            if (this.privIsDisposed || this.privStopRequested || !this.privRequestSession.isRecognizing ||
                                this.privRequestSession.recogNumber !== startRecogNumber) {
                                return;
                            }
                            return connection.send(new SpeechConnectionMessage(
                                MessageType.Binary, "audio", this.privRequestSession.requestId, null, null, this.audioStreamId));
                        });
                        await this.waitForConnectionCloseOrRecognitionEnd(connection, startRecogNumber, audioStreamNode.id(), sendPromise);
                        return readAndUploadCycle();
                    }

                    connection.send(
                        new SpeechConnectionMessage(MessageType.Binary, "audio", this.privRequestSession.requestId, null, payload, this.audioStreamId)
                    ).catch((): void => {
                        // EOF does not complete recognition: a failed transport must still replay
                        // the unacknowledged audio and EOF on its replacement connection.
                        if (!this.privStopRequested && this.privRequestSession.recogNumber === startRecogNumber &&
                            !this.privRequestSession.isSpeechEnded) {
                            // eslint-disable-next-line @typescript-eslint/no-empty-function
                            this.privRequestSession.onServiceTurnEndResponse(this.privRecognizerConfig.isContinuousRecognition).catch((): void => { });
                        }
                    });

                    // Inline commit: re-send pending commits that the audio sent so far has reached.
                    if (payload !== null && replayNode !== undefined) {
                        this.privCommitSender.onAudioSent(connection, replayNode.lastReadEndBytes);
                    }

                    if (payload !== null) {
                        // this.writeBufferToConsole(payload);
                        // Regardless of success or failure, schedule the next upload.
                        // If the underlying connection was broken, the next cycle will
                        // get a new connection and re-transmit missing audio automatically.
                        return readAndUploadCycle();
                    }
                }
            }
        };

        return readAndUploadCycle();
    }

    private async waitForConnectionCloseOrRecognitionEnd(connection: IConnection, recogNumber: number, audioNodeId: string, sendPromise: Promise<void>): Promise<void> {
        const wakeup: Deferred<void> = new Deferred<void>();
        const listener = connection.events.attach((event: ConnectionEvent): void => {
            if (event instanceof ConnectionClosedEvent) {
                wakeup.resolve();
            }
        });
        const audioListener = this.privAudioSource.events.attach((event: AudioSourceEvent): void => {
            if (event instanceof AudioStreamNodeDetachedEvent && event.audioNodeId === audioNodeId) {
                wakeup.resolve();
            }
        });
        this.privAudioUploadWait = wakeup;
        const sendCompletion: Promise<void> = sendPromise.then(
            (): Promise<void> => wakeup.promise,
            (error: unknown): Promise<void> => this.recoverFromConnectionFailure(connection, recogNumber, error, wakeup.promise, "EOF audio send failed"));
        try {
            // A close or terminal lifecycle transition may precede listener registration.
            if (connection.state() !== ConnectionState.Connected ||
                this.privIsDisposed ||
                this.privStopRequested ||
                !this.privRequestSession.isRecognizing ||
                this.privRequestSession.recogNumber !== recogNumber) {
                wakeup.resolve();
            }
            await Promise.race([wakeup.promise, sendCompletion]);
        } finally {
            if (this.privAudioUploadWait === wakeup) {
                this.privAudioUploadWait = undefined;
            }
            await listener.detach();
            await audioListener.detach();
        }
    }

    private async recoverFromConnectionFailure(connection: IConnection, recogNumber: number, error: unknown, stopped: Promise<void>, failureDescription: string): Promise<void> {
        const isCurrent = (): boolean => !this.privIsDisposed && !this.privStopRequested && this.privRequestSession.isRecognizing &&
            this.privRequestSession.recogNumber === recogNumber;
        if (!isCurrent() || connection.state() === ConnectionState.Disconnected) {
            return;
        }
        if (this.privRequestSession.numConnectionAttempts > this.privRecognizerConfig.maxRetryCount) {
            await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.ConnectionFailure,
                `${failureDescription}: ${String(error)}. Connection retry limit reached`);
            return;
        }

        const failedTransportCloseTimeoutMs: number = 5000;
        let timer: ReturnType<typeof setTimeout>;
        try {
            const deadline = new Promise<void>((_resolve: () => void, reject: (reason: Error) => void): void => {
                timer = setTimeout((): void => {
                    reject(new Error(`Failed transport did not close within ${failedTransportCloseTimeoutMs} ms`));
                }, failedTransportCloseTimeoutMs);
            });
            await Promise.race([connection.dispose(failureDescription), deadline, stopped]);
            if (isCurrent() && connection.state() !== ConnectionState.Disconnected) {
                throw new Error("Failed transport remained connected after close");
            }
        } catch (closeError) {
            if (isCurrent()) {
                await this.cancelRecognitionLocal(CancellationReason.Error, CancellationErrorCode.ConnectionFailure,
                    `${failureDescription}: ${String(error)}. Recovery failed: ${String(closeError)}`);
            }
        } finally {
            clearTimeout(timer);
        }
    }

    private async retryableConnect(recogNumber: number, allowConnectionWhileStopped: boolean): Promise<IConnection> {
        let isUnAuthorized: boolean = false;

        this.privAuthFetchEventId = createNoDashGuid();
        const sessionId: string = this.privRequestSession.sessionId;
        this.privConnectionId = (sessionId !== undefined) ? sessionId : createNoDashGuid();

        this.privRequestSession.onPreConnectionStart(this.privAuthFetchEventId, this.privConnectionId);
        let lastStatusCode: number = 0;
        let lastReason: string = "";

        while (this.privRequestSession.numConnectionAttempts <= this.privRecognizerConfig.maxRetryCount) {
            if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                throw new Error("Recognition has stopped");
            }
            this.privRequestSession.onRetryConnection();

            // Get the auth information for the connection. This is a bit of overkill for the current API surface, but leaving the plumbing in place to be able to raise a developer-customer
            // facing event when a connection fails to let them try and provide new auth information.
            const authPromise = isUnAuthorized ? this.privAuthentication.fetchOnExpiry(this.privAuthFetchEventId) : this.privAuthentication.fetch(this.privAuthFetchEventId);
            const auth: AuthInfo = await authPromise;
            if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                throw new Error("Recognition has stopped");
            }

            await this.privRequestSession.onAuthCompleted(false);
            if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                throw new Error("Recognition has stopped");
            }

            // Create the connection
            const connection: IConnection = await this.privConnectionFactory.create(this.privRecognizerConfig, auth, this.privConnectionId);
            if (!this.canCreateConnection(recogNumber, allowConnectionWhileStopped)) {
                await connection.dispose();
                throw new Error("Recognition has stopped");
            }
            // Attach the telemetry handlers.
            this.privRequestSession.listenForServiceTelemetry(connection.events);

            // Attach to the underlying event. No need to hold onto the detach pointers as in the event the connection goes away,
            // it'll stop sending events.
            connection.events.attach((event: ConnectionEvent): void => {
                this.connectionEvents.onEvent(event);
            });

            const response: ConnectionOpenResponse = await connection.open();
            // 200 == everything is fine.
            if (response.statusCode === 200) {
                await this.privRequestSession.onConnectionEstablishCompleted(response.statusCode);
                return Promise.resolve(connection);
            } else if (response.statusCode === 1006) {
                isUnAuthorized = true;
            }

            lastStatusCode = response.statusCode;
            lastReason = response.reason;
        }

        await this.privRequestSession.onConnectionEstablishCompleted(lastStatusCode, lastReason);
        return Promise.reject(`Unable to contact server. StatusCode: ${lastStatusCode}, ${this.privRecognizerConfig.parameters.getProperty(PropertyId.SpeechServiceConnection_Endpoint)} Reason: ${lastReason}`);
    }

    private delay(delayMs: number): Promise<void> {
        return new Promise<void>((resolve: () => void, reject: (error: Error) => void): number =>
            this.privSetTimeout((): void => resolve(), delayMs, reject));
    }

    private writeBufferToConsole(buffer: ArrayBuffer): void {
        let out: string = "Buffer Size: ";
        if (null === buffer) {
            out += "null";
        } else {
            const readView: Uint8Array = new Uint8Array(buffer);
            out += `${buffer.byteLength}\r\n`;
            for (let i: number = 0; i < buffer.byteLength; i++) {
                out += readView[i].toString(16).padStart(2, "0") + " ";
                if (((i + 1) % 16) === 0) {
                    // eslint-disable-next-line no-console
                    console.info(out);
                    out = "";
                }
            }
        }
        // eslint-disable-next-line no-console
        console.info(out);
    }

    private async sendFinalAudio(): Promise<void> {
        let connection: IConnection;
        try {
            connection = await this.privConnectionConfigurationPromise;
        } catch {
            this.privRequestSession.onDisconnected();
            return;
        }
        if (connection === undefined || connection.state() !== ConnectionState.Connected) {
            this.privRequestSession.onDisconnected();
            return;
        }
        await connection.send(new SpeechConnectionMessage(MessageType.Binary, "audio", this.privRequestSession.requestId, null, null, this.audioStreamId));
        return;
    }

    // Takes an established websocket connection to the endpoint and sends speech configuration information.
    private async configureConnection(allowConnectionWhileStopped: boolean = false): Promise<IConnection> {
        const recogNumber: number = this.privRequestSession.recogNumber;
        const connection: IConnection = await this.connectImpl(allowConnectionWhileStopped);
        if (this.privIsDisposed || (!allowConnectionWhileStopped && this.privRequestSession.recogNumber !== recogNumber)) {
            throw new Error("Recognition has stopped");
        }
        // Inline commit: a turn on a new connection opens with its wave header. A held commit
        // is dropped; it is still pending and re-sent with the replayed audio if applicable.
        this.privCommitSender.onTurnClosed("the connection was replaced");
        if (this.configConnectionOverride !== undefined) {
            return this.configConnectionOverride(connection);
        }
        await this.sendSpeechServiceConfig(connection, this.privRequestSession, this.privRecognizerConfig.SpeechServiceConfig.serialize());
        await this.sendPrePayloadJSON(connection, false);
        return connection;
    }
}
