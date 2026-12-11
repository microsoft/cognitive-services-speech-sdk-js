// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import type * as SDK from "../microsoft.cognitiveservices.speech.sdk";
import {
    AudioTurn, callbackPromise, EofTestService, PeerConnection, PeerMessage, simulatedText, testIfNode, wavInput, within,
} from "./EofReconnectTestUtils";
import { ControlledWorker, installControlledWorker, TimerRequest } from "./TimeoutTestUtils";

interface Observations {
    results: SDK.SpeechRecognitionResult[];
    canceled: SDK.SpeechRecognitionCanceledEventArgs[];
}

interface PacingControl {
    pending: () => number;
    resume: () => void;
}

interface WorkerFault {
    name: string;
    ready: boolean;
    inject: (worker: ControlledWorker) => void;
    details: string;
}

let sdk: typeof SDK;
let restoreWorker: () => void;
const scriptUrl: string = "https://speech.test/SDK/Timer.js?version=A";
const input: Buffer = Buffer.from(Uint8Array.from({ length: 256000 },
    (_value: unknown, index: number): number => (index * 29 + 17) % 251 + 1));

beforeEach((): void => {
    jest.resetModules();
    restoreWorker = installControlledWorker();
    sdk = jest.requireActual<typeof SDK>("../microsoft.cognitiveservices.speech.sdk");
});

afterEach((): void => {
    for (const worker of ControlledWorker.instances) {
        if (!worker.terminated) {
            worker.error("Test cleanup");
        }
    }
    ControlledWorker.onPost = undefined;
    restoreWorker();
});

const start = (recognizer: SDK.SpeechRecognizer): Promise<void> =>
    callbackPromise((resolve: () => void, reject: (error: string) => void): void =>
        recognizer.startContinuousRecognitionAsync(resolve, reject));

const stop = (recognizer: SDK.SpeechRecognizer): Promise<void> =>
    callbackPromise((resolve: () => void, reject: (error: string) => void): void =>
        recognizer.stopContinuousRecognitionAsync(resolve, reject));

const client = (service: EofTestService, url?: string, load: string = "on"): SDK.SpeechRecognizer => {
    const config: SDK.SpeechConfig = sdk.SpeechConfig.fromEndpoint(service.endpoint, "loopback-dummy-key-not-a-secret");
    config.speechRecognitionLanguage = "en-US";
    config.setProperty(sdk.PropertyId.WebWorkerLoadType, load);
    if (url !== undefined) {
        config.setProperty(sdk.PropertyId.WebWorkerScriptUrl, url);
    }
    const audio: SDK.AudioConfig = sdk.AudioConfig.fromWavFileInput(wavInput(input));
    service.resources.push(config, audio);
    const recognizer: SDK.SpeechRecognizer = new sdk.SpeechRecognizer(config, audio);
    service.clients.push(recognizer);
    return recognizer;
};

const observe = (recognizer: SDK.SpeechRecognizer): Observations => {
    const observations: Observations = { results: [], canceled: [] };
    recognizer.recognized = (_sender: SDK.Recognizer, event: SDK.SpeechRecognitionEventArgs): void => {
        observations.results.push(event.result);
    };
    recognizer.canceled = (_sender: SDK.Recognizer, event: SDK.SpeechRecognitionCanceledEventArgs): void => {
        observations.canceled.push(event);
    };
    return observations;
};

const finishTurn = (peer: PeerConnection, turn: AudioTurn): void => {
    peer.send("speech.phrase", {
        RecognitionStatus: "Success", DisplayText: simulatedText, Offset: 0, Duration: 80000000,
    }, turn.requestId);
    peer.send("turn.end", {}, turn.requestId);
};

const completeUploads = (service: EofTestService): void => {
    service.onMessage = (peer: PeerConnection, message: PeerMessage): void => {
        if (message.path.startsWith("speech.")) {
            expect(message.body.toString("utf8")).not.toContain(scriptUrl);
        }
        if (message.path === "speech.context") {
            peer.send("turn.start", {}, message.turn.requestId);
        } else if (message.path === "audio" && message.body.length === 0) {
            expect(Buffer.concat(message.turn.pcm)).toEqual(input);
            finishTurn(peer, message.turn);
        }
    };
};

const pacing = (acknowledgeReady: boolean = true): PacingControl => {
    const pending: Map<ControlledWorker, Set<number>> = new Map();
    const initialized: Set<ControlledWorker> = new Set();
    let automatic: boolean = false;
    const deliver = (worker: ControlledWorker, timerId: number): void => {
        setTimeout((): void => {
            if (!worker.terminated && pending.get(worker)?.delete(timerId)) {
                worker.call(timerId);
            }
        }, 0);
    };
    ControlledWorker.onPost = (worker: ControlledWorker, message: TimerRequest): void => {
        if (message.method === "clear") {
            pending.get(worker)?.delete(message.params.timerId);
            return;
        }
        if (!initialized.has(worker)) {
            initialized.add(worker);
            pending.set(worker, new Set());
            if (acknowledgeReady && !String(worker.scriptUrl).startsWith("data:")) {
                setTimeout((): void => {
                    if (!worker.terminated) {
                        worker.ready();
                    }
                }, 0);
            }
        }
        pending.get(worker).add(message.params.timerId);
        if (automatic) {
            deliver(worker, message.params.timerId);
        }
    };
    return {
        pending: (): number => [...pending.values()].reduce((total: number, timers: Set<number>): number => total + timers.size, 0),
        resume: (): void => {
            automatic = true;
            for (const [worker, timers] of pending) {
                for (const timerId of timers) {
                    deliver(worker, timerId);
                }
            }
        },
    };
};

const waitingForPacing = async (service: EofTestService, control: PacingControl, observations: Observations): Promise<void> => {
    await service.until((): boolean => control.pending() > 0 || observations.results.length > 0, "Upload did not reach pacing");
    expect(control.pending()).toBeGreaterThan(0);
    await service.until((): boolean => service.connections[0]?.turns[0] !== undefined, "Speech context did not arrive");
    const turn: AudioTurn = service.connections[0].turns[0];
    await service.until((): boolean => Buffer.concat(turn.pcm).length >= 160000, "Initial unthrottled PCM did not arrive");
    expect(Buffer.concat(turn.pcm).length).toBeLessThan(input.length);
    expect(observations.results).toHaveLength(0);
};

const recognized = async (service: EofTestService, observations: Observations): Promise<void> => {
    await service.until((): boolean => observations.results.length > 0, "Recognition did not complete");
    expect(observations.results.map((result: SDK.SpeechRecognitionResult): string => result.text)).toEqual([simulatedText]);
    expect(observations.results[0].reason).toBe(sdk.ResultReason.RecognizedSpeech);
    expect(observations.canceled.filter(
        (event: SDK.SpeechRecognitionCanceledEventArgs): boolean => event.reason === sdk.CancellationReason.Error)).toHaveLength(0);
};

testIfNode("embedded pacing resumes full PCM and public recognition after a worker notification", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("embedded-worker-pacing", input);
    completeUploads(service);
    const control: PacingControl = pacing();
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service);
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await waitingForPacing(service, control, observations);
        expect(String(ControlledWorker.instances[0].scriptUrl)).toMatch(/^data:/);
        control.resume();
        await recognized(service, observations);
    });
});

testIfNode("external pacing captures the URL and works without Blob or btoa", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("external-worker-capture", input);
    completeUploads(service);
    const control: PacingControl = pacing();
    const blob = Object.getOwnPropertyDescriptor(globalThis, "Blob");
    const btoa = Object.getOwnPropertyDescriptor(globalThis, "btoa");
    Object.defineProperty(globalThis, "Blob", { configurable: true, value: undefined });
    Object.defineProperty(globalThis, "btoa", { configurable: true, value: undefined });
    try {
        await service.run(async (): Promise<void> => {
            const recognizer: SDK.SpeechRecognizer = client(service, scriptUrl);
            recognizer.properties.setProperty("WebWorkerScriptUrl", "https://speech.test/Changed.js");
            const observations: Observations = observe(recognizer);
            await start(recognizer);
            await waitingForPacing(service, control, observations);
            expect(ControlledWorker.instances[0].scriptUrl).toEqual(scriptUrl);
            control.resume();
            await recognized(service, observations);
        });
    } finally {
        if (blob) {
            Object.defineProperty(globalThis, "Blob", blob);
        }
        if (btoa) {
            Object.defineProperty(globalThis, "btoa", btoa);
        }
    }
});

testIfNode.each(["off", "no-worker"])("%s retains host pacing even with an invalid worker URL", async (mode: string): Promise<void> => {
    const service: EofTestService = new EofTestService(`host-pacing-${mode}`, input);
    completeUploads(service);
    if (mode === "no-worker") {
        Object.defineProperty(globalThis, "Worker", { configurable: true, value: undefined });
    }
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service, "http://[", mode === "off" ? "off" : "on");
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await recognized(service, observations);
        expect(ControlledWorker.instances).toHaveLength(0);
    });
});

const faults: WorkerFault[] = [
    { name: "load error", ready: false, inject: (worker: ControlledWorker): void => worker.error("Worker script failed"), details: "Worker script failed" },
    { name: "message error", ready: true, inject: (worker: ControlledWorker): void => worker.error("", "messageerror"), details: "decode" },
    { name: "incompatible script", ready: false, inject: (worker: ControlledWorker): void => worker.ready(2), details: "Incompatible" },
];

testIfNode.each(faults)("external $name cancels recognition with RuntimeError", async (fault: WorkerFault): Promise<void> => {
    const service: EofTestService = new EofTestService(`external-worker-${fault.name.replace(/ /g, "-")}`, input);
    completeUploads(service);
    const control: PacingControl = pacing(fault.ready);
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service, scriptUrl);
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await waitingForPacing(service, control, observations);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        expect(worker.scriptUrl).toEqual(scriptUrl);
        fault.inject(worker);
        await within(service.until((): boolean => observations.canceled.length > 0, "Recognition was not canceled"),
            "Worker failure did not cancel recognition", 2000);
        expect(observations.canceled).toHaveLength(1);
        expect(observations.canceled[0].reason).toBe(sdk.CancellationReason.Error);
        expect(observations.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.RuntimeError);
        expect(observations.canceled[0].errorDetails).toContain(fault.details);
        expect(worker.terminated).toBe(true);
        expect(ControlledWorker.instances).toHaveLength(1);
    });
});

testIfNode("embedded worker failure also rejects an active pacing wait", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("embedded-worker-failure", input);
    completeUploads(service);
    const control: PacingControl = pacing();
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service);
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await waitingForPacing(service, control, observations);
        ControlledWorker.instances[0].error("Embedded worker failed");
        await within(service.until((): boolean => observations.canceled.length > 0, "Recognition was not canceled"),
            "Worker failure did not cancel recognition", 2000);
        expect(observations.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.RuntimeError);
        expect(observations.canceled[0].errorDetails).toContain("Embedded worker failed");
    });
});

testIfNode("synchronous worker construction failure has readable runtime cancellation details", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("worker-construction-failure", input);
    completeUploads(service);
    Object.defineProperty(globalThis, "Worker", {
        configurable: true,
        value: jest.fn((url: string | URL): never => {
            throw new Error(`Worker construction blocked: ${String(url)}`);
        }),
    });
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service, scriptUrl);
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await service.until((): boolean => observations.canceled.length > 0, "Construction failure was not reported");
        expect(observations.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.RuntimeError);
        expect(typeof observations.canceled[0].errorDetails).toEqual("string");
        expect(observations.canceled[0].errorDetails).toContain("Worker construction blocked");
        expect(observations.canceled[0].errorDetails).not.toContain(scriptUrl);
        expect(observations.canceled[0].errorDetails).not.toContain("version=A");
    });
});

testIfNode("failure for one external URL does not cancel another recognizer", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("external-worker-isolation", input);
    completeUploads(service);
    const control: PacingControl = pacing();
    await service.run(async (): Promise<void> => {
        const first: SDK.SpeechRecognizer = client(service, scriptUrl);
        const second: SDK.SpeechRecognizer = client(service, "https://speech.test/SDK/Other.js");
        const firstEvents: Observations = observe(first);
        const secondEvents: Observations = observe(second);
        await start(first);
        await start(second);
        await service.until((): boolean => control.pending() === 2, "Both uploads did not reach pacing");
        expect(ControlledWorker.instances.map((worker: ControlledWorker): string => String(worker.scriptUrl).split(",")[0]))
            .toEqual([scriptUrl, "https://speech.test/SDK/Other.js"]);
        ControlledWorker.instances[0].error("First worker failed");
        await service.until((): boolean => firstEvents.canceled.length > 0, "First recognition was not canceled");
        control.resume();
        await recognized(service, secondEvents);
        expect(firstEvents.canceled[0].errorCode).toBe(sdk.CancellationErrorCode.RuntimeError);
    });
});

testIfNode("failure from a stopped upload does not cancel a restarted recognition", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("worker-failure-after-restart", input);
    const control: PacingControl = pacing();
    let firstRequestId: string;
    let secondPeer: PeerConnection;
    let secondTurn: AudioTurn;
    service.onMessage = (peer: PeerConnection, message: PeerMessage): void => {
        if (message.path === "speech.context") {
            if (!firstRequestId) {
                firstRequestId = message.turn.requestId;
            }
            peer.send("turn.start", {}, message.turn.requestId);
        } else if (message.path === "audio" && message.body.length === 0) {
            if (message.turn.requestId === firstRequestId) {
                expect(Buffer.concat(message.turn.pcm).length).toBeLessThan(input.length);
                peer.send("turn.end", {}, message.turn.requestId);
            } else {
                expect(Buffer.concat(message.turn.pcm)).toEqual(input);
                secondPeer = peer;
                secondTurn = message.turn;
            }
        }
    };
    await service.run(async (): Promise<void> => {
        const recognizer: SDK.SpeechRecognizer = client(service, scriptUrl);
        const observations: Observations = observe(recognizer);
        await start(recognizer);
        await waitingForPacing(service, control, observations);
        const old: ControlledWorker = ControlledWorker.instances[0];
        expect(old.scriptUrl).toEqual(scriptUrl);
        await stop(recognizer);
        recognizer.properties.setProperty("SPEECH-TransmitLengthBeforThrottleMs", "20000");
        let hypothesis: boolean = false;
        recognizer.recognizing = (_sender: SDK.Recognizer, event: SDK.SpeechRecognitionEventArgs): void => {
            hypothesis = event.result.text === "Still active.";
        };
        await start(recognizer);
        await service.until((): boolean => secondTurn !== undefined, "Restarted upload did not complete");
        old.error("Late failure from the old upload");
        // The service round trip gives the rejected upload a chance to settle
        // while proving the successor still processes recognition messages.
        secondPeer.send("speech.hypothesis", { Text: "Still active.", Offset: 0, Duration: 1000000 }, secondTurn.requestId);
        await service.until((): boolean => hypothesis || observations.canceled.length > 0, "Successor did not respond");
        expect(observations.canceled).toHaveLength(0);
        expect(hypothesis).toBe(true);
        finishTurn(secondPeer, secondTurn);
        await recognized(service, observations);
    });
});

testIfNode("invalid external URL syntax is reported during recognizer construction", async (): Promise<void> => {
    const service: EofTestService = new EofTestService("invalid-worker-url", input);
    completeUploads(service);
    await service.run((): Promise<void> => {
        expect((): SDK.SpeechRecognizer => client(service, "http://[")).toThrow();
        expect(service.connections).toHaveLength(0);
        return Promise.resolve();
    });
});
