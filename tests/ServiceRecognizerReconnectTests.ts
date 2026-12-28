// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as sdk from "../microsoft.cognitiveservices.speech.sdk";
import { WebsocketMessageAdapter } from "../src/common.browser/WebsocketMessageAdapter";
import { AuthInfo, IAuthentication } from "../src/common.speech/Exports";
import { WebsocketMessageFormatter } from "../src/common.speech/WebsocketMessageFormatter";
import { ConnectionMessage } from "../src/common/ConnectionMessage";
import { IConnection } from "../src/common/IConnection";
import { Deferred } from "../src/common/Promise";
import { RawWebsocketMessage } from "../src/common/RawWebsocketMessage";
import type { ClientOptions } from "ws";

jest.mock("ws", () => ({
    __esModule: true,
    default: jest.fn((uri: string, options: ClientOptions): ControlledWebSocket => new ControlledWebSocket(uri, options)),
}));

type RecognizerKind = "speech" | "conversation";
type TestRecognizer = sdk.SpeechRecognizer | sdk.ConversationTranscriber;

class ControlledWebSocket {
    public static instances: ControlledWebSocket[] = [];
    public static onCreate: (socket: ControlledWebSocket, index: number) => void;
    public readonly OPEN: number = 1;
    public readyState: number = 0;
    public binaryType: string = "arraybuffer";
    public autoClose: boolean = false;
    public failOpen: boolean = false;
    public holdOpen: boolean = false;
    public sent: (string | ArrayBuffer)[] = [];
    public onopen: () => void;
    public onmessage: (event: { data: string | ArrayBuffer }) => void;
    public onclose: (event: { code: number; reason: string; wasClean: boolean }) => void;
    public readonly on = jest.fn();

    public constructor(public readonly uri: string, public readonly options?: ClientOptions) {
        const index = ControlledWebSocket.instances.push(this) - 1;
        ControlledWebSocket.onCreate?.(this, index);
        queueMicrotask((): void => {
            if (!this.holdOpen) {
                this.releaseOpen();
            }
        });
    }

    public releaseOpen(): void {
        if (this.readyState !== 0) {
            return;
        }
        if (this.failOpen) {
            this.releaseClose(1006);
        } else {
            this.readyState = this.OPEN;
            this.onopen();
        }
    }

    public get contextFrame(): string {
        const frame = this.sent.filter((message: string | ArrayBuffer): message is string =>
            typeof message === "string" && /(?:^|\r\n)path: speech\.context\r\n/i.test(message)).pop();
        if (frame === undefined) {
            throw new Error("The SDK has not sent speech.context");
        }
        return frame;
    }

    public get requestId(): string {
        return /(?:^|\r\n)x-requestid: *([^\r\n]+)/i.exec(this.contextFrame)[1];
    }

    public send(message: string | ArrayBuffer): void {
        if (this.readyState !== this.OPEN) {
            throw new Error("WebSocket is not open");
        }
        this.sent.push(message);
    }

    public close(): void {
        if (this.readyState === 3) {
            return;
        }
        this.readyState = 2;
        if (this.autoClose) {
            queueMicrotask((): void => this.releaseClose(1000));
        }
    }

    public releaseClose(code: number): void {
        if (this.readyState !== 3) {
            this.readyState = 3;
            this.onclose({ code, reason: "controlled transport close", wasClean: code === 1000 });
        }
    }

    public receive(path: string, body: object | string = {}): void {
        this.onmessage({
            data: `Path: ${path}\r\nX-RequestId: ${this.requestId}\r\nContent-Type: application/json\r\n\r\n` +
                (typeof body === "string" ? body : JSON.stringify(body))
        });
    }
}

interface RecognitionHarness {
    recognizer: TestRecognizer;
    config: sdk.SpeechConfig;
    stream: sdk.PushAudioInputStream;
    hypotheses: string[];
    results: string[];
    speakers: string[];
    sessions: string[];
    canceled: { reason: sdk.CancellationReason; errorCode: sdk.CancellationErrorCode; errorDetails: string }[];
    start: () => Promise<void>;
    stop: () => Promise<void>;
    close: () => Promise<void>;
}

interface SingleShotHarness extends RecognitionHarness {
    singleShotResults: sdk.SpeechRecognitionResult[];
    singleShotErrors: string[];
}

interface OperationOutcome {
    completed: boolean;
    error?: unknown;
}

const flushAsyncWork = async (): Promise<void> => {
    for (let i = 0; i < 1000; i++) {
        await Promise.resolve();
    }
};

const callbackPromise = (operation: (done: () => void, error: (message: string) => void) => void): Promise<void> =>
    new Promise<void>((resolve: () => void, reject: (error: Error) => void): void =>
        operation(resolve, (message: string): void => reject(new Error(message))));

const observeCompletion = (operation: Promise<void>): OperationOutcome => {
    const outcome: OperationOutcome = { completed: false };
    void operation.then((): void => {
        outcome.completed = true;
    }, (error: unknown): void => {
        outcome.error = error;
        outcome.completed = true;
    });
    return outcome;
};

describe("Service recognizer receive recovery", (): void => {
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    const originalTelemetry = sdk.Recognizer.telemetryEnabled;
    let harnesses: RecognitionHarness[];
    let pendingReleases: (() => void)[];

    beforeAll((): void => {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: ControlledWebSocket });
    });

    afterAll((): void => {
        if (originalWebSocket) {
            Object.defineProperty(globalThis, "WebSocket", originalWebSocket);
        } else {
            delete (globalThis as { WebSocket?: unknown }).WebSocket;
        }
    });

    beforeEach((): void => {
        ControlledWebSocket.instances = [];
        ControlledWebSocket.onCreate = undefined;
        sdk.Recognizer.enableTelemetry(true);
        harnesses = [];
        pendingReleases = [];
    });

    afterEach(async (): Promise<void> => {
        jest.restoreAllMocks();
        ControlledWebSocket.onCreate = (socket: ControlledWebSocket): void => {
            socket.autoClose = true;
        };
        for (const release of pendingReleases) {
            release();
        }
        for (const socket of ControlledWebSocket.instances) {
            socket.autoClose = true;
            if (socket.holdOpen) {
                socket.releaseOpen();
            }
        }
        for (const harness of harnesses) {
            await (harness.recognizer.internalData as { dispose: (reason: string) => Promise<void> }).dispose("test cleanup");
            harness.stream.close();
            harness.config.close();
        }
        await flushAsyncWork();
        sdk.Recognizer.enableTelemetry(originalTelemetry);
        jest.useRealTimers();
    });

    const createHarness = (kind: RecognizerKind, retryCount: number | "default" = 1,
        config = sdk.SpeechConfig.fromEndpoint(new URL("wss://localhost/speech/recognition/conversation/cognitiveservices/v1"), "offline-test-key")): RecognitionHarness => {
        config.speechRecognitionLanguage = "en-US";
        config.outputFormat = sdk.OutputFormat.Simple;
        config.setProperty("Recognizer_StopTimeoutMs", "100");
        if (retryCount !== "default") {
            config.setProperty("SPEECH-Error-MaxRetryCount", String(retryCount));
        }
        const stream = sdk.AudioInputStream.createPushStream();
        const audio = sdk.AudioConfig.fromStreamInput(stream);
        const hypotheses: string[] = [];
        const results: string[] = [];
        const speakers: string[] = [];
        let recognizer: TestRecognizer;
        let start: () => Promise<void>;
        let stop: () => Promise<void>;

        if (kind === "speech") {
            const speech = new sdk.SpeechRecognizer(config, audio);
            speech.recognizing = (_sender: sdk.SpeechRecognizer, event: sdk.SpeechRecognitionEventArgs): void => {
 hypotheses.push(event.result.text);
};
            speech.recognized = (_sender: sdk.SpeechRecognizer, event: sdk.SpeechRecognitionEventArgs): void => {
 results.push(event.result.text);
};
            recognizer = speech;
            start = (): Promise<void> => callbackPromise((done: () => void, error: (message: string) => void): void => speech.startContinuousRecognitionAsync(done, error));
            stop = (): Promise<void> => callbackPromise((done: () => void, error: (message: string) => void): void => speech.stopContinuousRecognitionAsync(done, error));
        } else {
            const conversation = new sdk.ConversationTranscriber(config, audio);
            conversation.transcribing = (_sender: sdk.ConversationTranscriber, event: sdk.ConversationTranscriptionEventArgs): void => {
 hypotheses.push(event.result.text);
};
            conversation.transcribed = (_sender: sdk.ConversationTranscriber, event: sdk.ConversationTranscriptionEventArgs): void => {
                results.push(event.result.text);
                speakers.push(event.result.speakerId);
            };
            recognizer = conversation;
            start = (): Promise<void> => callbackPromise((done: () => void, error: (message: string) => void): void => conversation.startTranscribingAsync(done, error));
            stop = (): Promise<void> => callbackPromise((done: () => void, error: (message: string) => void): void => conversation.stopTranscribingAsync(done, error));
        }
        const harness: RecognitionHarness = {
            recognizer, config, stream, hypotheses, results, speakers, start, stop,
            close: (): Promise<void> => callbackPromise((done: () => void, error: (message: string) => void): void => recognizer.close(done, error)),
            sessions: [],
            canceled: []
        };
        recognizer.sessionStarted = (_sender: sdk.Recognizer, event: sdk.SessionEventArgs): void => {
 harness.sessions.push(event.sessionId);
};
        recognizer.canceled = (_sender: sdk.Recognizer, event: sdk.SpeechRecognitionCanceledEventArgs | sdk.ConversationTranscriptionCanceledEventArgs): void => {
            harness.canceled.push(event);
        };
        harnesses.push(harness);
        return harness;
    };

    const startRecognition = async (kind: RecognizerKind, retryCount: number | "default" = 1, config?: sdk.SpeechConfig): Promise<RecognitionHarness> => {
        const harness = createHarness(kind, retryCount, config);
        harness.stream.write(new ArrayBuffer(3200));
        await harness.start();
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(1);
        const first = ControlledWebSocket.instances[0];
        first.receive("turn.start");
        first.receive("speech.hypothesis", { Text: "before", Offset: 0, Duration: 1000000, SpeakerId: "speaker-1" });
        await flushAsyncWork();
        expect(harness.hypotheses).toEqual(["before"]);
        return harness;
    };

    const startSingleShot = async (retryCount: number | "default", onComplete?: () => void): Promise<SingleShotHarness> => {
        const harness: SingleShotHarness = {
            ...createHarness("speech", retryCount),
            singleShotResults: [],
            singleShotErrors: []
        };
        harness.stream.write(new ArrayBuffer(3200));
        (harness.recognizer as sdk.SpeechRecognizer).recognizeOnceAsync((result: sdk.SpeechRecognitionResult): void => {
            harness.singleShotResults.push(result);
            onComplete?.();
        }, (error: string): void => {
            harness.singleShotErrors.push(error);
            onComplete?.();
        });
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(1);
        const first = ControlledWebSocket.instances[0];
        first.receive("turn.start");
        first.receive("speech.hypothesis", { Text: "before", Offset: 0, Duration: 1000000 });
        await flushAsyncWork();
        expect(harness.hypotheses).toEqual(["before"]);
        return harness;
    };

    const finishReplacementTurn = async (socket: ControlledWebSocket): Promise<void> => {
        socket.receive("turn.start");
        socket.receive("speech.hypothesis", { Text: "after", Offset: 0, Duration: 1000000, SpeakerId: "speaker-1" });
        socket.receive("speech.phrase", {
            RecognitionStatus: "Success", DisplayText: "after", Offset: 0, Duration: 1000000, SpeakerId: "speaker-1"
        });
        await flushAsyncWork();
    };

    const failNextTransportRead = (socket: ControlledWebSocket): void => {
        jest.spyOn(WebsocketMessageAdapter.prototype, "read").mockRejectedValueOnce(new Error("controlled transport read failure"));
        socket.receive("speech.startdetected", { Offset: 0 });
    };

    test.each([
        { retryCount: "default", finalPhrase: false },
        { retryCount: 0, finalPhrase: false },
        { retryCount: 0, finalPhrase: true }
    ] as const)("completes a single-shot after stop timeout, retries=$retryCount, phrase=$finalPhrase",
        async ({ retryCount, finalPhrase }: { retryCount: number | "default"; finalPhrase: boolean }): Promise<void> => {
            jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
            const harness = await startSingleShot(retryCount);
            const first = ControlledWebSocket.instances[0];
            if (finalPhrase) {
                first.receive("speech.phrase", {
                    RecognitionStatus: "Success", DisplayText: "final", Offset: 0, Duration: 1000000
                });
                await flushAsyncWork();
            }
            const stopped = observeCompletion(harness.stop());
            await flushAsyncWork();
            await jest.advanceTimersByTimeAsync(100);
            first.releaseClose(1000);
            await flushAsyncWork();
            const closed = observeCompletion(harness.close());
            await flushAsyncWork();

            expect(harness.singleShotResults).toEqual([]);
            expect(harness.singleShotErrors).toEqual([expect.stringContaining("Stop operation timed out after 100ms")]);
            expect(stopped.completed).toBe(true);
            expect(stopped.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
            expect(closed).toEqual({ completed: true });
            expect(ControlledWebSocket.instances).toHaveLength(1);
        });

    test("shares timeout disconnect with concurrent close", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startSingleShot("default");
        const first = ControlledWebSocket.instances[0];
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        await jest.advanceTimersByTimeAsync(100);
        const closed = observeCompletion(harness.close());
        await flushAsyncWork();

        expect(first.readyState).toBe(2);
        expect(stopped.completed).toBe(false);
        expect(closed.completed).toBe(false);
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([]);

        first.releaseClose(1000);
        await flushAsyncWork();
        expect(stopped.completed).toBe(true);
        expect(stopped.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
        expect(closed.completed).toBe(true);
        expect(closed.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([expect.stringContaining("Stop operation timed out after 100ms")]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test("waits for forced cleanup before callback-driven restart", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        let restarted: OperationOutcome;
        const harness: SingleShotHarness = await startSingleShot("default", (): void => {
            harness.stream.write(new ArrayBuffer(3200));
            restarted = observeCompletion(harness.start());
        });
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        await jest.advanceTimersByTimeAsync(100);
        const first = ControlledWebSocket.instances[0];
        expect(first.readyState).toBe(2);
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([]);
        expect(restarted).toBeUndefined();
        expect(ControlledWebSocket.instances).toHaveLength(1);

        first.releaseClose(1000);
        await flushAsyncWork();
        expect(stopped.completed).toBe(true);
        expect(stopped.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([expect.stringContaining("Stop operation timed out after 100ms")]);
        expect(restarted).toEqual({ completed: true });
        expect(ControlledWebSocket.instances).toHaveLength(2);
        await finishReplacementTurn(ControlledWebSocket.instances[1]);
        expect(harness.hypotheses).toEqual(["before", "after"]);
        expect(harness.sessions).toHaveLength(2);
        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.NoError);
    });

    test("completes a single-shot when close initiates shutdown", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startSingleShot("default");
        const closed = observeCompletion(harness.close());
        await flushAsyncWork();
        await jest.advanceTimersByTimeAsync(100);
        const first = ControlledWebSocket.instances[0];
        expect(first.readyState).toBe(2);
        expect(closed.completed).toBe(false);
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([]);

        first.releaseClose(1000);
        await flushAsyncWork();
        expect(closed.completed).toBe(true);
        expect(closed.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
        expect(harness.singleShotResults).toEqual([]);
        expect(harness.singleShotErrors).toEqual([expect.stringContaining("Stop operation timed out after 100ms")]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test("preserves a final result during graceful stop", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startSingleShot("default");
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        const first = ControlledWebSocket.instances[0];
        first.receive("speech.phrase", {
            RecognitionStatus: "Success", DisplayText: "final", Offset: 0, Duration: 1000000
        });
        first.receive("turn.end");
        await flushAsyncWork();

        expect(stopped).toEqual({ completed: true });
        expect(harness.singleShotResults).toHaveLength(1);
        expect(harness.singleShotResults[0].reason).toBe(sdk.ResultReason.RecognizedSpeech);
        expect(harness.singleShotResults[0].text).toBe("final");
        expect(harness.singleShotErrors).toEqual([]);
        expect(harness.canceled).toEqual([]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test("completes graceful stop without a final phrase", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startSingleShot("default");
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        ControlledWebSocket.instances[0].receive("turn.end");
        await flushAsyncWork();

        expect(stopped).toEqual({ completed: true });
        expect(harness.singleShotResults).toHaveLength(1);
        expect(harness.singleShotResults[0].reason).toBe(sdk.ResultReason.Canceled);
        expect(harness.singleShotErrors).toEqual([]);
        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.NoError);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test.each([false, true])("settles a stopped one-shot during initial authentication, restart=%s", async (restart: boolean): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = createHarness("speech", "default");
        const authentication = (harness.recognizer.internalData as { privAuthentication: IAuthentication }).privAuthentication;
        const fetch = authentication.fetch.bind(authentication) as (eventId: string) => Promise<AuthInfo>;
        const releaseAuth = new Deferred<void>();
        let authStarted: boolean = false;
        pendingReleases.push((): void => {
            releaseAuth.resolve();
        });
        jest.spyOn(authentication, "fetch").mockImplementationOnce(async (eventId: string): Promise<AuthInfo> => {
            authStarted = true;
            await releaseAuth.promise;
            return fetch(eventId);
        });
        const results: sdk.SpeechRecognitionResult[] = [];
        const errors: string[] = [];
        (harness.recognizer as sdk.SpeechRecognizer).recognizeOnceAsync((result: sdk.SpeechRecognitionResult): void => {
            results.push(result);
        }, (error: string): void => {
            errors.push(error);
        });
        await flushAsyncWork();
        expect(authStarted).toBe(true);
        expect(ControlledWebSocket.instances).toHaveLength(0);

        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        expect(stopped).toEqual({ completed: true });

        if (restart) {
            harness.stream.write(new ArrayBuffer(3200));
            const started = observeCompletion(harness.start());
            await flushAsyncWork();
            releaseAuth.resolve();
            await flushAsyncWork();
            expect(started).toEqual({ completed: true });
            expect(ControlledWebSocket.instances).toHaveLength(1);
            const socket = ControlledWebSocket.instances[0];
            await finishReplacementTurn(socket);
            socket.receive("turn.end");
            await flushAsyncWork();
            socket.receive("turn.start");
            socket.receive("speech.hypothesis", { Text: "still running", Offset: 0, Duration: 1000000 });
            await flushAsyncWork();
            expect(harness.hypotheses).toEqual(["after", "still running"]);
            expect(harness.sessions).toHaveLength(1);
        }

        expect(results).toHaveLength(1);
        expect(results[0].reason).toBe(sdk.ResultReason.Canceled);
        expect(errors).toEqual([]);
        releaseAuth.resolve();
        await flushAsyncWork();
        expect(results).toHaveLength(1);
        expect(ControlledWebSocket.instances).toHaveLength(restart ? 1 : 0);
    });

    test("does not let a stopped audio startup failure stop a newer recognition", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = createHarness("speech");
        const audioSource = (harness.recognizer.internalData as { audioSource: { attach: (id: string) => Promise<unknown> } }).audioSource;
        const releaseAudio = new Deferred<void>();
        let attaching: boolean = false;
        pendingReleases.push((): void => {
            releaseAudio.resolve();
        });
        jest.spyOn(audioSource, "attach").mockImplementationOnce(async (): Promise<unknown> => {
            attaching = true;
            await releaseAudio.promise;
            throw new Error("obsolete audio attach failure");
        });
        const results: sdk.SpeechRecognitionResult[] = [];
        const errors: string[] = [];
        (harness.recognizer as sdk.SpeechRecognizer).recognizeOnceAsync((result: sdk.SpeechRecognitionResult): void => {
            results.push(result);
        }, (error: string): void => {
            errors.push(error);
        });
        await flushAsyncWork();
        expect(attaching).toBe(true);
        await harness.stop();
        await flushAsyncWork();
        expect(results).toHaveLength(1);
        expect(results[0].reason).toBe(sdk.ResultReason.Canceled);

        harness.stream.write(new ArrayBuffer(3200));
        await harness.start();
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(1);
        const socket = ControlledWebSocket.instances[0];
        await finishReplacementTurn(socket);
        releaseAudio.resolve();
        await flushAsyncWork();
        socket.receive("turn.end");
        await flushAsyncWork();
        socket.receive("turn.start");
        socket.receive("speech.hypothesis", { Text: "still running", Offset: 0, Duration: 1000000 });
        await flushAsyncWork();

        expect(harness.hypotheses).toEqual(["after", "still running"]);
        expect(results).toHaveLength(1);
        expect(errors).toEqual([]);
    });

    test("reports one-shot startup failures without waiting for a result", async (): Promise<void> => {
        const harness = createHarness("speech");
        const audioSource = (harness.recognizer.internalData as { audioSource: { attach: (id: string) => Promise<unknown> } }).audioSource;
        jest.spyOn(audioSource, "attach").mockRejectedValueOnce(new Error("controlled audio attach failure"));
        const results: sdk.SpeechRecognitionResult[] = [];
        const errors: string[] = [];
        (harness.recognizer as sdk.SpeechRecognizer).recognizeOnceAsync((result: sdk.SpeechRecognitionResult): void => {
            results.push(result);
        }, (error: string): void => {
            errors.push(error);
        });
        await flushAsyncWork();

        expect(results).toEqual([]);
        expect(errors).toEqual([expect.stringContaining("controlled audio attach failure")]);
    });

    test.each([
        { retryCount: "default", finalPhrase: false },
        { retryCount: 0, finalPhrase: false },
        { retryCount: 0, finalPhrase: true }
    ] as const)("does not reconnect after stop timeout, retries=$retryCount, phrase=$finalPhrase",
        async ({ retryCount, finalPhrase }: { retryCount: number | "default"; finalPhrase: boolean }): Promise<void> => {
            jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
            const harness = await startRecognition("speech", retryCount);
            const first = ControlledWebSocket.instances[0];
            if (finalPhrase) {
                first.receive("speech.phrase", {
                    RecognitionStatus: "Success", DisplayText: "final", Offset: 0, Duration: 1000000
                });
                await flushAsyncWork();
            }
            const stopped = observeCompletion(harness.stop());
            await flushAsyncWork();
            await jest.advanceTimersByTimeAsync(100);
            expect(first.readyState).toBe(2);
            first.releaseClose(1000);
            await flushAsyncWork();
            const closed = observeCompletion(harness.close());
            await flushAsyncWork();

            expect(ControlledWebSocket.instances).toHaveLength(1);
            expect(stopped.completed).toBe(true);
            expect(stopped.error).toHaveProperty("message", expect.stringContaining("Stop operation timed out after 100ms"));
            expect(closed).toEqual({ completed: true });
        });

    test.each([
        ["speech", "stop"], ["speech", "close"], ["conversation", "stop"], ["conversation", "close"]
    ] as const)("does not reconnect while %s %s waits for audio turnOff",
        async (kind: RecognizerKind, action: "stop" | "close"): Promise<void> => {
            jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
            const harness = await startRecognition(kind);
            const audioSource = (harness.recognizer.internalData as { audioSource: { turnOff: () => Promise<void> } }).audioSource;
            const turnOff = audioSource.turnOff.bind(audioSource) as () => Promise<void>;
            const releaseAudio = new Deferred<void>();
            pendingReleases.push((): void => {
                releaseAudio.resolve();
            });
            jest.spyOn(audioSource, "turnOff").mockImplementationOnce(async (): Promise<void> => {
                await releaseAudio.promise;
                await turnOff();
            });
            const shutdown = observeCompletion(action === "stop" ? harness.stop() : harness.close());
            await flushAsyncWork();
            ControlledWebSocket.instances[0].releaseClose(1000);
            await flushAsyncWork();
            expect(ControlledWebSocket.instances).toHaveLength(1);

            releaseAudio.resolve();
            await flushAsyncWork();
            expect(shutdown).toEqual({ completed: true });
            expect(ControlledWebSocket.instances).toHaveLength(1);
            expect(harness.canceled).toEqual([]);
        });

    test.each([
        ["speech", "stop"], ["speech", "close"], ["conversation", "stop"], ["conversation", "close"]
    ] as const)("drains queued PCM before EOF while %s %s waits for audio turnOff",
        async (kind: RecognizerKind, action: "stop" | "close"): Promise<void> => {
            jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
            const harness = await startRecognition(kind);
            const socket = ControlledWebSocket.instances[0];
            socket.autoClose = true;
            const audioSource = (harness.recognizer.internalData as { audioSource: { turnOff: () => Promise<void> } }).audioSource;
            const turnOff = audioSource.turnOff.bind(audioSource) as () => Promise<void>;
            const releaseAudio = new Deferred<void>();
            pendingReleases.push((): void => {
                releaseAudio.resolve();
            });
            jest.spyOn(audioSource, "turnOff").mockImplementationOnce(async (): Promise<void> => {
                await releaseAudio.promise;
                await turnOff();
            });
            const tail = new Uint8Array(3200).fill(42);
            harness.stream.write(tail.buffer);
            harness.stream.close();
            const shutdown = observeCompletion(action === "stop" ? harness.stop() : harness.close());
            await flushAsyncWork();
            expect(shutdown.completed).toBe(false);

            releaseAudio.resolve();
            await flushAsyncWork();
            socket.receive("turn.end");
            await flushAsyncWork();

            const payloads = socket.sent.filter((packet: string | ArrayBuffer): packet is ArrayBuffer => typeof packet !== "string")
                .map((packet: ArrayBuffer): Uint8Array => new Uint8Array(packet, new DataView(packet).getUint16(0) + 2));
            const pcm = Uint8Array.from(payloads.slice(1, -1).flatMap((payload: Uint8Array): number[] => Array.from(payload)));
            const expected = new Uint8Array(6400);
            expected.fill(42, 3200);
            expect(pcm).toHaveLength(6400);
            expect(pcm).toEqual(expected);
            expect(payloads[payloads.length - 1]).toHaveLength(0);
            expect(payloads.filter((payload: Uint8Array): boolean => payload.byteLength === 0)).toHaveLength(1);
            expect(shutdown).toEqual({ completed: true });
            expect(ControlledWebSocket.instances).toHaveLength(1);
            expect(harness.canceled).toEqual([]);
        });

    test.each(["regional", "bare custom-domain", "custom port fallback"])("preserves the subscription-key handshake header on %s reconnect", async (endpointType: string): Promise<void> => {
        jest.replaceProperty(WebsocketMessageAdapter, "forceNpmWebSocket", true);
        const key = "offline-test-key";
        const region = "westus2";
        const regionalHost = `${region}.stt.speech.microsoft.com`;
        const customDomain = "speech.example.test";
        const custom = endpointType !== "regional";
        const customPort = endpointType === "custom port fallback";
        const customAuthority = customPort ? `${customDomain}:8443` : customDomain;
        const target = customPort ? `https://${customDomain}/stt/speech/universal/v2`
            : `https://${regionalHost}/stt/speech/universal/v2?Ocp-Apim-Custom-Domain-Name=${customDomain}`;
        const discovery = jest.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response(target)));
        const config = custom ? sdk.SpeechConfig.fromEndpoint(new URL(`https://${customAuthority}/`), key)
            : sdk.SpeechConfig.fromSubscription(key, region);

        const harness = await startRecognition("speech", "default", config);
        const first = ControlledWebSocket.instances[0];
        expect(first.options?.headers?.["Ocp-Apim-Subscription-Key"]).toBe(key);

        first.releaseClose(1012);
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        const replacement = ControlledWebSocket.instances[1];
        expect(replacement.options?.headers?.["Ocp-Apim-Subscription-Key"]).toBe(key);
        for (const socket of [first, replacement]) {
            expect(socket.options?.followRedirects).toBe(false);
            const url = new URL(socket.uri);
            expect(url.protocol).toBe("wss:");
            expect(url.host).toBe(customPort ? customAuthority : regionalHost);
            expect(url.searchParams.get("Ocp-Apim-Custom-Domain-Name")).toBe(custom && !customPort ? customDomain : null);
        }
        expect(discovery).toHaveBeenCalledTimes(custom ? 2 : 0);
        await finishReplacementTurn(replacement);
        expect(harness.results).toEqual(["after"]);
        expect(harness.canceled).toEqual([]);
    });

    test("does not open a pending reconnect after stop starts", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startRecognition("speech", "default");
        const authentication = (harness.recognizer.internalData as { privAuthentication: IAuthentication }).privAuthentication;
        const fetch = authentication.fetch.bind(authentication) as (eventId: string) => Promise<AuthInfo>;
        const releaseAuth = new Deferred<void>();
        let authStarted: boolean = false;
        pendingReleases.push((): void => {
            releaseAuth.resolve();
        });
        jest.spyOn(authentication, "fetch").mockImplementationOnce(async (eventId: string): Promise<AuthInfo> => {
            authStarted = true;
            await releaseAuth.promise;
            return fetch(eventId);
        });
        ControlledWebSocket.instances[0].releaseClose(1012);
        await flushAsyncWork();
        expect(authStarted).toBe(true);

        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        releaseAuth.resolve();
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(1);
        expect(stopped).toEqual({ completed: true });
        expect(harness.canceled).toEqual([]);
    });

    test("does not retry a failed pending handshake after stop starts", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startRecognition("speech", "default");
        ControlledWebSocket.onCreate = (socket: ControlledWebSocket, index: number): void => {
            socket.holdOpen = index === 1;
        };
        ControlledWebSocket.instances[0].releaseClose(1012);
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        const replacement = ControlledWebSocket.instances[1];
        expect(replacement.readyState).toBe(0);

        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        replacement.releaseClose(1006);
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        expect(stopped).toEqual({ completed: true });
        expect(harness.canceled).toEqual([]);
    });

    test("ignores a received frame whose formatting finishes after transport shutdown", async (): Promise<void> => {
        const harness = await startRecognition("speech");
        const formatter = new WebsocketMessageFormatter();
        const format = formatter.toConnectionMessage.bind(formatter) as (message: RawWebsocketMessage) => Promise<ConnectionMessage>;
        const releaseFormat = new Deferred<void>();
        let formattingStarted: boolean = false;
        pendingReleases.push((): void => {
            releaseFormat.resolve();
        });
        jest.spyOn(WebsocketMessageFormatter.prototype, "toConnectionMessage").mockImplementationOnce(async (message: RawWebsocketMessage): Promise<ConnectionMessage> => {
            const result = await format(message);
            formattingStarted = true;
            await releaseFormat.promise;
            return result;
        });
        const socket = ControlledWebSocket.instances[0];
        socket.receive("speech.hypothesis", { Text: "late", Offset: 0, Duration: 1000000 });
        await flushAsyncWork();
        expect(formattingStarted).toBe(true);
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        socket.releaseClose(1000);
        await flushAsyncWork();
        expect(stopped).toEqual({ completed: true });

        releaseFormat.resolve();
        await flushAsyncWork();
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 0);
        });
        expect(harness.hypotheses).toEqual(["before"]);
        expect(harness.canceled).toEqual([]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test.each([
        { disconnect: true, reject: false },
        { disconnect: true, reject: true },
        { disconnect: false, reject: true }
    ])("settles a pending send after formatting, disconnected=$disconnect, rejected=$reject", async ({ disconnect, reject }: { disconnect: boolean; reject: boolean }): Promise<void> => {
        const harness = await startRecognition("speech");
        const formatter = new WebsocketMessageFormatter();
        const format = formatter.fromConnectionMessage.bind(formatter) as (message: ConnectionMessage) => Promise<RawWebsocketMessage>;
        const releaseFormat = new Deferred<void>();
        let formattingStarted: boolean = false;
        pendingReleases.push((): void => {
            releaseFormat.resolve();
        });
        jest.spyOn(WebsocketMessageFormatter.prototype, "fromConnectionMessage").mockImplementationOnce(async (message: ConnectionMessage): Promise<RawWebsocketMessage> => {
            const result = await format(message);
            formattingStarted = true;
            await releaseFormat.promise;
            if (reject) {
                throw new Error("controlled formatter failure");
            }
            return result;
        });
        const connection = sdk.Connection.fromRecognizer(harness.recognizer);
        const outcomes: string[] = [];
        connection.sendMessageAsync("custom.message", "{}", (): void => {
            outcomes.push("success");
        }, (error: string): void => {
            outcomes.push(error);
        });
        await flushAsyncWork();
        expect(formattingStarted).toBe(true);
        if (disconnect) {
            ControlledWebSocket.instances[0].autoClose = true;
            await callbackPromise((done: () => void, error: (message: string) => void): void => connection.closeConnection(done, error));
        }
        expect(outcomes).toEqual([]);

        releaseFormat.resolve();
        await flushAsyncWork();
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 0);
        });
        expect(outcomes).toEqual([expect.stringContaining(reject ? "controlled formatter failure" : "Connection closed. 1000")]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test("allows explicit pre-connect and reuse after stop", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startRecognition("speech");
        const stopped = observeCompletion(harness.stop());
        await flushAsyncWork();
        const first = ControlledWebSocket.instances[0];
        first.receive("turn.end");
        await flushAsyncWork();
        expect(stopped).toEqual({ completed: true });

        const connection = sdk.Connection.fromRecognizer(harness.recognizer);
        first.autoClose = true;
        await callbackPromise((done: () => void, error: (message: string) => void): void => connection.closeConnection(done, error));
        await callbackPromise((done: () => void, error: (message: string) => void): void => connection.openConnection(done, error));
        await callbackPromise((done: () => void, error: (message: string) => void): void =>
            connection.sendMessageAsync("custom.message", "{}", done, error));
        expect(ControlledWebSocket.instances).toHaveLength(2);
        const second = ControlledWebSocket.instances[1];
        expect(second.sent.some((message: string | ArrayBuffer): boolean =>
            typeof message === "string" && /(?:^|\r\n)path: custom\.message\r\n/i.test(message))).toBe(true);

        harness.stream.write(new ArrayBuffer(3200));
        await harness.start();
        await flushAsyncWork();
        await finishReplacementTurn(second);
        expect(ControlledWebSocket.instances).toHaveLength(2);
        expect(harness.hypotheses).toEqual(["before", "after"]);
        expect(harness.sessions).toHaveLength(2);
        expect(harness.canceled).toEqual([]);
    });

    test.each([
        ["speech", true], ["speech", false], ["conversation", true], ["conversation", false]
    ] as const)("continues %s after turn.end races a closing socket, telemetry=%s", async (kind: RecognizerKind, telemetry: boolean): Promise<void> => {
        sdk.Recognizer.enableTelemetry(telemetry);
        const harness = await startRecognition(kind);
        const first = ControlledWebSocket.instances[0];
        const sessionId = harness.sessions[0];
        first.readyState = 2;
        first.receive("turn.end");
        await flushAsyncWork();
        first.releaseClose(1012);
        harness.stream.write(new ArrayBuffer(3200));
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        const replacement = ControlledWebSocket.instances[1];
        await finishReplacementTurn(replacement);

        expect(harness.hypotheses).toEqual(["before", "after"]);
        expect(harness.results).toEqual(["after"]);
        expect(harness.canceled).toEqual([]);
        expect(harness.sessions).toEqual([sessionId]);
        if (kind === "conversation") {
            interface Context { phraseDetection: { speakerDiarization: { audioSessionId: string } } }
            const before = JSON.parse(first.contextFrame.split("\r\n\r\n")[1]) as Context;
            const after = JSON.parse(replacement.contextFrame.split("\r\n\r\n")[1]) as Context;
            expect(before.phraseDetection.speakerDiarization.audioSessionId).toBeTruthy();
            expect(after.phraseDetection.speakerDiarization.audioSessionId).toBe(before.phraseDetection.speakerDiarization.audioSessionId);
            expect(harness.speakers).toEqual(["speaker-1"]);
        }
    });

    test.each([true, false])("preserves normal turn completion, telemetry=%s", async (telemetry: boolean): Promise<void> => {
        sdk.Recognizer.enableTelemetry(telemetry);
        const harness = await startRecognition("speech");
        const socket = ControlledWebSocket.instances[0];
        socket.receive("turn.end");
        await flushAsyncWork();
        await finishReplacementTurn(socket);

        const telemetryFrames = socket.sent.filter((message: string | ArrayBuffer): boolean =>
            typeof message === "string" && /(?:^|\r\n)path: telemetry\r\n/i.test(message));
        expect(telemetryFrames).toHaveLength(telemetry ? 1 : 0);
        expect(harness.hypotheses).toEqual(["before", "after"]);
        expect(harness.canceled).toEqual([]);
        expect(harness.sessions).toHaveLength(1);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test("recovers after a transport read rejects", async (): Promise<void> => {
        const harness = await startRecognition("speech");
        const first = ControlledWebSocket.instances[0];
        first.autoClose = true;
        failNextTransportRead(first);
        await flushAsyncWork();
        harness.stream.write(new ArrayBuffer(3200));
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        await finishReplacementTurn(ControlledWebSocket.instances[1]);
        expect(harness.hypotheses).toEqual(["before", "after"]);
        expect(harness.canceled).toEqual([]);
        expect(harness.sessions).toHaveLength(1);
    });

    test("cancels once when the replacement exhausts the connection retry budget", async (): Promise<void> => {
        const harness = await startRecognition("speech");
        ControlledWebSocket.onCreate = (socket: ControlledWebSocket): void => {
 socket.failOpen = true;
};
        const first = ControlledWebSocket.instances[0];
        first.readyState = 2;
        first.receive("turn.end");
        await flushAsyncWork();
        first.releaseClose(1012);
        await flushAsyncWork();

        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].reason).toBe(sdk.CancellationReason.Error);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.ConnectionFailure);
        expect(ControlledWebSocket.instances).toHaveLength(2);
    });

    test("bounds consecutive receive failures without a successful recognition", async (): Promise<void> => {
        const harness = await startRecognition("speech");
        const first = ControlledWebSocket.instances[0];
        first.autoClose = true;
        failNextTransportRead(first);
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(2);
        const replacement = ControlledWebSocket.instances[1];
        failNextTransportRead(replacement);
        await flushAsyncWork();

        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.ConnectionFailure);
        expect(ControlledWebSocket.instances).toHaveLength(2);
    });

    test("cancels when a failing transport cannot be retired within the deadline", async (): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        const harness = await startRecognition("speech");
        const first = ControlledWebSocket.instances[0];
        first.readyState = 2;
        first.receive("turn.end");
        await flushAsyncWork();
        await jest.advanceTimersByTimeAsync(5000);

        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.ConnectionFailure);
        expect(harness.canceled[0].errorDetails).toContain("did not close within");
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });

    test.each([
        ["speech", "stop"], ["speech", "close"], ["conversation", "stop"], ["conversation", "close"]
    ] as const)("%s %s during receive recovery does not reconnect or cancel", async (kind: RecognizerKind, action: "stop" | "close"): Promise<void> => {
        const harness = await startRecognition(kind);
        const first = ControlledWebSocket.instances[0];
        first.readyState = 2;
        first.receive("turn.end");
        await flushAsyncWork();
        const shutdown = (action === "stop" ? harness.stop() :
            callbackPromise((done: () => void, error: (message: string) => void): void => harness.recognizer.close(done, error))).catch((error: unknown): unknown => error);
        await flushAsyncWork();
        first.releaseClose(1000);
        await flushAsyncWork();
        await shutdown;

        expect(harness.canceled).toEqual([]);
        expect(ControlledWebSocket.instances).toHaveLength(1);
        if (action === "stop") {
            harness.stream.write(new ArrayBuffer(3200));
            await harness.start();
            await flushAsyncWork();
            expect(ControlledWebSocket.instances).toHaveLength(2);
            await finishReplacementTurn(ControlledWebSocket.instances[1]);
            expect(harness.hypotheses).toEqual(["before", "after"]);
            expect(harness.canceled).toEqual([]);
            expect(harness.sessions).toHaveLength(2);
        }
    });

    test("does not let an old connection fetch consume a restarted session's messages", async (): Promise<void> => {
        const harness = createHarness("speech");
        const service = harness.recognizer.internalData as { fetchConnection: () => Promise<IConnection> };
        const fetchConnection = service.fetchConnection.bind(service) as () => Promise<IConnection>;
        const configured = new Deferred<void>();
        const resumeOldFetch = new Deferred<void>();
        jest.spyOn(service, "fetchConnection").mockImplementationOnce(async (): Promise<IConnection> => {
            const connection = await fetchConnection();
            configured.resolve();
            await resumeOldFetch.promise;
            return connection;
        });
        harness.stream.write(new ArrayBuffer(3200));
        await harness.start();
        await configured.promise;
        await flushAsyncWork();

        // No turn.start has arrived yet, so stopping need not wait for turn.end.
        await harness.stop();
        await harness.start();
        await flushAsyncWork();
        resumeOldFetch.resolve();
        await flushAsyncWork();
        expect(ControlledWebSocket.instances).toHaveLength(1);
        const socket = ControlledWebSocket.instances[0];
        socket.receive("turn.start");
        socket.receive("speech.hypothesis", { Text: "new session", Offset: 0, Duration: 1000000 });
        await flushAsyncWork();

        expect(harness.hypotheses).toEqual(["new session"]);
        expect(harness.canceled).toEqual([]);
        expect(harness.sessions).toHaveLength(2);
    });

    test("cancels malformed recognition message processing without retrying", async (): Promise<void> => {
        const harness = await startRecognition("speech");
        ControlledWebSocket.instances[0].receive("speech.hypothesis", "{invalid json");
        await flushAsyncWork();

        expect(harness.canceled).toHaveLength(1);
        expect(harness.canceled[0].reason).toBe(sdk.CancellationReason.Error);
        expect(harness.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.RuntimeError);
        expect(ControlledWebSocket.instances).toHaveLength(1);
    });
});
