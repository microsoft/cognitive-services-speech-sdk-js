// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as sdk from "../microsoft.cognitiveservices.speech.sdk";
import { WebsocketMessageAdapter } from "../src/common.browser/WebsocketMessageAdapter";
import { IConnection } from "../src/common/IConnection";
import { Deferred } from "../src/common/Promise";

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
    public sent: (string | ArrayBuffer)[] = [];
    public onopen: () => void;
    public onmessage: (event: { data: string | ArrayBuffer }) => void;
    public onclose: (event: { code: number; reason: string; wasClean: boolean }) => void;

    public constructor() {
        const index = ControlledWebSocket.instances.push(this) - 1;
        ControlledWebSocket.onCreate?.(this, index);
        queueMicrotask((): void => {
            if (this.failOpen) {
                this.releaseClose(1006);
            } else {
                this.readyState = this.OPEN;
                this.onopen();
            }
        });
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
}

const flushAsyncWork = async (): Promise<void> => {
    for (let i = 0; i < 1000; i++) {
        await Promise.resolve();
    }
};

const callbackPromise = (operation: (done: () => void, error: (message: string) => void) => void): Promise<void> =>
    new Promise<void>((resolve: () => void, reject: (error: Error) => void): void =>
        operation(resolve, (message: string): void => reject(new Error(message))));

describe("Service recognizer receive recovery", (): void => {
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    const originalTelemetry = sdk.Recognizer.telemetryEnabled;
    let harnesses: RecognitionHarness[];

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
    });

    afterEach(async (): Promise<void> => {
        jest.restoreAllMocks();
        for (const socket of ControlledWebSocket.instances) {
            socket.autoClose = true;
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

    const createHarness = (kind: RecognizerKind): RecognitionHarness => {
        const config = sdk.SpeechConfig.fromEndpoint(new URL("wss://localhost/speech/recognition/conversation/cognitiveservices/v1"), "offline-test-key");
        config.speechRecognitionLanguage = "en-US";
        config.outputFormat = sdk.OutputFormat.Simple;
        config.setProperty("Recognizer_StopTimeoutMs", "100");
        config.setProperty("SPEECH-Error-MaxRetryCount", "1");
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

    const startRecognition = async (kind: RecognizerKind): Promise<RecognitionHarness> => {
        const harness = createHarness(kind);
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
